import { App, Component, Keymap, MarkdownRenderer, Menu, Modal, Notice, TFile, moment, setIcon } from "obsidian";
import { ColorPaletteEntry, ColorResolver, resolveColor } from "./color-utils";
import { Frontmatter, cachedFrontmatter } from "./fields";
import { t } from "./i18n";
import type WeekGridPlannerPlugin from "./main";
import { STATUS_CANCELLED, STATUS_DELETED, STATUS_DONE } from "./schema";
import { isInsideFolder } from "./setup-utils";
import {
	ADDABLE_KINDS,
	PropKind,
	cleanPropertyKey,
	dedicatedKeys,
	editableBody,
	filterPalette,
	initialValueFor,
	isIsoDate,
	kindOf,
	listItems,
	lockedKeys,
	parseColorInput,
	parseNumberInput,
	replaceBody,
	retitleBasename,
	titleOf,
	toggleCancelledStatus,
	toggleDoneStatus,
} from "./task-props";
import type { Key } from "./i18n";

/** What the popup needs from the board it was opened on. */
export interface TaskModalHost {
	/** Moves the task to a day (`YYYY-MM-DD`), or to Someday (null): date, order and the `Title — date` file name. */
	setDate(file: TFile, isoDate: string | null): Promise<void>;
	/** Permanent delete, with the same confirmation as the card's menu; `onDeleted` runs once the note is gone. */
	hardDelete(file: TFile, onDeleted: () => void): void;
}

const BODY_SAVE_DELAY_MS = 800;

const KIND_LABEL: Record<PropKind, Key> = {
	text: "task.kind.text",
	number: "task.kind.number",
	checkbox: "task.kind.checkbox",
	date: "task.kind.date",
	list: "task.kind.list",
	readonly: "task.kind.text",
};

