/**
 * Pure helpers for the first-run setup and the log-path validation — no
 * Obsidian or DOM imports, so they can be unit-tested in plain Node.
 */

/** Characters Obsidian doesn't allow in a note's file name (plus the ones that break links). */
const INVALID_NAME_CHARS = /[\\/:*?"<>|#^[\]]/;

/**
 * A folder path as typed by the person, tidied: backslashes become slashes,
 * repeated slashes collapse, and leading/trailing slashes and spaces go.
 * An empty result means the vault root.
 */
export function cleanFolderPath(input: string): string {
	return input
		.trim()
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^\/+|\/+$/g, "")
		.trim();
}

/** True if `name` can be used as a note's file name (without extension). */
export function isValidFileName(name: string): boolean {
	const trimmed = name.trim();
	return trimmed.length > 0 && !INVALID_NAME_CHARS.test(trimmed) && !/^\.+$/.test(trimmed);
}

/**
 * Vault path for a note named `name` inside `folder` ("" = vault root).
 * The extension is added for the person; one they typed themselves isn't doubled.
 */
export function buildNotePath(folder: string, name: string, extension: "md" | "base"): string {
	const base = name.trim().replace(new RegExp(`\\.${extension}$`, "i"), "");
	const file = `${base}.${extension}`;
	const cleanFolder = cleanFolderPath(folder);
	return cleanFolder ? `${cleanFolder}/${file}` : file;
}

/** Inverse of buildNotePath for `.md` paths: `Logs/Plugin log.md` → `{ folder: "Logs", name: "Plugin log" }`. */
export function splitNotePath(path: string): { folder: string; name: string } {
	const slash = path.lastIndexOf("/");
	const folder = slash >= 0 ? path.slice(0, slash) : "";
	const file = slash >= 0 ? path.slice(slash + 1) : path;
	return { folder, name: file.replace(/\.(md|base)$/i, "") };
}

/** Folder part of a vault path ("" for the vault root). */
export function parentFolder(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash >= 0 ? path.slice(0, slash) : "";
}

/** Why a log note path is unusable, or null if its shape is fine (existence of the folder is checked by the caller). */
export function checkLogPath(path: string): "empty" | "extension" | null {
	const trimmed = path.trim();
	if (!trimmed) return "empty";
	return /\.md$/i.test(trimmed) ? null : "extension";
}

/** True if a vault file path lies inside `folder` (at any depth). */
export function isInsideFolder(filePath: string, folder: string): boolean {
	return folder !== "" && filePath.startsWith(`${folder}/`);
}

/**
 * Content of a `.base` file holding one Week Grid Planner view, filtered to
 * the tasks folder. Without that filter the view would show every note in
 * the vault. The filter is a single-quoted YAML scalar so a folder name
 * containing `: ` or `#` can't break the YAML.
 */
export function buildBaseContent(tasksFolder: string, viewType: string, viewName: string): string {
	const escapedForFormula = tasksFolder.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	const formula = `file.inFolder("${escapedForFormula}")`;
	const yamlScalar = `'${formula.replace(/'/g, "''")}'`;
	return ["filters:", "  and:", `    - ${yamlScalar}`, "views:", `  - type: ${viewType}`, `    name: ${viewName}`, ""].join("\n");
}
