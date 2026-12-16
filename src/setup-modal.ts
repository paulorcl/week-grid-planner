import { App, ButtonComponent, Modal, Notice, Setting, TextComponent, TFile, TFolder } from "obsidian";
import { CANONICAL_FIELDS, DEFAULT_FIELD_NAMES, prefixedFieldName } from "./fields";
import { FolderSuggest } from "./folder-suggest";
import { Key, t } from "./i18n";
import { writeLog } from "./logger";
import type WeekGridPlannerPlugin from "./main";
import {
	buildBaseContent,
	buildNotePath,
	cleanFolderPath,
	isInsideFolder,
	isValidFileName,
	splitNotePath,
} from "./setup-utils";
import { WEEK_GRID_VIEW_TYPE } from "./view";

type FolderState = "found" | "missing" | "conflict" | "root" | "empty";

const STATUS_KEY: Record<FolderState, Key> = {
	found: "setup.status.found",
	missing: "setup.status.missing",
	conflict: "setup.status.conflict",
	root: "setup.status.root",
	empty: "setup.status.empty",
};

const BASE_VIEW_NAME = "Week Grid Planner";
const DEFAULT_LOG_NAME = "Week Grid Planner Log";

interface FolderRowOptions {
	name: string;
	desc: string;
	placeholder: string;
	get: () => string;
	set: (value: string) => void;
	/** Empty value means the vault root (log, Base) instead of "nothing chosen" (masters, tasks). */
	allowEmpty: boolean;
	/** When it returns false the row is greyed out (never hidden). */
	isActive?: () => boolean;
}

interface FolderRow {
	opts: FolderRowOptions;
	text: TextComponent;
	button: ButtonComponent;
	statusEl: HTMLElement;
}

/**
 * First-run setup (also reachable from the "Run first-time setup…" command).
 * One page, four sections: folders, activity log, tag/property names, and an
 * optional Base for the grid. Nothing touches the vault until a "Create"
 * button or "Finish" is clicked — the plugin's no-auto-created-folders rule.
 *
 * `closed` resolves when the modal is gone, however it was dismissed, so
 * startup can wait for it before generating occurrences.
 */
export class SetupModal extends Modal {
	readonly closed: Promise<void>;
	private resolveClosed!: () => void;

	private applied = false;
	private busy = false;

	private mastersFolder: string;
	private tasksFolder: string;
	private logEnabled: boolean;
	private logFolder: string;
	private logName: string;
	private noteTag: string;
	private useSuffixes: boolean;
	private prefixProps: boolean;
	private prefix: string;
	private namingTouched = false;
	private createBase: boolean;
	private baseFolder = "";
	private baseName = BASE_VIEW_NAME;

	private folderRows: FolderRow[] = [];
	private previewEls: Array<{ el: HTMLElement; compute: () => string }> = [];
	private namingDescEl: HTMLElement | null = null;
	private namingControls: Array<{ setDisabled(disabled: boolean): unknown }> = [];
	private prefixText: TextComponent | null = null;
	private logControls: Array<{ setDisabled(disabled: boolean): unknown }> = [];
	private baseControls: Array<{ setDisabled(disabled: boolean): unknown }> = [];

	constructor(
		app: App,
		private plugin: WeekGridPlannerPlugin,
		private firstRun: boolean,
	) {
		super(app);
		this.closed = new Promise<void>((resolve) => {
			this.resolveClosed = resolve;
		});

		const s = plugin.settings;
		this.mastersFolder = s.mastersFolder;
		this.tasksFolder = s.tasksFolder;
		this.logEnabled = s.activityLogEnabled;
		const log = splitNotePath(s.activityLogPath);
		this.logFolder = log.folder;
		this.logName = log.name || DEFAULT_LOG_NAME;
		this.noteTag = s.noteTag;
		this.useSuffixes = s.useTagSuffixes;
		this.prefixProps = CANONICAL_FIELDS.some((field) => s.fieldNames[field] !== DEFAULT_FIELD_NAMES[field]);
		this.prefix = s.fieldPrefix || "wgp";
		this.createBase = firstRun;
	}

