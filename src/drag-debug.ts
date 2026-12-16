/**
 * TEMPORARY — development-only drag-and-drop trace. Not a feature.
 *
 * To remove it completely: delete this file, delete every line tagged
 * `DRAGDEBUG` in view.ts and main.ts (`grep -rn DRAGDEBUG src`), and drop the
 * 0.3.27 CHANGELOG entry. Nothing else depends on it.
 *
 * It only observes — it never changes how the board behaves. Events are kept
 * in memory (ring buffer) and only recorded in two situations: while a drag is
 * in progress (plus a few seconds after it, to catch the board settling after
 * the drop), and for a couple of seconds after any press on a card — pointer
 * down / up / cancel, the click, and whatever the board does in response
 * (renders, animations). The second one is for "I clicked and nothing
 * happened" bugs. The buffer is written to `drag-debug.log` in the plugin's
 * own folder a few seconds after the last event (never per event), and the
 * "Copy drag debug log (temporary)" command puts it on the clipboard.
 */
import { apiVersion, App, Notice, Platform, Plugin } from "obsidian";

const MAX_EVENTS = 1500;
const FLUSH_DELAY_MS = 3000;
/** How long after dragend events are still recorded (covers the +2.5 s state snapshot). */
const POST_DRAG_WINDOW_MS = 7000;
/** How long events keep being recorded after a press on a card: the click, the re-render it causes, and the animation after that. */
const PRESS_WINDOW_MS = 2500;

let appRef: App | null = null;
let logPath = "";
let header = "";
const events: string[] = [];
let t0 = performance.now();
let dragging = false;
let activeUntil = 0;
let pressWindowUntil = 0;
let renderSeq = 0;

// The press currently in progress (pointerdown seen, pointerup/cancel not yet).
let pressTarget: Element | null = null;
let pressAt = 0;
let pressX = 0;
let pressY = 0;
// Which card the pointer is over, and since when — a click right after entering a card can beat the hover-only ✓/⋮ buttons into existence.
let hoveredCard: Element | null = null;
let hoveredCardSince = 0;
let flushTimer: number | undefined;

/** Short description of a DOM node for the log, e.g. "div.wgp-card". */
function elLabel(node: EventTarget | Element | null): string {
	if (!(node instanceof Element)) return "?";
	const classes = typeof node.className === "string" ? node.className.split(/\s+/).filter(Boolean).slice(0, 2) : [];
	return node.tagName.toLowerCase() + (classes.length ? "." + classes.join(".") : "");
}

export function dragDebugInit(plugin: Plugin, pluginDir: string | undefined, pluginVersion: string): void {
	appRef = plugin.app;

	// Window-level, bubble-phase listeners: they run after the view's own handlers, so
	// `defaultPrevented` tells us whether the drag was accepted (the thing that decides if a drop happens).
	plugin.registerDomEvent(window, "dragenter", (ev) => {
		dbg("dragenter", { into: elLabel(ev.target), accepted: ev.defaultPrevented });
	});
	plugin.registerDomEvent(window, "dragover", (ev) => {
		if (!ev.defaultPrevented) dbg("dragover NOT accepted", { over: elLabel(ev.target) });
	});
	plugin.registerDomEvent(window, "dragend", (ev) => {
		dbg("dragend (window)", {
			dropEffect: ev.dataTransfer?.dropEffect,
			x: Math.round(ev.clientX),
			y: Math.round(ev.clientY),
			under: elLabel(document.elementFromPoint(ev.clientX, ev.clientY)),
		});
	});

	// Presses, releases and clicks on cards. Capture phase, so the log still sees them when a
	// card's own handler calls stopPropagation() (the ✓ / ⋮ buttons and the card text all do).
	plugin.registerDomEvent(
		window,
		"pointerover",
		(ev) => {
			const card = ev.target instanceof Element ? ev.target.closest(".wgp-card") : null;
			if (card !== hoveredCard) {
				hoveredCard = card;
				hoveredCardSince = performance.now();
			}
		},
		true,
	);
	plugin.registerDomEvent(
		window,
		"pointerdown",
		(ev) => {
			const card = ev.target instanceof Element ? ev.target.closest(".wgp-card") : null;
			if (!(ev.target instanceof Element) || !card) return;
			const now = performance.now();
			if (!dragging && now > activeUntil && now > pressWindowUntil) {
				// A fresh press with nothing else being recorded: start a new block with its own clock.
				t0 = now;
				events.push(`--- ${new Date().toISOString()} (press) ---`);
			}
			pressWindowUntil = now + PRESS_WINDOW_MS;
			pressTarget = ev.target;
			pressAt = now;
			pressX = ev.clientX;
			pressY = ev.clientY;
			const completeBtn = card.querySelector(".wgp-card-complete");
			dbg("pointerdown", {
				on: elLabel(ev.target),
				card: cardLabel(card),
				pointer: ev.pointerType,
				button: ev.button,
				x: Math.round(ev.clientX),
				y: Math.round(ev.clientY),
				msSincePointerEnteredCard: hoveredCard === card ? Math.round(now - hoveredCardSince) : null,
				completeButtonShown: completeBtn ? getComputedStyle(completeBtn).display !== "none" : null,
			});
		},
		true,
	);
	plugin.registerDomEvent(
		window,
		"pointerup",
		(ev) => {
			if (pressTarget === null) return;
			dbg("pointerup", {
				on: elLabel(ev.target),
				sameElementAsPress: ev.target === pressTarget,
				pressedElementStillInDom: pressTarget.isConnected,
				heldMs: Math.round(performance.now() - pressAt),
				movedPx: Math.round(Math.hypot(ev.clientX - pressX, ev.clientY - pressY)),
			});
			pressTarget = null;
		},
		true,
	);
	plugin.registerDomEvent(
		window,
		"pointercancel",
		() => {
			if (pressTarget === null) return;
			// Fires when the browser takes the gesture over — typically a native drag starting.
			dbg("pointercancel (browser took over the press)", {
				heldMs: Math.round(performance.now() - pressAt),
				pressedElementStillInDom: pressTarget.isConnected,
			});
			pressTarget = null;
		},
		true,
	);
	plugin.registerDomEvent(
		window,
		"click",
		(ev) => {
			dbg("click", {
				on: elLabel(ev.target),
				button: ev.button,
				mods: [ev.ctrlKey && "ctrl", ev.shiftKey && "shift", ev.metaKey && "meta", ev.altKey && "alt"].filter(Boolean).join("+"),
			});
		},
		true,
	);
	logPath = pluginDir ? `${pluginDir}/drag-debug.log` : "";
	header = `Week Grid Planner drag debug log — plugin ${pluginVersion}, Obsidian API ${apiVersion}, ${
		Platform.isMobile ? "mobile" : "desktop"
	}`;
}

