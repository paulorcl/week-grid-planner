import { App, Component, MarkdownRenderer, Modal, Notice, Setting, TFile, setIcon } from "obsidian";
import { Frontmatter, cachedFrontmatter } from "./fields";
import { Key, t } from "./i18n";
import type WeekGridPlannerPlugin from "./main";
import { STATUS_DELETED, STATUS_PENDING } from "./schema";
import { isInsideFolder } from "./setup-utils";
import {
	ADDABLE_KINDS,
	PropKind,
	cleanPropertyKey,
	colorSelection,
	dedicatedKeys,
	editableBody,
	initialValueFor,
	isIsoDate,
	kindOf,
	listItems,
	lockedKeys,
	parseNumberInput,
	replaceBody,
	retitleBasename,
	statusOptions,
	titleOf,
	toColorInputValue,
} from "./task-props";

/** What the popup needs from the board it was opened on. */
export interface TaskModalHost {
	/** Moves the task to a day (`YYYY-MM-DD`), or to Someday (null): date, order and the `Title — date` file name. */
	setDate(file: TFile, isoDate: string | null): Promise<void>;
	/** Permanent delete, with the same confirmation as the card's menu; `onDeleted` runs once the note is gone. */
	hardDelete(file: TFile, onDeleted: () => void): void;
}

const BODY_SAVE_DELAY_MS = 800;

const STATUS_LABEL: Record<string, Key> = {
	pending: "task.status.pending",
	done: "task.status.done",
	cancelled: "task.status.cancelled",
};

const KIND_LABEL: Record<PropKind, Key> = {
	text: "task.kind.text",
	number: "task.kind.number",
	checkbox: "task.kind.checkbox",
	date: "task.kind.date",
	list: "task.kind.list",
	readonly: "task.kind.text",
};

/**
 * The Tweek-style task popup: title, date, status, color, every frontmatter
 * property (with a way to add more) and the note's body, editable without
 * leaving the grid. There is no Save button — each field is written when it
 * is left or Enter is pressed, the body shortly after typing stops, and
 * anything still pending is flushed when the popup closes.
 *
 * All writes go through one queue, so a title rename, a property edit and a
 * body save can never interleave on the same file.
 */
export class TaskModal extends Modal {
	private component = new Component();
	private fm: Frontmatter;
	/** Edits not yet written, by field id — flushed on blur/Enter, and on close. */
	private pending = new Map<string, () => Promise<void>>();
	private timers = new Map<string, number>();
	private queue: Promise<void> = Promise.resolve();
	/** Kind picked for a property that was just added and is still empty (an empty value can't tell text from date from number). */
	private kindOverrides = new Map<string, PropKind>();

	private propsEl!: HTMLElement;
	private bodyEl!: HTMLElement;
	private bodyToggle!: HTMLButtonElement;
	private bodyText = "";
	/** The body as last read from or written to the note — an unchanged body is never written back (opening and closing the popup must not touch the file). */
	private savedBody = "";
	private bodyEditing = false;
	private bodyLoaded = false;
	private colorRefresh: () => void = () => {};

	constructor(
		app: App,
		private plugin: WeekGridPlannerPlugin,
		private file: TFile,
		private host: TaskModalHost,
	) {
		super(app);
		this.fm = this.cloneFm(cachedFrontmatter(app, file) ?? {});
	}

	private get fieldNames() {
		return this.plugin.settings.fieldNames;
	}

	onOpen(): void {
		this.component.load();
		this.modalEl.addClass("wgp-task-modal");
		const el = this.contentEl;
		el.addClass("wgp-task");

		this.buildTitle(el);
		this.buildMeta(el);
		this.buildProperties(el);
		this.buildBody(el);
		this.buildFooter(el);
	}

	onClose(): void {
		void this.flush();
		this.component.unload();
		this.contentEl.empty();
	}

	// ---- write plumbing ---------------------------------------------------