	onOpen(): void {
		this.setTitle(t("setup.title"));
		const el = this.contentEl;
		el.createEl("p", { text: t("setup.intro") });
		if (!this.plugin.basesAvailable) {
			el.createDiv({ cls: "wgp-setup-warning", text: t("setup.basesOff") });
		}

		this.buildFoldersSection(el);
		this.buildLogSection(el);
		this.buildNamingSection(el);
		this.buildBaseSection(el);

		new Setting(el)
			.setDesc(t("setup.skipHint"))
			.addButton((btn) => btn.setButtonText(t("setup.skip")).onClick(() => this.close()))
			.addButton((btn) =>
				btn
					.setButtonText(t("setup.finish"))
					.setCta()
					.onClick(() => void this.finish()),
			);

		this.refresh();
	}

	onClose(): void {
		this.contentEl.empty();
		void this.finalize();
	}

	/** Dismissing the first-run modal without finishing keeps the defaults and doesn't show it again. */
	private async finalize(): Promise<void> {
		try {
			if (!this.applied && !this.plugin.settings.setupCompleted) {
				this.plugin.settings.setupCompleted = true;
				await this.plugin.saveSettings();
			}
		} finally {
			this.resolveClosed();
		}
	}

	// ---- sections -------------------------------------------------------

	private buildFoldersSection(el: HTMLElement): void {
		new Setting(el).setName(t("setup.foldersHeading")).setHeading();
		this.addFolderRow(el, {
			name: t("setup.mastersFolder.name"),
			desc: t("setup.mastersFolder.desc"),
			placeholder: "Masters",
			get: () => this.mastersFolder,
			set: (value) => (this.mastersFolder = value),
			allowEmpty: false,
		});
		this.addFolderRow(el, {
			name: t("setup.tasksFolder.name"),
			desc: t("setup.tasksFolder.desc"),
			placeholder: "Tasks",
			get: () => this.tasksFolder,
			set: (value) => (this.tasksFolder = value),
			allowEmpty: false,
		});
	}

	private buildLogSection(el: HTMLElement): void {
		new Setting(el).setName(t("setup.logHeading")).setHeading();

		new Setting(el)
			.setName(t("setup.logEnabled.name"))
			.setDesc(t("setup.logEnabled.desc"))
			.addToggle((toggle) =>
				toggle.setValue(this.logEnabled).onChange((value) => {
					this.logEnabled = value;
					this.refresh();
				}),
			);

		this.addFolderRow(el, {
			name: t("setup.logFolder.name"),
			desc: t("setup.logFolder.desc"),
			placeholder: "",
			get: () => this.logFolder,
			set: (value) => (this.logFolder = value),
			allowEmpty: true,
			isActive: () => this.logEnabled,
		});

		const nameSetting = new Setting(el).setName(t("setup.logName.name")).setDesc(t("setup.logName.desc"));
		nameSetting.addText((text) => {
			text.setPlaceholder(DEFAULT_LOG_NAME)
				.setValue(this.logName)
				.onChange((value) => {
					this.logName = value;
					this.refresh();
				});
			this.logControls.push(text);
		});
		this.addPreview(nameSetting, () => buildNotePath(this.logFolder, this.logName || DEFAULT_LOG_NAME, "md"));
	}

	private buildNamingSection(el: HTMLElement): void {
		new Setting(el).setName(t("setup.namingHeading")).setHeading();
		this.namingDescEl = el.createEl("p", { cls: "setting-item-description" });

		new Setting(el)
			.setName(t("setup.noteTag.name"))
			.setDesc(t("setup.noteTag.desc"))
			.addText((text) => {
				text.setPlaceholder("wgp")
					.setValue(this.noteTag)
					.onChange((value) => {
						this.noteTag = value;
						this.namingTouched = true;
					});
				this.namingControls.push(text);
			});

		new Setting(el)
			.setName(t("setup.useSuffixes.name"))
			.setDesc(t("setup.useSuffixes.desc"))
			.addToggle((toggle) => {
				toggle.setValue(this.useSuffixes).onChange((value) => {
					this.useSuffixes = value;
					this.namingTouched = true;
				});
				this.namingControls.push(toggle);
			});

		new Setting(el)
			.setName(t("setup.prefixProps.name"))
			.setDesc(t("setup.prefixProps.desc"))
			.addToggle((toggle) => {
				toggle.setValue(this.prefixProps).onChange((value) => {
					this.prefixProps = value;
					this.namingTouched = true;
					this.refresh();
				});
				this.namingControls.push(toggle);
			});

		new Setting(el).setName(t("setup.prefix.name")).addText((text) => {
			text.setPlaceholder("wgp")
				.setValue(this.prefix)
				.onChange((value) => {
					this.prefix = value;
					this.namingTouched = true;
				});
			this.prefixText = text;
		});
	}