/** Id to tell overlapping async renders apart in the log. */
export function nextRenderId(): number {
	return ++renderSeq;
}

/** Human-readable label for a card element: its visible title, else its path. */
export function cardLabel(el: Element | null): string {
	if (!el) return "(none)";
	const text = el.querySelector(".wgp-card-text")?.textContent;
	return (text ?? el.getAttribute("data-path") ?? "?").slice(0, 28);
}

/** Human-readable label for a column list ("Mon 2 Nov") or the Someday list. */
export function listLabel(listEl: HTMLElement): string {
	if (listEl.classList.contains("wgp-someday-list")) return "someday";
	const column = listEl.parentElement;
	const day = column?.querySelector(".wgp-column-day")?.textContent ?? "?";
	const date = column?.querySelector(".wgp-column-date")?.textContent ?? "";
	return `${day} ${date}`.trim();
}

export function dbg(event: string, data?: Record<string, unknown>): void {
	const now = performance.now();
	if (event === "dragstart") {
		dragging = true;
		// A drag that began with a press on a card keeps that press's clock and block.
		if (now > pressWindowUntil) {
			t0 = now;
			events.push(`--- ${new Date().toISOString()} ---`);
		}
	} else if (!dragging && now > activeUntil && now > pressWindowUntil) {
		return;
	}

	const ms = String(Math.round(now - t0)).padStart(5);
	events.push(`+${ms}ms ${event}${data ? " " + JSON.stringify(data) : ""}`);
	if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);

	if (event === "dragend") {
		dragging = false;
		activeUntil = now + POST_DRAG_WINDOW_MS;
	}
	scheduleFlush();
}

/** What the board looks like right now — the "silly glitch" detector: stuck placeholder, hidden card, leftover animation styles, duplicated cards. */
export function dragDebugSnapshot(label: string, rootEl: HTMLElement, placeholderEl: HTMLElement | null): void {
	const cards = Array.from(rootEl.querySelectorAll<HTMLElement>(".wgp-card[data-path]"));
	const paths = cards.map((c) => c.getAttribute("data-path"));
	const duplicates = paths.filter((p, i) => paths.indexOf(p) !== i).length;
	dbg(label, {
		cards: cards.length,
		duplicatePaths: duplicates,
		dragInProgress: dragging, // true = this snapshot (a leftover timer from the previous drop) landed inside a NEW drag
		placeholderConnected: !!placeholderEl?.isConnected,
		placeholdersInDom: rootEl.querySelectorAll(".wgp-card-placeholder").length,
		hiddenCards: cards.filter((c) => c.style.display === "none").map(cardLabel),
		leftoverInlineAnim: cards.filter((c) => c.style.transition || c.style.transform).map(cardLabel),
	});
}

/** Board-state snapshots shortly after a drop, once the normal reactivity should have finished. */
export function dragDebugAfterDrop(rootEl: HTMLElement, getPlaceholder: () => HTMLElement | null): void {
	for (const delay of [300, 2500]) {
		window.setTimeout(() => dragDebugSnapshot(`state ${delay}ms after drop`, rootEl, getPlaceholder()), delay);
	}
}

function logText(): string {
	return [header, ...events].join("\n") + "\n";
}

async function flush(): Promise<void> {
	if (!appRef || !logPath) return;
	try {
		await appRef.vault.adapter.write(logPath, logText());
	} catch {
		// Dev-only tool: a failed write must never disturb the plugin.
	}
}

function scheduleFlush(): void {
	window.clearTimeout(flushTimer);
	flushTimer = window.setTimeout(() => void flush(), FLUSH_DELAY_MS);
}

export async function dragDebugCopy(): Promise<void> {
	await flush();
	try {
		await navigator.clipboard.writeText(logText());
		new Notice(`Drag debug log copied (${events.length} lines).`);
	} catch {
		new Notice("Couldn't copy the drag debug log — it was saved as drag-debug.log in the plugin folder.");
	}
}