	private cloneFm(source: Frontmatter): Frontmatter {
		return JSON.parse(JSON.stringify(source)) as Frontmatter;
	}

	/** Runs `job` after every earlier write has finished; a failure is logged and reported, never thrown. */
	private enqueue(job: () => Promise<void>): Promise<void> {
		const result = this.queue.then(async () => {
			try {
				await job();
			} catch (error) {
				console.error(`Week Grid Planner: failed to save a change to "${this.file.path}".`, error);
				new Notice(t("task.err.write"));
			}
		});
		this.queue = result;
		return result;
	}

	private writeFm(mutate: (fm: Frontmatter) => void): Promise<void> {
		return this.enqueue(async () => {
			await this.app.fileManager.processFrontMatter(this.file, (fm: Frontmatter) => {
				mutate(fm);
				this.fm = this.cloneFm(fm);
			});
		});
	}

	/**
	 * Wires an input so its edit is written when it is committed (change/blur/Enter),
	 * or `delayMs` after typing stops if given; Esc/close flushes whatever is left.
	 */
	private bindCommit(input: HTMLInputElement | HTMLTextAreaElement, id: string, commit: () => Promise<void>, delayMs = 0): void {
		const run = () => {
			const timer = this.timers.get(id);
			if (timer !== undefined) window.clearTimeout(timer);
			this.timers.delete(id);
			const job = this.pending.get(id);
			if (!job) return;
			this.pending.delete(id);
			void job();
		};
		input.addEventListener("input", () => {
			this.pending.set(id, commit);
			if (delayMs > 0) {
				const old = this.timers.get(id);
				if (old !== undefined) window.clearTimeout(old);
				this.timers.set(id, window.setTimeout(run, delayMs));
			}
		});
		input.addEventListener("change", () => {
			this.pending.set(id, commit);
			run();
		});
		input.addEventListener("blur", run);
		if (input instanceof HTMLInputElement) {
			input.addEventListener("keydown", (ev) => {
				if (ev.key === "Enter") {
					ev.preventDefault();
					input.blur();
					run();
				}
			});
		}
	}

	/** Writes everything still pending (used when the popup closes). */
	private async flush(): Promise<void> {
		for (const timer of this.timers.values()) window.clearTimeout(timer);
		this.timers.clear();
		const jobs = Array.from(this.pending.values());
		this.pending.clear();
		for (const job of jobs) await job();
	}

	// ---- title, date, status, color ---------------------------------------

	private buildTitle(el: HTMLElement): void {
		const input = el.createEl("input", {
			cls: "wgp-task-title",
			attr: { type: "text", placeholder: t("task.titlePlaceholder") },
		});
		input.value = titleOf(this.file.basename);
		this.bindCommit(input, "title", () => this.commitTitle(input));

		const masterId = this.fm[this.fieldNames.master_id];
		if (masterId !== undefined && masterId !== null && masterId !== "") {
			const original = this.fm[this.fieldNames.original_date];
			el.createDiv({
				cls: "wgp-task-recurring",
				text: isIsoDate(original) ? t("task.recurringWithDate", { date: original }) : t("task.recurring"),
			});
		}
	}

	/** Renames the note to the edited title, keeping its ` — date` suffix; an empty title or a taken name reverts the field. */
	private commitTitle(input: HTMLInputElement): Promise<void> {
		return this.enqueue(async () => {
			const next = retitleBasename(this.file.basename, input.value);
			if (next === null || next === this.file.basename) {
				input.value = titleOf(this.file.basename);
				return;
			}
			const folder = this.file.parent?.path ?? this.plugin.settings.tasksFolder;
			const newPath = `${folder === "/" ? "" : `${folder}/`}${next}.md`;
			if (this.app.vault.getAbstractFileByPath(newPath)) {
				new Notice(t("task.err.titleTaken", { name: next }));
				input.value = titleOf(this.file.basename);
				return;
			}
			await this.app.fileManager.renameFile(this.file, newPath);
			input.value = titleOf(this.file.basename);
		});
	}