	private buildBaseSection(el: HTMLElement): void {
		new Setting(el).setName(t("setup.boardHeading")).setHeading();

		new Setting(el)
			.setName(t("setup.createBase.name"))
			.setDesc(t("setup.createBase.desc"))
			.addToggle((toggle) =>
				toggle.setValue(this.createBase).onChange((value) => {
					this.createBase = value;
					this.refresh();
				}),
			);

		this.addFolderRow(el, {
			name: t("setup.baseFolder.name"),
			desc: t("setup.baseFolder.desc"),
			placeholder: "",
			get: () => this.baseFolder,
			set: (value) => (this.baseFolder = value),
			allowEmpty: true,
			isActive: () => this.createBase,
		});

		const nameSetting = new Setting(el).setName(t("setup.baseName.name"));
		nameSetting.addText((text) => {
			text.setPlaceholder(BASE_VIEW_NAME)
				.setValue(this.baseName)
				.onChange((value) => {
					this.baseName = value;
					this.refresh();
				});
			this.baseControls.push(text);
		});
		this.addPreview(nameSetting, () => buildNotePath(this.baseFolder, this.baseName || BASE_VIEW_NAME, "base"));
	}

	// ---- building blocks -------------------------------------------------

	/** Folder input with Obsidian's folder suggester (same as the Settings folder controls) and a Create button. */
	private addFolderRow(el: HTMLElement, opts: FolderRowOptions): void {
		const setting = new Setting(el).setName(opts.name).setDesc(opts.desc);
		const statusEl = setting.descEl.createDiv({ cls: "wgp-setup-status" });
		let text!: TextComponent;
		let button!: ButtonComponent;

		setting.addText((component) => {
			text = component;
			component
				.setPlaceholder(opts.placeholder)
				.setValue(opts.get())
				.onChange((value) => {
					opts.set(cleanFolderPath(value));
					this.refresh();
				});
			new FolderSuggest(this.app, component.inputEl, (path) => {
				opts.set(path);
				this.refresh();
			});
		});
		setting.addButton((component) => {
			button = component;
			component.setButtonText(t("setup.create")).onClick(() => void this.createFolder(opts.get()));
		});

		this.folderRows.push({ opts, text, button, statusEl });
	}

	/** A "Will be saved as …" line under a setting, recomputed on every refresh. */
	private addPreview(setting: Setting, compute: () => string): void {
		const el = setting.descEl.createDiv({ cls: "wgp-setup-status" });
		this.previewEls.push({ el, compute });
	}

	private folderState(path: string, allowEmpty: boolean): FolderState {
		if (!path) return allowEmpty ? "root" : "empty";
		const found = this.app.vault.getAbstractFileByPath(path);
		if (found instanceof TFolder) return "found";
		return found ? "conflict" : "missing";
	}

	private async createFolder(path: string): Promise<void> {
		if (!path || this.app.vault.getAbstractFileByPath(path)) return;
		try {
			await this.app.vault.createFolder(path);
		} catch (error) {
			console.error(`Week Grid Planner: failed to create folder "${path}".`, error);
			new Notice(t("setup.err.createFolder", { folder: path }));
		}
		this.refresh();
	}

	/** Whether the chosen masters/tasks folders already hold notes — then tag/property names need the migration flow in Settings. */
	private namingLocked(): boolean {
		const folders = [this.mastersFolder, this.tasksFolder];
		return this.app.vault
			.getMarkdownFiles()
			.some((file) => folders.some((folder) => isInsideFolder(file.path, folder)));
	}

	/** Re-evaluates every status line, Create button and greyed-out control from the current state. */
	private refresh(): void {
		for (const row of this.folderRows) {
			const active = row.opts.isActive ? row.opts.isActive() : true;
			const state = this.folderState(row.opts.get(), row.opts.allowEmpty);
			row.statusEl.setText(t(STATUS_KEY[state]));
			row.statusEl.toggleClass("is-warning", state === "missing" || state === "conflict");
			row.text.setDisabled(!active);
			row.button.setDisabled(!active || state !== "missing");
		}
		for (const preview of this.previewEls) {
			preview.el.setText(t("setup.willSaveAs", { path: preview.compute() }));
		}
		for (const control of this.logControls) control.setDisabled(!this.logEnabled);
		for (const control of this.baseControls) control.setDisabled(!this.createBase);

		const locked = this.namingLocked();
		this.namingDescEl?.setText(t(locked ? "setup.namingLocked" : "setup.namingDesc"));
		for (const control of this.namingControls) control.setDisabled(locked);
		this.prefixText?.setDisabled(locked || !this.prefixProps);
	}