/**
 * The Tweek-style task popup: a date chip, the title with a done check (colored
 * like the board's cards), the notes, every editable property, and a bottom bar
 * with the color, "open note" and a ⋮ menu. Properties the plugin manages itself
 * sit behind a collapsed "Plugin fields" row.
 *
 * There is no Save button — each field is written when it is left or Enter is
 * pressed, the notes shortly after typing stops, and anything still pending is
 * flushed when the popup closes. All writes go through one queue, so a rename, a
 * property edit and a body save can never interleave on the same file.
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
	private colorResolver!: ColorResolver;

	private dateChipLabel!: HTMLElement;
	private dateInput!: HTMLInputElement;
	private somedayBtn!: HTMLButtonElement;
	private titleBarEl!: HTMLElement;
	private titleInput!: HTMLInputElement;
	private doneBtn!: HTMLButtonElement;

	private propsEl!: HTMLElement;
	private lockedEl!: HTMLElement;
	private lockedToggle!: HTMLButtonElement;
	private countEl!: HTMLElement;
	private addRowEl!: HTMLElement;

	private bodyEl!: HTMLElement;
	private bodyText = "";
	/** The body as last read from or written to the note — an unchanged body is never written back (opening and closing the popup must not touch the file). */
	private savedBody = "";
	private bodyEditing = false;
	private bodyLoaded = false;

	private colorPanel!: HTMLElement;
	private colorBtn!: HTMLButtonElement;
	private colorBar!: HTMLElement;
	private colorInput!: HTMLInputElement;
	private colorDot!: HTMLElement;
	private colorList!: HTMLElement;
	private suggestions: ColorPaletteEntry[] = [];
	private activeSuggestion = -1;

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

	private get palette(): ColorPaletteEntry[] {
		return this.plugin.settings.colorPalette;
	}

	onOpen(): void {
		this.component.load();
		this.modalEl.addClass("wgp-task-modal");
		const el = this.contentEl;
		el.addClass("wgp-task");
		this.colorResolver = new ColorResolver(el);

		this.buildHeader(el);
		this.buildTitleBar(el);
		el.createEl("hr", { cls: "wgp-task-rule" });
		this.buildBody(el);
		this.buildProperties(el);
		this.buildBar(el);

		// A click anywhere outside the color panel closes it.
		this.modalEl.addEventListener("pointerdown", (ev) => {
			const target = ev.target instanceof Node ? ev.target : null;
			if (!this.colorPanel.hasClass("is-open") || !target) return;
			if (this.colorPanel.contains(target) || this.colorBtn.contains(target)) return;
			this.setColorPanelOpen(false);
		});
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

	// ---- header: date chip + where the task comes from --------------------

	private buildHeader(el: HTMLElement): void {
		const dateKey = this.fieldNames.date;
		const header = el.createDiv({ cls: "wgp-task-header" });

		// The date input sits invisibly over the chip, so a tap opens the native picker (desktop and mobile alike).
		const chip = header.createEl("label", { cls: "wgp-task-datechip" });
		setIcon(chip.createSpan({ cls: "wgp-task-datechip-icon" }), "calendar");
		this.dateChipLabel = chip.createSpan();
		this.dateInput = chip.createEl("input", { cls: "wgp-task-dateinput", attr: { type: "date", "aria-label": t("task.date") } });
		this.dateInput.addEventListener("click", () => {
			try {
				this.dateInput.showPicker();
			} catch {
				// Not supported here: the input still works by typing.
			}
		});

		this.somedayBtn = header.createEl("button", { cls: "wgp-task-someday", text: t("task.someday") });
		const applyDate = (iso: string | null) =>
			this.enqueue(async () => {
				await this.host.setDate(this.file, iso);
				const fresh = cachedFrontmatter(this.app, this.file);
				if (fresh) this.fm = this.cloneFm(fresh);
				else if (iso) this.fm[dateKey] = iso;
				else delete this.fm[dateKey];
				this.renderDate();
			});
		this.bindCommit(this.dateInput, "date", () => applyDate(this.dateInput.value || null));
		this.somedayBtn.addEventListener("click", () => {
			this.dateInput.value = "";
			void applyDate(null);
		});
		this.renderDate();

		this.buildProvenance(header);
	}

	private renderDate(): void {
		const value = this.fm[this.fieldNames.date];
		const iso = isIsoDate(value) ? value : "";
		this.dateInput.value = iso;
		this.somedayBtn.toggleAttribute("disabled", iso === "");
		if (!iso) {
			this.dateChipLabel.setText(t("task.someday"));
			return;
		}
		const day = moment(iso, "YYYY-MM-DD");
		const label = day.format("ddd, D MMM");
		this.dateChipLabel.setText(iso === moment().format("YYYY-MM-DD") ? `${t("task.today")}, ${day.format("D MMM")}` : label);
	}

	/** "Recurring · <master> ↗ · original 17 Dec" — only for a task generated from a master. */
	private buildProvenance(header: HTMLElement): void {
		const masterId = this.fm[this.fieldNames.master_id];
		if (masterId === undefined || masterId === null || masterId === "") return;
		const line = header.createDiv({ cls: "wgp-task-recurring" });
		setIcon(line.createSpan({ cls: "wgp-task-recurring-icon" }), "repeat");
		line.createSpan({ text: t("task.recurringLabel") });

		const master = this.findMaster(String(masterId));
		if (master) {
			line.createSpan({ text: " · " });
			const link = line.createEl("a", { cls: "wgp-task-master-link", text: `${master.basename} ↗`, attr: { href: "#" } });
			link.addEventListener("click", (ev) => {
				ev.preventDefault();
				const where = Keymap.isModEvent(ev);
				const path = master.path;
				void this.flush().then(() => {
					this.close();
					void this.app.workspace.openLinkText(path, "", where);
				});
			});
		}
		const original = this.fm[this.fieldNames.original_date];
		if (isIsoDate(original)) line.createSpan({ text: ` · ${t("task.originalDate", { date: moment(original, "YYYY-MM-DD").format("D MMM") })}` });
	}

	/** The master note carrying this `master_id` (the first, if two share it — the conflicts screen deals with that). */
	private findMaster(masterId: string): TFile | null {
		const folder = this.plugin.settings.mastersFolder;
		const idKey = this.fieldNames.master_id;
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (!isInsideFolder(file.path, folder)) continue;
			if (cachedFrontmatter(this.app, file)?.[idKey] === masterId) return file;
		}
		return null;
	}

	// ---- title bar: title + done check, colored like the cards -------------

	private buildTitleBar(el: HTMLElement): void {
		const style = this.plugin.settings.cardColorStyle;
		this.titleBarEl = el.createDiv({ cls: `wgp-task-titlebar wgp-task-style-${style}` });
		const wrap = this.titleBarEl.createDiv({ cls: "wgp-task-title-wrap" });
		this.titleInput = wrap.createEl("input", {
			cls: "wgp-task-title",
			attr: { type: "text", placeholder: t("task.titlePlaceholder"), "aria-label": t("task.titlePlaceholder") },
		});
		this.titleInput.value = titleOf(this.file.basename);
		this.bindCommit(this.titleInput, "title", () => this.commitTitle());
		// The "tweek" style wraps the title in a pill that has to hug the text.
		const fit = () => {
			if (style === "tweek") this.titleInput.style.width = `${Math.max(this.titleInput.value.length, 4) + 1}ch`;
		};
		this.titleInput.addEventListener("input", fit);
		fit();

		this.doneBtn = this.titleBarEl.createEl("button", { cls: "wgp-task-done clickable-icon", text: "✓", attr: { "aria-label": t("task.toggleDone") } });
		this.doneBtn.addEventListener("click", () => {
			const statusKey = this.fieldNames.status;
			void this.writeFm((fm) => {
				fm[statusKey] = toggleDoneStatus(fm[statusKey]);
			}).then(() => this.renderTitleBar());
		});
		this.renderTitleBar();
	}

	/** Done/cancelled look and the task color on the title bar — the same rules the cards use. */
	private renderTitleBar(): void {
		const status = this.fm[this.fieldNames.status];
		this.titleBarEl.toggleClass("is-done", status === STATUS_DONE);
		const cancelledStyle = this.plugin.settings.cancelledTaskStyle;
		const cancelled = status === STATUS_CANCELLED;
		this.titleBarEl.toggleClass("is-cancelled-strike", cancelled && (cancelledStyle === "strikethrough" || cancelledStyle === "both"));
		this.titleBarEl.toggleClass("is-cancelled-red", cancelled && (cancelledStyle === "red" || cancelledStyle === "both"));
		this.doneBtn.toggleClass("is-done", status === STATUS_DONE);

		let color = resolveColor(this.fm[this.fieldNames.color] as string | undefined, this.palette);
		if (color) color = this.colorResolver.avoidCollision(color, ["var(--background-primary)"]);
		this.titleBarEl.toggleClass("wgp-has-color", Boolean(color));
		if (color) {
			this.titleBarEl.style.setProperty("--wgp-color", color);
			this.titleBarEl.style.setProperty("--wgp-color-text", this.colorResolver.getContrastText(color));
		} else {
			this.titleBarEl.style.removeProperty("--wgp-color");
			this.titleBarEl.style.removeProperty("--wgp-color-text");
		}
		if (this.colorBar) {
			this.colorBar.toggleClass("is-empty", !color);
			if (color) this.colorBar.style.setProperty("--wgp-color", color);
			else this.colorBar.style.removeProperty("--wgp-color");
		}
	}

	/** Renames the note to the edited title, keeping its ` — date` suffix; an empty title or a taken name reverts the field. */
	private commitTitle(): Promise<void> {
		return this.enqueue(async () => {
			const input = this.titleInput;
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

	// ---- notes ---------------------------------------------------------------

	private buildBody(el: HTMLElement): void {
		this.bodyEl = el.createDiv({ cls: "wgp-task-body" });
		void this.app.vault
			.read(this.file)
			.then((content) => {
				this.bodyText = editableBody(content);
				this.savedBody = this.bodyText;
				this.bodyLoaded = true;
				this.bodyEditing = this.bodyText.trim() === "";
				void this.renderBody(false);
			})
			.catch((error) => {
				console.error(`Week Grid Planner: failed to read "${this.file.path}".`, error);
			});
	}

	/** Rendered notes (tap to edit) or the plain textarea. */
	private async renderBody(focus: boolean): Promise<void> {
		this.bodyEl.empty();

		if (this.bodyEditing) {
			const area = this.bodyEl.createEl("textarea", { attr: { placeholder: t("task.notes.placeholder"), "aria-label": t("task.notes.placeholder"), rows: "3" } });
			area.value = this.bodyText;
			const grow = () => {
				area.style.height = "auto";
				area.style.height = `${area.scrollHeight}px`;
			};
			this.bindCommit(area, "body", () => this.saveBody(area.value), BODY_SAVE_DELAY_MS);
			area.addEventListener("input", () => {
				this.bodyText = area.value;
				grow();
			});
			area.addEventListener("blur", () => {
				// Back to the rendered view once there is something to render.
				void this.commitBody().then(() => {
					if (this.bodyText.trim() !== "" && this.bodyEl.contains(area)) {
						this.bodyEditing = false;
						void this.renderBody(false);
					}
				});
			});
			grow();
			if (focus) area.focus();
			return;
		}

		const preview = this.bodyEl.createDiv({ cls: "wgp-task-preview markdown-rendered" });
		await MarkdownRenderer.render(this.app, this.bodyText, preview, this.file.path, this.component);
		preview.addEventListener("click", (ev) => {
			const link = ev.target instanceof Element ? ev.target.closest("a.internal-link") : null;
			if (link) {
				ev.preventDefault();
				const href = link.getAttribute("data-href") ?? link.getAttribute("href");
				if (!href) return;
				const sourcePath = this.file.path;
				this.close();
				void this.app.workspace.openLinkText(href, sourcePath, false);
				return;
			}
			if (!this.bodyLoaded) return;
			this.bodyEditing = true;
			void this.renderBody(true);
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

	// ---- properties ----------------------------------------------------------

	private buildProperties(el: HTMLElement): void {
		const head = el.createDiv({ cls: "wgp-task-section-head" });
		head.createSpan({ cls: "wgp-task-label", text: t("task.properties") });
		this.countEl = head.createSpan({ cls: "wgp-task-count" });
		this.propsEl = el.createDiv({ cls: "wgp-task-props" });

		const addToggle = el.createEl("button", { cls: "wgp-task-quiet", attr: { "aria-expanded": "false" } });
		setIcon(addToggle.createSpan(), "plus");
		addToggle.createSpan({ text: t("task.addProperty.toggle") });
		this.addRowEl = el.createDiv({ cls: "wgp-task-add" });
		this.addRowEl.hide();
		addToggle.addEventListener("click", () => {
			const open = this.addRowEl.isShown();
			if (open) this.addRowEl.hide();
			else {
				this.addRowEl.show();
				this.addRowEl.querySelector("input")?.focus();
			}
			addToggle.setAttr("aria-expanded", String(!open));
		});
		this.buildAddRow();

		this.lockedToggle = el.createEl("button", { cls: "wgp-task-quiet", attr: { "aria-expanded": "false" } });
		this.lockedEl = el.createDiv({ cls: "wgp-task-props wgp-task-locked" });
		this.lockedEl.hide();
		this.lockedToggle.addEventListener("click", () => {
			const open = this.lockedEl.isShown();
			if (open) this.lockedEl.hide();
			else this.lockedEl.show();
			this.lockedToggle.setAttr("aria-expanded", String(!open));
			this.renderLockedToggle();
		});

		this.renderProps();
	}

	private buildAddRow(): void {
		const keyInput = this.addRowEl.createEl("input", { attr: { type: "text", placeholder: t("task.addProperty.key"), list: "wgp-task-keys", "aria-label": t("task.addProperty.key") } });
		const datalist = this.addRowEl.createEl("datalist", { attr: { id: "wgp-task-keys" } });
		for (const key of this.knownPropertyKeys()) datalist.createEl("option", { attr: { value: key } });
		const kindSelect = this.addRowEl.createEl("select", { attr: { "aria-label": t("task.kind.label") } });
		for (const kind of ADDABLE_KINDS) kindSelect.createEl("option", { text: t(KIND_LABEL[kind]), attr: { value: kind } });
		const addBtn = this.addRowEl.createEl("button", { text: t("task.addProperty.button") });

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
		this.lockedEl.empty();
		const skip = dedicatedKeys(this.fieldNames);
		const locked = lockedKeys(this.fieldNames);
		let editable = 0;
		for (const [key, value] of Object.entries(this.fm)) {
			if (skip.has(key)) continue;
			if (locked.has(key)) this.renderPropRow(this.lockedEl, key, value, true);
			else {
				this.renderPropRow(this.propsEl, key, value, false);
				editable++;
			}
		}
		this.countEl.setText(String(editable));
		this.renderLockedToggle();
	}

	private renderLockedToggle(): void {
		const count = this.lockedEl.children.length;
		this.lockedToggle.toggleAttribute("hidden", count === 0);
		this.lockedToggle.empty();
		setIcon(this.lockedToggle.createSpan(), "lock");
		this.lockedToggle.createSpan({ text: t("task.pluginFields", { count: String(count) }) });
		setIcon(this.lockedToggle.createSpan({ cls: "wgp-task-chevron" }), this.lockedEl.isShown() ? "chevron-down" : "chevron-right");
	}

	private renderPropRow(container: HTMLElement, key: string, value: unknown, isLocked: boolean): void {
		const row = container.createDiv({ cls: "wgp-task-prop", attr: { "data-key": key } });
		row.createDiv({ cls: "wgp-task-prop-key", text: key });
		const valueEl = row.createDiv({ cls: "wgp-task-prop-value" });

		const empty = value === null || value === undefined || value === "";
		const override = this.kindOverrides.get(key);
		const kind: PropKind = isLocked ? "readonly" : empty && override ? override : kindOf(value);

		if (isLocked) {
			row.addClass("is-locked");
			const input = valueEl.createEl("input", { attr: { type: "text", disabled: "true", "aria-label": key } });
			input.value = empty ? "" : typeof value === "object" ? JSON.stringify(value) : String(value as string | number | boolean);
			setIcon(row.createDiv({ cls: "wgp-task-prop-lock", attr: { title: t("task.locked") } }), "lock");
			return;
		}

		if (kind === "readonly") {
			valueEl.createEl("code", { text: JSON.stringify(value) });
			valueEl.createDiv({ cls: "wgp-task-prop-hint", text: t("task.readonlyHint") });
		} else if (kind === "checkbox") {
			const box = valueEl.createEl("input", { attr: { type: "checkbox", "aria-label": key } });
			box.checked = value === true;
			box.addEventListener("change", () => {
				void this.writeFm((fm) => {
					fm[key] = box.checked;
				});
			});
		} else if (kind === "list") {
			this.renderListEditor(valueEl, key);
		} else {
			const input = valueEl.createEl("input", { attr: { type: kind === "date" ? "date" : "text", "aria-label": key } });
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
		const input = valueEl.createEl("input", { attr: { type: "text", placeholder: t("task.addItem"), "aria-label": t("task.addItem") } });

		const render = () => {
			chipsEl.empty();
			listItems(this.fm[key]).forEach((item, index) => {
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

	// ---- bottom bar: color, open note, more ----------------------------------

	private buildBar(el: HTMLElement): void {
		const bar = el.createDiv({ cls: "wgp-task-bar" });

		this.colorBtn = bar.createEl("button", { cls: "wgp-task-bar-btn clickable-icon", attr: { "aria-label": t("task.color"), "aria-expanded": "false" } });
		const iconWrap = this.colorBtn.createSpan({ cls: "wgp-task-bar-icon" });
		setIcon(iconWrap.createSpan(), "droplet");
		this.colorBar = iconWrap.createSpan({ cls: "wgp-task-color-bar" });
		this.colorBtn.addEventListener("click", () => this.setColorPanelOpen(!this.colorPanel.hasClass("is-open")));

		const openBtn = bar.createEl("button", { cls: "wgp-task-bar-btn clickable-icon", attr: { "aria-label": t("task.openNote") } });
		setIcon(openBtn, "external-link");
		openBtn.addEventListener("click", () => {
			const path = this.file.path;
			void this.flush().then(() => {
				this.close();
				void this.app.workspace.openLinkText(path, "", false);
			});
		});

		const moreBtn = bar.createEl("button", { cls: "wgp-task-bar-btn clickable-icon", attr: { "aria-label": t("task.more") } });
		setIcon(moreBtn, "more-vertical");
		moreBtn.addEventListener("click", (ev) => this.showMoreMenu(ev));

		this.buildColorPanel(bar);
		this.renderTitleBar();
	}

	private showMoreMenu(ev: MouseEvent): void {
		const statusKey = this.fieldNames.status;
		const cancelled = this.fm[statusKey] === STATUS_CANCELLED;
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(t(cancelled ? "task.restore" : "task.cancelTask"))
				.setIcon(cancelled ? "rotate-ccw" : "ban")
				.onClick(() => {
					void this.writeFm((fm) => {
						fm[statusKey] = toggleCancelledStatus(fm[statusKey]);
					}).then(() => this.renderTitleBar());
				}),
		);
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle(t("task.delete"))
				.setIcon("trash")
				.onClick(() => {
					// Soft delete, same as the card menu: the note stays, so a recurring slot isn't regenerated.
					void this.flush()
						.then(() =>
							this.writeFm((fm) => {
								fm[statusKey] = STATUS_DELETED;
							}),
						)
						.then(() => this.close());
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(t("task.deletePermanently"))
				.setIcon("trash-2")
				.setWarning(true)
				.onClick(() => {
					void this.flush().then(() => this.host.hardDelete(this.file, () => this.close()));
				}),
		);
		menu.showAtMouseEvent(ev);
	}

	// ---- color panel ----------------------------------------------------------

	private buildColorPanel(bar: HTMLElement): void {
		this.colorPanel = bar.createDiv({ cls: "wgp-task-colorpanel" });
		this.colorPanel.createDiv({ cls: "wgp-task-label", text: t("task.color") });
		const row = this.colorPanel.createDiv({ cls: "wgp-task-colorrow" });
		this.colorDot = row.createSpan({ cls: "wgp-task-colordot" });
		this.colorInput = row.createEl("input", {
			attr: { type: "text", placeholder: t("task.color.placeholder"), "aria-label": t("task.color"), role: "combobox", "aria-expanded": "false" },
		});
		this.colorList = this.colorPanel.createDiv({ cls: "wgp-task-suggestions", attr: { role: "listbox", "aria-label": t("task.color.palette") } });
		this.colorPanel.createDiv({ cls: "wgp-task-prop-hint", text: t("task.color.hint") });

		this.colorInput.value = this.currentColorText();
		// Registered before bindCommit so Enter on a highlighted suggestion picks it instead of committing the typed text.
		this.colorInput.addEventListener("keydown", (ev) => {
			if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				const count = this.suggestions.length;
				if (!count) return;
				this.activeSuggestion = (this.activeSuggestion + (ev.key === "ArrowDown" ? 1 : -1) + count) % count;
				this.renderSuggestions();
			} else if (ev.key === "Enter" && this.activeSuggestion >= 0) {
				ev.preventDefault();
				ev.stopImmediatePropagation();
				this.pickSuggestion(this.suggestions[this.activeSuggestion]);
			}
		});
		this.colorInput.addEventListener("input", () => {
			this.activeSuggestion = -1;
			this.renderSuggestions();
		});
		this.colorInput.addEventListener("focus", () => this.renderSuggestions());
		this.bindCommit(this.colorInput, "color", () => this.commitColor());
		this.renderSuggestions();
	}

	private setColorPanelOpen(open: boolean): void {
		this.colorPanel.toggleClass("is-open", open);
		this.colorBtn.setAttr("aria-expanded", String(open));
		if (open) this.renderSuggestions();
	}

	/** What the color field shows for the note's current color (the raw value: a palette name or a hex code). */
	private currentColorText(): string {
		const value = this.fm[this.fieldNames.color];
		return typeof value === "string" ? value : "";
	}

	private renderSuggestions(): void {
		const typed = this.colorInput.value;
		this.suggestions = filterPalette(typed, this.palette);
		const scrollTop = this.colorList.scrollTop;
		this.colorList.empty();
		const current = this.currentColorText().trim().toLowerCase();
		this.suggestions.forEach((entry, index) => {
			const option = this.colorList.createDiv({
				cls: "wgp-task-suggestion",
				attr: { role: "option", "aria-selected": String(index === this.activeSuggestion) },
			});
			option.toggleClass("is-active", index === this.activeSuggestion);
			option.createSpan({ cls: "wgp-task-colordot is-small" }).style.setProperty("--wgp-color", entry.hex);
			option.createSpan({ cls: "wgp-task-suggestion-name", text: entry.name });
			option.createSpan({ cls: "wgp-task-suggestion-hex", text: entry.hex.toUpperCase() });
			if (entry.name.toLowerCase() === current) option.createSpan({ text: "✓", attr: { "aria-hidden": "true" } });
			// pointerdown + preventDefault keeps focus in the field, so picking doesn't also trigger a blur commit of the old text.
			option.addEventListener("pointerdown", (ev) => ev.preventDefault());
			option.addEventListener("click", () => this.pickSuggestion(entry));
		});
		this.colorInput.setAttr("aria-expanded", String(this.suggestions.length > 0));
		// Re-rendering resets the list's scroll: put it back, then keep the arrow-key selection in view.
		this.colorList.scrollTop = scrollTop;
		if (this.activeSuggestion >= 0) this.colorList.children[this.activeSuggestion]?.scrollIntoView?.({ block: "nearest" });

		// The dot previews what the typed text resolves to; a dashed outline while it doesn't resolve (yet).
		const parsed = parseColorInput(typed, this.palette);
		const preview = parsed.ok && parsed.value ? resolveColor(parsed.value, this.palette) : undefined;
		this.colorDot.toggleClass("is-empty", !preview);
		if (preview) this.colorDot.style.setProperty("--wgp-color", preview);
		else this.colorDot.style.removeProperty("--wgp-color");
	}

	private pickSuggestion(entry: ColorPaletteEntry): void {
		this.colorInput.value = entry.name;
		this.pending.delete("color");
		this.activeSuggestion = -1;
		void this.commitColor();
	}

	/** Applies the field: a hex code or palette name is stored, an empty field removes the color, anything else is refused and the field reverts. */
	private commitColor(): Promise<void> {
		const parsed = parseColorInput(this.colorInput.value, this.palette);
		const colorKey = this.fieldNames.color;
		if (!parsed.ok) {
			new Notice(t("task.err.color"));
			this.colorInput.value = this.currentColorText();
			this.renderSuggestions();
			return Promise.resolve();
		}
		const value = parsed.value;
		return this.writeFm((fm) => {
			if (value === null) delete fm[colorKey];
			else fm[colorKey] = value;
		}).then(() => {
			this.colorInput.value = this.currentColorText();
			this.renderSuggestions();
			this.renderTitleBar();
		});
	}
}