	private buildMeta(el: HTMLElement): void {
		const dateKey = this.fieldNames.date;
		const statusKey = this.fieldNames.status;

		// Date + Someday.
		const dateSetting = new Setting(el).setName(t("task.date"));
		const dateInput = dateSetting.controlEl.createEl("input", { attr: { type: "date" } });
		const currentDate = this.fm[dateKey];
		dateInput.value = isIsoDate(currentDate) ? currentDate : "";
		const somedayBtn = dateSetting.controlEl.createEl("button", { text: t("task.someday") });
		const syncSomeday = () => somedayBtn.toggleAttribute("disabled", dateInput.value === "");
		syncSomeday();
		const applyDate = (iso: string | null) =>
			this.enqueue(async () => {
				await this.host.setDate(this.file, iso);
				const fresh = cachedFrontmatter(this.app, this.file);
				if (fresh) this.fm = this.cloneFm(fresh);
				else if (iso) this.fm[dateKey] = iso;
				else delete this.fm[dateKey];
			});
		this.bindCommit(dateInput, "date", async () => {
			syncSomeday();
			await applyDate(dateInput.value || null);
		});
		somedayBtn.addEventListener("click", () => {
			dateInput.value = "";
			syncSomeday();
			void applyDate(null);
		});

		// Status.
		const status = this.fm[statusKey];
		new Setting(el).setName(t("task.status")).addDropdown((dropdown) => {
			for (const value of statusOptions(status)) {
				const labelKey = STATUS_LABEL[value];
				dropdown.addOption(value, labelKey ? t(labelKey) : value);
			}
			dropdown.setValue(typeof status === "string" && status ? status : STATUS_PENDING).onChange((value) => {
				void this.writeFm((fm) => {
					fm[statusKey] = value;
				});
			});
		});

		// Color: palette swatches, a custom color, or none.
		const colorSetting = new Setting(el).setName(t("task.color"));
		const swatchesEl = colorSetting.controlEl.createDiv({ cls: "wgp-task-swatches" });
		const colorKey = this.fieldNames.color;
		const palette = this.plugin.settings.colorPalette;

		const noneBtn = swatchesEl.createEl("button", { cls: "wgp-task-swatch wgp-task-swatch-none", attr: { "aria-label": t("task.color.none") } });
		setIcon(noneBtn, "x");
		noneBtn.addEventListener("click", () => {
			void this.writeFm((fm) => {
				delete fm[colorKey];
			});
			this.colorRefresh();
		});

		const swatchButtons = new Map<string, HTMLButtonElement>();
		for (const entry of palette) {
			const btn = swatchesEl.createEl("button", { cls: "wgp-task-swatch", attr: { "aria-label": entry.name, title: entry.name } });
			btn.style.setProperty("--wgp-swatch", entry.hex);
			btn.addEventListener("click", () => {
				void this.writeFm((fm) => {
					fm[colorKey] = entry.name;
				});
				this.colorRefresh();
			});
			swatchButtons.set(entry.name, btn);
		}

		const customInput = swatchesEl.createEl("input", {
			cls: "wgp-task-swatch wgp-task-swatch-custom",
			attr: { type: "color", "aria-label": t("task.color.custom"), title: t("task.color.custom") },
		});
		customInput.addEventListener("change", () => {
			const hex = customInput.value;
			void this.writeFm((fm) => {
				fm[colorKey] = hex;
			});
			this.colorRefresh();
		});

		this.colorRefresh = () => {
			// The fm snapshot updates once the queued write lands, so read the intended value from the queue's outcome.
			void this.queue.then(() => {
				const selection = colorSelection(this.fm[colorKey], palette);
				noneBtn.toggleClass("is-selected", selection.kind === "none");
				for (const [name, btn] of swatchButtons) btn.toggleClass("is-selected", selection.kind === "palette" && selection.name === name);
				customInput.toggleClass("is-selected", selection.kind === "custom");
				if (selection.kind === "custom") customInput.value = toColorInputValue(selection.hex);
			});
		};
		const initial = colorSelection(this.fm[colorKey], palette);
		noneBtn.toggleClass("is-selected", initial.kind === "none");
		for (const [name, btn] of swatchButtons) btn.toggleClass("is-selected", initial.kind === "palette" && initial.name === name);
		customInput.toggleClass("is-selected", initial.kind === "custom");
		if (initial.kind === "custom") customInput.value = toColorInputValue(initial.hex);
	}

