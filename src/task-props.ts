/**
 * Pure helpers for the task popup — no Obsidian or DOM imports, so they can
 * be unit-tested in plain Node.
 */

import type { ColorPaletteEntry } from "./color-utils";
import type { FieldNameMap } from "./fields";
import { STATUS_CANCELLED, STATUS_DONE, STATUS_PENDING } from "./schema";

/** Characters Obsidian doesn't allow in a note's file name (plus the ones that break links). */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|#^[\]]/g;

/** How a frontmatter value is edited in the popup. */
export type PropKind = "text" | "number" | "checkbox" | "date" | "list" | "readonly";

/** What the "add property" type picker offers (a subset: `readonly` is never created by hand). */
export const ADDABLE_KINDS: PropKind[] = ["text", "number", "checkbox", "date", "list"];

export function isIsoDate(value: unknown): value is string {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Picks the editor for an existing value. Anything the editors can't round-trip safely is read-only. */
export function kindOf(value: unknown): PropKind {
	if (typeof value === "boolean") return "checkbox";
	if (typeof value === "number") return "number";
	if (isIsoDate(value)) return "date";
	if (value === null || value === undefined || typeof value === "string") return "text";
	if (Array.isArray(value) && value.every((item) => typeof item === "string" || typeof item === "number")) return "list";
	return "readonly";
}

/** What a brand-new property of this kind starts as. Empty values are `null` (what Obsidian itself writes for an empty property). */
export function initialValueFor(kind: PropKind): unknown {
	if (kind === "checkbox") return false;
	if (kind === "list") return [];
	return null;
}

/** Text typed into a number field -> the value to store. "" means empty (`null`); anything that isn't a finite number is `undefined` (rejected). */
export function parseNumberInput(text: string): number | null | undefined {
	const trimmed = text.trim();
	if (trimmed === "") return null;
	const value = Number(trimmed.replace(",", "."));
	return Number.isFinite(value) ? value : undefined;
}

/** The items of a list property as strings. */
export function listItems(value: unknown): string[] {
	return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

/** Text typed as a property key -> a usable key, or null if it's empty. */
export function cleanPropertyKey(input: string): string | null {
	const key = input.trim();
	return key ? key : null;
}

/** The keys the popup edits through its own controls (so they don't also show up in the property list). */
export function dedicatedKeys(fieldNames: FieldNameMap): Set<string> {
	return new Set([fieldNames.date, fieldNames.status, fieldNames.color]);
}

/** Plugin bookkeeping: shown in the property list but locked, because hand edits can detach an occurrence from its master or scramble the order. */
export function lockedKeys(fieldNames: FieldNameMap): Set<string> {
	return new Set([fieldNames.master_id, fieldNames.original_date, fieldNames.order, fieldNames.rrule]);
}

/**
 * New base name (no extension) for a note whose title was edited. The
 * `Title — YYYY-MM-DD` shape is kept: whatever follows the last " — " in the
 * current name stays. Null if the new title is empty once illegal characters
 * are removed.
 */
export function retitleBasename(currentBasename: string, newTitle: string): string | null {
	const safeTitle = newTitle.replace(ILLEGAL_NAME_CHARS, "").replace(/\s+/g, " ").trim();
	if (!safeTitle) return null;
	const parts = currentBasename.split(" — ");
	return parts.length > 1 ? `${safeTitle} — ${parts[parts.length - 1]}` : safeTitle;
}

/** The title part of `Title — YYYY-MM-DD` (same rule as the board's cards). */
export function titleOf(basename: string): string {
	const parts = basename.split(" — ");
	return parts.length > 1 ? parts.slice(0, -1).join(" — ") : basename;
}

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** Splits a note into its frontmatter block (including the closing `---` line) and everything after it. */
export function splitFrontmatter(content: string): { head: string; body: string } {
	const match = FRONTMATTER.exec(content);
	if (!match) return { head: "", body: content };
	return { head: match[0], body: content.slice(match[0].length) };
}

/** The part of a note's body the popup edits: the body without the blank lines that separate it from the frontmatter. */
export function editableBody(content: string): string {
	return splitFrontmatter(content).body.replace(/^(?:[ \t]*\r?\n)+/, "");
}

/**
 * Replaces a note's body, leaving its frontmatter byte-for-byte as it was.
 * A blank line separates the two (the shape the plugin writes new notes in);
 * an emptied body leaves the frontmatter alone.
 */
export function replaceBody(content: string, newBody: string): string {
	const { head } = splitFrontmatter(content);
	const text = newBody.replace(/\s+$/, "");
	if (!text) return head;
	// Follow the note's own line endings (a CRLF note stays CRLF).
	const eol = head.includes("\r\n") ? "\r\n" : "\n";
	const body = text.replace(/\r?\n/g, eol);
	return head ? `${head}${eol}${body}${eol}` : `${body}${eol}`;
}

/** Whether a click on a card opens the popup: the main setting, and on mobile also the mobile-only one. */
export function popupEnabled(openTaskPopup: boolean, openTaskPopupMobile: boolean, isMobile: boolean): boolean {
	return openTaskPopup && (!isMobile || openTaskPopupMobile);
}

/** Result of reading the color field: a value to store (null = remove the color), or not valid. */
export type ColorInput = { ok: true; value: string | null } | { ok: false };

/** Text typed in the color field -> what to store: a hex code (normalized to upper case), a palette name (canonical spelling), or nothing for an empty field. */
export function parseColorInput(text: string, palette: ColorPaletteEntry[]): ColorInput {
	const trimmed = text.trim();
	if (!trimmed) return { ok: true, value: null };
	if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return { ok: true, value: trimmed.toUpperCase() };
	const byName = palette.find((entry) => entry.name.toLowerCase() === trimmed.toLowerCase());
	return byName ? { ok: true, value: byName.name } : { ok: false };
}

/** Palette entries whose name contains what was typed (all of them for an empty field; none while a hex code is being typed). */
export function filterPalette(text: string, palette: ColorPaletteEntry[]): ColorPaletteEntry[] {
	const needle = text.trim().toLowerCase();
	if (needle.startsWith("#")) return [];
	return palette.filter((entry) => entry.name.toLowerCase().includes(needle));
}

/** The check button: done -> back to explicit pending (like the card), anything else -> done. */
export function toggleDoneStatus(current: unknown): string {
	return current === STATUS_DONE ? STATUS_PENDING : STATUS_DONE;
}

/** "Cancel task" / "Restore task": cancelled -> pending, anything else -> cancelled. */
export function toggleCancelledStatus(current: unknown): string {
	return current === STATUS_CANCELLED ? STATUS_PENDING : STATUS_CANCELLED;
}