	// ---- finishing -------------------------------------------------------

	/** First problem with the current choices, as a ready-to-show message, or null. */
	private validate(): string | null {
		if (!this.mastersFolder || !this.tasksFolder) return t("setup.err.folderRequired");
		if (this.mastersFolder === this.tasksFolder) return t("setup.err.sameFolder");

		if (this.logEnabled) {
			if (!isValidFileName(this.logName || DEFAULT_LOG_NAME)) return t("setup.err.logName");
			if (this.folderState(this.logFolder, true) !== "found" && this.logFolder) {
				return t("setup.err.logFolder", { folder: this.logFolder });
			}
		}

		if (this.createBase) {
			if (!isValidFileName(this.baseName || BASE_VIEW_NAME)) return t("setup.err.baseName");
			if (this.folderState(this.baseFolder, true) !== "found" && this.baseFolder) {
				return t("setup.err.baseFolder", { folder: this.baseFolder });
			}
		}

		if (this.namingTouched && !this.namingLocked()) {
			const tag = this.noteTag.trim().replace(/^#/, "");
			if (tag && /[\s#]/.test(tag)) return t("setup.err.tag");
			if (this.prefixProps && !/^[A-Za-z0-9_-]+$/.test(this.prefix.trim())) return t("setup.err.prefix");
		}
		return null;
	}

	private async finish(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			const problem = this.validate();
			if (problem) {
				new Notice(problem);
				return;
			}

			const s = this.plugin.settings;
			s.mastersFolder = this.mastersFolder;
			s.tasksFolder = this.tasksFolder;

			// Tag and property names change freely only while no notes carry the old ones;
			// otherwise they stay with Settings' migration flow. Untouched fields never overwrite what's there.
			if (this.namingTouched && !this.namingLocked()) {
				const tag = this.noteTag.trim().replace(/^#/, "");
				s.noteTag = tag;
				s.pendingNoteTag = tag;
				s.useTagSuffixes = this.useSuffixes;
				s.pendingUseTagSuffixes = this.useSuffixes;

				const prefix = this.prefix.trim();
				const names = { ...DEFAULT_FIELD_NAMES };
				if (this.prefixProps) {
					for (const field of CANONICAL_FIELDS) names[field] = prefixedFieldName(prefix, field);
				}
				s.fieldNames = names;
				s.pendingFieldNames = { ...names };
				if (prefix) s.fieldPrefix = prefix;
			}

			if (this.logEnabled) {
				s.activityLogEnabled = true;
				s.activityLogPath = buildNotePath(this.logFolder, this.logName || DEFAULT_LOG_NAME, "md");
			} else {
				s.activityLogEnabled = false;
			}

			s.setupCompleted = true;
			await this.plugin.saveSettings();
			this.plugin.refreshAllViews();

			const basePath = buildNotePath(this.baseFolder, this.baseName || BASE_VIEW_NAME, "base");
			const baseFile = this.createBase ? await this.createBaseFile(basePath, s.tasksFolder) : null;

			await writeLog(
				this.app,
				s.activityLogEnabled,
				s.activityLogPath,
				this.firstRun ? "First-time setup completed" : "Setup changed",
				{
					details: [
						`Masters folder: ${s.mastersFolder}`,
						`Tasks folder: ${s.tasksFolder}`,
						...(baseFile ? [`Base created: ${baseFile.path}`] : []),
					],
				},
			);

			this.applied = true;
			this.close();
			new Notice(t("setup.done"));
			if (baseFile) await this.app.workspace.getLeaf(false).openFile(baseFile);
		} finally {
			this.busy = false;
		}
	}

	/** Creates the Base file unless one is already there (then it's left untouched and reported). */
	private async createBaseFile(path: string, tasksFolder: string): Promise<TFile | null> {
		if (this.app.vault.getAbstractFileByPath(path)) {
			new Notice(t("setup.baseExists", { path }));
			return null;
		}
		try {
			return await this.app.vault.create(path, buildBaseContent(tasksFolder, WEEK_GRID_VIEW_TYPE, BASE_VIEW_NAME));
		} catch (error) {
			console.error(`Week Grid Planner: failed to create "${path}".`, error);
			new Notice(t("setup.baseFailed", { path }));
			return null;
		}
	}
}
