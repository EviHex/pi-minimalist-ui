/**
 * TUI components. Purely presentational: they render painted rows (see row.ts)
 * and know nothing about themes, tools, or run grouping.
 *
 * Kept free of Pi extension API imports so unit tests can exercise the real
 * production components without loading an extension runtime.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { gutterWidth, type Hit, type Row } from "./row.ts";

/**
 * Injectable timer pair. Production passes Node's globals; tests pass fakes so
 * the elapsed timer can be advanced without sleeping and leaks are detectable.
 */
export type Timers = {
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

/** Run `callback` once after `ms`. Timers only has intervals, so the first tick clears its own. */
export function once(timers: Timers, ms: number, callback: () => void): void {
  const handle = timers.setInterval(() => {
    timers.clearInterval(handle);
    callback();
  }, ms);
}

export const realTimers: Timers = {
  setInterval: (callback, ms) => {
    const handle = setInterval(callback, ms);
    // A forgotten ticker must never hold the process open.
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * Resolve what to draw, at render time. `null` means draw NOTHING (zero lines),
 * which is how run grouping hides a row. Resolved on every render, so a config
 * toggle repaints existing transcript rows with no core rebuild.
 *
 * Receives the real terminal width, because detail truncation budgets depend on
 * it and TUI only reveals the width during render(). Passing a fixed character
 * count from the caller cannot adapt to the actual viewport.
 */
export type ResolveRow = (width: number) => Row | null;

/** Columns the details must keep on each line before wrapping is worth it. */
const MIN_WRAP_COLUMNS = 10;

/**
 * An expanded row's details wrapped under themselves (a hanging indent below
 * `glyph label`), or undefined when the terminal is too narrow to wrap
 * usefully: the caller then truncates as usual. A body that fits wraps to a
 * single line.
 */
function wrapped({ head, body }: { head: string; body: string }, room: number): string[] | undefined {
  const indent = visibleWidth(head) + 1;
  if (room - indent < MIN_WRAP_COLUMNS) return undefined;
  const pad = " ".repeat(indent);
  return wrapTextWithAnsi(body, room - indent).map((line, i) => (i === 0 ? `${head} ` : pad) + line);
}

/**
 * Paint a resolved row at `width`; `null` renders ZERO lines.
 *
 * TUI pads each line to terminal width, so no manual trailing padding is
 * needed. truncateToWidth understands ANSI codes and wide Unicode glyphs, so
 * colored text truncates at VISIBLE columns. The gutter is a fixed-width
 * prefix, so the content gets the remaining columns. Width comes from the
 * row's OWN gutter text, so a disabled gutter reclaims those columns.
 */
function renderRow(row: Row | null, width: number): string[] {
  if (row === null) return [];
  const room = Math.max(1, width - gutterWidth(row.gutter));
  const paint = (line: string) => row.gutter + line;
  const lines = row.wrap ? wrapped(row.wrap, room) : undefined;
  if (lines) return lines.map(paint);
  return [paint(truncateToWidth(row.text, room, "…"))];
}

function isLeftClick(event: TuiMouseEvent): boolean {
  return event.type === "click" && event.button === "left";
}

/** The clickable segment under a content column, or undefined. */
function hitAt(hits: Hit[] | undefined, x: number): string | undefined {
  return hits?.find((hit) => x >= hit.start && x < hit.end)?.key;
}

/** A row resolver's click callback: the hit segment (if any) and whether the header line was clicked. */
type RowClick = (hit: string | undefined, onHeader: boolean) => boolean;

/**
 * Marks a component whose `render` may draw ZERO lines for a folded/hidden row,
 * with a cheap `(width) => boolean` predicate. `core-patch.ts` uses it to hide
 * the spacer before a folded sibling WITHOUT rendering native Markdown twice;
 * components without the marker are assumed non-empty.
 */
export const RENDERS_NOTHING = Symbol.for("pi.minimalist.renders-nothing");

/**
 * One physical terminal line (several for an expanded row) with width-aware
 * truncation and full-width color.
 *
 * Pi's Text component wraps long strings. That is correct for prose but made a
 * long path spill onto a second line in a renderer meant for one line. TUI
 * only supplies the real terminal width during render(), so truncating with a
 * fixed character count in the caller cannot solve this reliably.
 *
 * The one exception is an EXPANDED row (`row.wrap`): there the user asked to see
 * everything, so a long command wraps under its own details instead.
 */
export class CompactLine implements Component {
  private resolve: ResolveRow = () => null;
  private click?: RowClick;
  /** Did the last render draw a header line at y=0? */
  private headed = false;
  /** Hit ranges and gutter width of the last painted main row, for click lookup. */
  private lastHits?: Hit[];
  private lastGutter = 0;
  private ticker: unknown;
  private timers: Timers;

  constructor(timers: Timers = realTimers) {
    this.timers = timers;
    (this as unknown as Record<symbol, unknown>)[RENDERS_NOTHING] = (width: number) => this.resolve(width) === null;
  }

  /**
   * Install the row resolver. Called on every updateDisplay with fresh state.
   * `click` returning true stops Pi's own left-click (expand) handler; its
   * arguments are the hit segment under the click (if any) and whether the click
   * landed on the row's header line.
   */
  setRow(resolve: ResolveRow, click?: RowClick): void {
    this.resolve = resolve;
    this.click = click;
  }

  // Pi's MouseRegion asks its child first, so a handled click never reaches
  // the region's own expand/collapse toggle.
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!isLeftClick(event)) return undefined;
    // `y` is local to THIS component (Container subtracts earlier siblings).
    if (this.headed && event.y === 0) return this.click?.(undefined, true) ? { handled: true } : undefined;
    // Below the optional header + blank separator, only the main row is ours;
    // clicks on `follow` rows fall through to Pi's own toggle.
    const mainLine = this.headed ? 2 : 0;
    if (event.y !== mainLine) return undefined;
    const hit = hitAt(this.lastHits, event.x - this.lastGutter);
    return this.click?.(hit, false) ? { handled: true } : undefined;
  }

  /**
   * Repaint once per second while a tool runs, so the elapsed timer ticks even
   * for silent commands that produce no streaming output (the only other
   * repaint trigger). stopTicker() clears it at a final state.
   */
  startTicker(requestRender: () => void): void {
    if (this.ticker !== undefined) return; // already ticking
    this.ticker = this.timers.setInterval(requestRender, 1000);
  }

  stopTicker(): void {
    if (this.ticker !== undefined) {
      this.timers.clearInterval(this.ticker);
      this.ticker = undefined;
    }
  }

  render(width: number): readonly string[] {
    const row = this.resolve(width);
    this.headed = row?.header !== undefined;
    this.lastHits = row?.hits;
    this.lastGutter = row ? gutterWidth(row.gutter) : 0;
    const lines = [...(row?.header ? [...renderRow(row.header, width), ""] : []), ...renderRow(row, width)];
    // Follow rows belong to the same host (a segmented summary's own expanded row).
    if (row?.follow) for (const follow of row.follow) lines.push(...renderRow(follow, width));
    return lines;
  }

  // Component contract allows cached components to be invalidated. This class
  // computes one cheap line every render, so no cache needs clearing.
  invalidate(): void {}
}

/**
 * Assistant prose or native thinking that a fold may take over: the resolver
 * returns a Row to draw it instead, `null` to hide it (zero lines), or
 * `undefined` to leave `inner` untouched (with an opened run's header line
 * and one blank line above it, when `header` supplies one). Clicks on the
 * summary or header go to `click`; other mouse events on the native output
 * forward to `inner`.
 */
export class FoldableProse implements Component {
  private inner: Component;
  private resolve: (width: number) => Row | null | undefined;
  private header: () => Row | undefined;
  private click: RowClick;
  /** What the last render drew: nothing, a folded summary, a summary above inner, or `inner`. */
  private mode: "hidden" | "summary" | "summaryInner" | "native" = "hidden";
  /** Rendered header line count above `inner` (excluding the blank separator) when `mode === "native"`. */
  private headerLines = 0;
  /** Summary line count when the summary (or summary + inner) is drawn. */
  private summaryLines = 0;
  private lastHits?: Hit[];
  private lastGutter = 0;

  /**
   * `header` is the opened-run header to draw above the native output; `click`
   * has the same contract as `CompactLine.setRow`'s: it gets the hit segment and
   * whether the click landed on that header line.
   */
  constructor(
    inner: Component,
    resolve: (width: number) => Row | null | undefined,
    header: () => Row | undefined,
    click: RowClick,
  ) {
    this.inner = inner;
    this.resolve = resolve;
    this.header = header;
    this.click = click;
    // Only a `null` resolution draws nothing; native mode renders non-empty
    // Markdown/Text inner components, so the probe needs no inner render.
    (this as unknown as Record<symbol, unknown>)[RENDERS_NOTHING] = (width: number) => this.resolve(width) === null;
  }

  render(width: number): readonly string[] {
    const row = this.resolve(width);
    if (row !== undefined) {
      if (row === null) {
        this.mode = "hidden";
        this.summaryLines = 0;
        this.headerLines = 0;
        return [];
      }
      this.lastHits = row.hits;
      this.lastGutter = gutterWidth(row.gutter);
      const summary = renderRow(row, width);
      this.summaryLines = summary.length;
      this.headerLines = 0;
      if (row.withInner) {
        // A summary host may need to show its own content (native thinking whose
        // `think` segment is expanded) directly below the summary line.
        this.mode = "summaryInner";
        return [...summary, ...this.inner.render(width)];
      }
      this.mode = "summary";
      return summary;
    }
    this.mode = "native";
    this.lastHits = undefined;
    this.lastGutter = 0;
    const header = this.header();
    if (!header) {
      this.headerLines = 0;
      return this.inner.render(width);
    }
    const headerLines = renderRow(header, width);
    this.headerLines = headerLines.length;
    return [...headerLines, "", ...this.inner.render(width)];
  }

  /** Forward a click past `offset` lines to the wrapped component (coordinates shifted). */
  private forward(event: TuiMouseEvent, offset: number): TuiMouseEventResult | undefined {
    const y = event.y - offset;
    const height = event.height - offset;
    if (y < 0 || y >= height) return undefined;
    // shortcut: calls inner.handleMouse directly because pi-tui does not export child mouse dispatch (so capture/focus targets this wrapper), upgrade if pi-tui exports one.
    return this.inner.handleMouse?.({ ...event, y, height });
  }

  // Summary and header clicks toggle the fold (or one segment); events on the
  // native output below forward to `inner` (unhandled events return undefined so
  // Pi's own thinking MouseRegion keeps working). `y` is local to THIS component.
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.mode === "hidden") return undefined;
    if (this.mode === "summary" || this.mode === "summaryInner") {
      if (event.y >= 0 && event.y < this.summaryLines) {
        if (!isLeftClick(event)) return undefined;
        const hit = hitAt(this.lastHits, event.x - this.lastGutter);
        return this.click(hit, false) ? { handled: true } : undefined;
      }
      if (this.mode === "summary") return undefined;
      return this.forward(event, this.summaryLines);
    }
    const onHeader = event.y >= 0 && event.y < this.headerLines;
    if (onHeader) {
      return isLeftClick(event) && this.click(undefined, true) ? { handled: true } : undefined;
    }
    const offset = this.headerLines > 0 ? this.headerLines + 1 : 0;
    return this.forward(event, offset);
  }

  invalidate(): void {
    this.inner.invalidate?.();
  }
}