	// ---- properties --------------------------------------------------------

	private buildProperties(el: HTMLElement): void {
		new Setting(el).setName(t("task.properties")).setHeading();
		this.propsEl = el.createDiv({ cls: "wgp-task-props" });
		this.renderProps();

		const addEl = el.createDiv({ cls: "wgp-task-add" });
		const keyInput = addEl.createEl("input", { attr: { type: "text", placeholder: t("task.addProperty.key"), list: "wgp-task-keys" } });
		const datalist = addEl.createEl("datalist", { attr: { id: "wgp-task-keys" } });
		for (const key of this.knownPropertyKeys()) datalist.createEl("option", { attr: { value: key } });
		const kindSelect = addEl.createEl("select");
		for (const kind of ADDABLE_KINDS) kindSelect.createEl("option", { text: t(KIND_LABEL[kind]), attr: { value: kind } });
		const addBtn = addEl.createEl("button", { text: t("task.addProperty.button") });

		const add = () => {
			const key = cleanPropertyKey(keyInput.value);
			if (!key) return;
			if (dedicatedKeys(this.fieldNames).has(key)) {
				new Notice(t("task.err.keyDedicated", { key }));
				return;
			}
			if (key in this.fm) {
				new Notice(t("task.err.keyExists", { key }));
				return;
			}
			const kind = ADDABLE_KINDS.find((k) => k === kindSelect.value) ?? "text";
			this.kindOverrides.set(key, kind);
			keyInput.value = "";
			void this.writeFm((fm) => {
				fm[key] = initialValueFor(kind);
			}).then(() => {
				this.renderProps();
				this.propsEl.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"] input`)?.focus();
			});
		};
		addBtn.addEventListener("click", add);
		keyInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				add();
			}
		});
	}

	/** Property names already used by the other tasks, offered as suggestions when adding one. */
	private knownPropertyKeys(): string[] {
		const folder = this.plugin.settings.tasksFolder;
		const skip = dedicatedKeys(this.fieldNames);
		const keys = new Set<string>();
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (!isInsideFolder(file.path, folder)) continue;
			for (const key of Object.keys(cachedFrontmatter(this.app, file) ?? {})) if (!skip.has(key)) keys.add(key);
		}
		return Array.from(keys).sort((a, b) => a.localeCompare(b));
	}

	private renderProps(): void {
		this.propsEl.empty();
		const skip = dedicatedKeys(this.fieldNames);
		const locked = lockedKeys(this.fieldNames);
		for (const [key, value] of Object.entries(this.fm)) {
			if (skip.has(key)) continue;
			this.renderPropRow(key, value, locked.has(key));
		}
	}

	private renderPropRow(key: string, value: unknown, isLocked: boolean): void {
		const row = this.propsEl.createDiv({ cls: "wgp-task-prop", attr: { "data-key": key } });
		row.createDiv({ cls: "wgp-task-prop-key", text: key });
		const valueEl = row.createDiv({ cls: "wgp-task-prop-value" });

		const empty = value === null || value === undefined || value === "";
		const override = this.kindOverrides.get(key);
		const kind: PropKind = isLocked ? "readonly" : empty && override ? override : kindOf(value);

		if (isLocked) {
			row.addClass("is-locked");
			const input = valueEl.createEl("input", { attr: { type: "text", disabled: "true", "aria-label": t("task.locked") } });
			input.value = empty ? "" : typeof value === "object" ? JSON.stringify(value) : String(value as string | number | boolean);
			setIcon(row.createDiv({ cls: "wgp-task-prop-lock", attr: { title: t("task.locked") } }), "lock");
			return;
		}

		if (kind === "readonly") {
			valueEl.createEl("code", { text: JSON.stringify(value) });
			valueEl.createDiv({ cls: "wgp-task-prop-hint", text: t("task.readonlyHint") });
		} else if (kind === "checkbox") {
			const box = valueEl.createEl("input", { attr: { type: "checkbox" } });
			box.checked = value === true;
			box.addEventListener("change", () => {
				void this.writeFm((fm) => {
					fm[key] = box.checked;
				});
			});
		} else if (kind === "list") {
			this.renderListEditor(valueEl, key);
		} else {
			const input = valueEl.createEl("input", { attr: { type: kind === "date" ? "date" : "text" } });
			input.value = empty ? "" : String(value as string | number);
			this.bindCommit(input, `prop:${key}`, async () => {
				if (kind === "number") {
					const parsed = parseNumberInput(input.value);
					if (parsed === undefined) {
						new Notice(t("task.err.number"));
						const previous = this.fm[key];
						input.value = typeof previous === "number" ? String(previous) : "";
						return;
					}
					await this.writeFm((fm) => {
						fm[key] = parsed;
					});
					return;
				}
				const text = input.value;
				await this.writeFm((fm) => {
					fm[key] = text === "" ? null : text;
				});
			});
		}

		const remove = row.createEl("button", { cls: "wgp-task-prop-remove clickable-icon", attr: { "aria-label": t("task.removeProperty") } });
		setIcon(remove, "x");
		remove.addEventListener("click", () => {
			this.kindOverrides.delete(key);
			this.pending.delete(`prop:${key}`);
			void this.writeFm((fm) => {
				delete fm[key];
			}).then(() => this.renderProps());
		});
	}

	/** Chips for a list property (tags, aliases…), plus an input to add one. */
	private renderListEditor(valueEl: HTMLElement, key: string): void {
		const chipsEl = valueEl.createDiv({ cls: "wgp-task-chips" });
		const input = valueEl.createEl("input", { attr: { type: "text", placeholder: t("task.addItem") } });

		const render = () => {
			chipsEl.empty();
			const current = this.fm[key];
			listItems(current).forEach((item, index) => {
				const chip = chipsEl.createSpan({ cls: "wgp-task-chip" });
				chip.createSpan({ text: item });
				const x = chip.createEl("button", { cls: "wgp-task-chip-remove", attr: { "aria-label": t("task.removeProperty") }, text: "×" });
				x.addEventListener("click", () => {
					void this.writeFm((fm) => {
						const list = Array.isArray(fm[key]) ? (fm[key] as unknown[]) : [];
						list.splice(index, 1);
						fm[key] = list;
					}).then(render);
				});
			});
		};
		render();

		const addItem = () => {
			const text = input.value.trim().replace(/^#/, "");
			if (!text) return;
			input.value = "";
			void this.writeFm((fm) => {
				const list = Array.isArray(fm[key]) ? (fm[key] as unknown[]) : [];
				const numeric = list.length > 0 && list.every((item) => typeof item === "number") && Number.isFinite(Number(text));
				list.push(numeric ? Number(text) : text);
				fm[key] = list;
			}).then(() => {
				render();
				input.focus();
			});
		};
		input.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" || ev.key === ",") {
				ev.preventDefault();
				addItem();
			}
		});
		input.addEventListener("blur", addItem);
	}

	// ---- body ---------------------------------------------------------------

	private buildBody(el: HTMLElement): void {
		const header = new Setting(el).setName(t("task.notes")).setHeading();
		this.bodyToggle = header.controlEl.createEl("button");
		this.bodyToggle.addEventListener("click", () => void this.toggleBody());
		this.bodyEl = el.createDiv({ cls: "wgp-task-body" });
		this.bodyToggle.toggleAttribute("disabled", true);

		void this.app.vault
			.read(this.file)
			.then((content) => {
				this.bodyText = editableBody(content);
				this.savedBody = this.bodyText;
				this.bodyLoaded = true;
				this.bodyEditing = this.bodyText.trim() === "";
				this.bodyToggle.toggleAttribute("disabled", false);
				void this.renderBody();
			})
			.catch((error) => {
				console.error(`Week Grid Planner: failed to read "${this.file.path}".`, error);
			});
	}

	private async toggleBody(): Promise<void> {
		if (!this.bodyLoaded) return;
		if (this.bodyEditing) {
			await this.commitBody();
			this.bodyEditing = false;
		} else {
			this.bodyEditing = true;
		}
		await this.renderBody();
	}

	private async renderBody(): Promise<void> {
		this.bodyEl.empty();
		this.bodyToggle.setText(this.bodyEditing ? t("task.notes.preview") : t("task.notes.edit"));

		if (this.bodyEditing) {
			const area = this.bodyEl.createEl("textarea", { attr: { placeholder: t("task.notes.placeholder"), rows: "6" } });
			area.value = this.bodyText;
			this.bindCommit(area, "body", () => this.saveBody(area.value), BODY_SAVE_DELAY_MS);
			area.addEventListener("input", () => {
				this.bodyText = area.value;
			});
			return;
		}

		const preview = this.bodyEl.createDiv({ cls: "wgp-task-preview markdown-rendered" });
		await MarkdownRenderer.render(this.app, this.bodyText, preview, this.file.path, this.component);
		preview.addEventListener("click", (ev) => {
			const link = ev.target instanceof Element ? ev.target.closest("a.internal-link") : null;
			if (!link) return;
			ev.preventDefault();
			const href = link.getAttribute("data-href") ?? link.getAttribute("href");
			if (!href) return;
			const sourcePath = this.file.path;
			this.close();
			void this.app.workspace.openLinkText(href, sourcePath, false);
		});
	}

	/** Writes the textarea's text now (leaving edit mode, or when the popup closes). */
	private async commitBody(): Promise<void> {
		const timer = this.timers.get("body");
		if (timer !== undefined) window.clearTimeout(timer);
		this.timers.delete("body");
		this.pending.delete("body");
		await this.saveBody(this.bodyText);
	}

	private saveBody(text: string): Promise<void> {
		this.bodyText = text;
		return this.enqueue(async () => {
			if (text === this.savedBody) return;
			await this.app.vault.process(this.file, (content) => replaceBody(content, text));
			this.savedBody = text;
		});
	}

	// ---- footer -----------------------------------------------------------------

	private buildFooter(el: HTMLElement): void {
		const footer = el.createDiv({ cls: "wgp-task-footer" });
		const left = footer.createDiv({ cls: "wgp-task-footer-group" });
		const right = footer.createDiv({ cls: "wgp-task-footer-group" });

		const del = left.createEl("button", { cls: "mod-warning", text: t("task.delete") });
		del.addEventListener("click", () => {
			const statusKey = this.fieldNames.status;
			// Soft delete, same as the card menu: the note stays, so a recurring slot isn't regenerated.
			void this.flush()
				.then(() =>
					this.writeFm((fm) => {
						fm[statusKey] = STATUS_DELETED;
					}),
				)
				.then(() => this.close());
		});

		const hard = left.createEl("button", { cls: "mod-warning", text: t("task.deletePermanently") });
		hard.addEventListener("click", () => {
			void this.flush().then(() => this.host.hardDelete(this.file, () => this.close()));
		});

		const open = right.createEl("button", { text: t("task.openNote") });
		open.addEventListener("click", () => {
			const path = this.file.path;
			void this.flush().then(() => {
				this.close();
				void this.app.workspace.openLinkText(path, "", false);
			});
		});
	}
}