/**
 * Collapsed results must render ZERO lines, not one blank line.
 *
 * Pi's Text component returns [""] for empty strings (one blank row), which
 * doubled the height of every collapsed tool call. This is the only safe way to
 * say "no content at all" while still returning a Component, as the
 * renderResult slot contract requires.
 */
export class EmptyComponent implements Component {
  render(): readonly string[] {
    return [];
  }

  invalidate(): void {}
}

/**
 * Wraps another component and prefixes EVERY line it renders with a gutter, so
 * expanded output stays visually attached to the call row above it instead of
 * blending into model prose.
 *
 * The inner component renders at a reduced width (the gutter occupies real
 * columns), otherwise its own wrapping/truncation would overflow the row.
 */
export class GutteredComponent implements Component {
  private inner: Component;
  private gutterText: string;
  private gutterCols: number;

  constructor(inner: Component, gutterText: string) {
    this.inner = inner;
    this.gutterText = gutterText;
    this.gutterCols = gutterWidth(gutterText);
  }

  /** Swap in the newest inner component while keeping this wrapper stable. */
  setInner(inner: Component): void {
    this.inner = inner;
  }

  /** Refresh the gutter when settings or theme change across renders. */
  setGutter(gutterText: string): void {
    this.gutterText = gutterText;
    this.gutterCols = gutterWidth(gutterText);
  }

  render(width: number): readonly string[] {
    const lines = this.inner.render(Math.max(1, width - this.gutterCols));
    return lines.map((line) => this.gutterText + line);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const x = event.x - this.gutterCols;
    const width = event.width - this.gutterCols;
    if (x < 0 || x >= width || event.y < 0 || event.y >= event.height) return undefined;
    // shortcut: calls inner.handleMouse directly because pi-tui does not export child mouse dispatch (so capture/focus targets this wrapper), upgrade if pi-tui exports one.
    return this.inner.handleMouse?.({ ...event, x, width });
  }

  invalidate(): void {
    this.inner.invalidate?.();
  }
}
