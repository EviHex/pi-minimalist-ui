/**
 * The row data model, and the ONLY place that turns a row into colored text.
 *
 * TWO RULES THIS FILE ENFORCES
 * ---------------------------
 * 1. Rows are described as DATA and painted exactly once. Nothing downstream may
 *    re-parse painted text (splitting `"read src/a.ts"` on the first space
 *    assumes no label contains a space).
 *
 * 2. Theme and settings are bound ONCE, in a `Painter`, so painting never
 *    depends on load order and one test cannot leak settings into the next.
 *
 * Free of Pi extension-API runtime imports, so tests exercise real painting
 * without an extension runtime.
 */

// Type-only: erased at runtime, but makes a mistyped token ("succes") a compile
// error instead of a theme.fg() throw that core turns into a verbose card.
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { OPEN_MARKER, type Config } from "./config.ts";

/**
 * Minimal theme surface. Pi's real Theme satisfies it; tests pass a fake that
 * renders `<token>text</token>` so assertions name the token instead of
 * depending on the machine's palette.
 *
 * Method shorthand (not property-with-function-type) on purpose: methods are
 * bivariant, so Pi's Theme stays assignable under strictFunctionTypes.
 */
export type ThemeLike = {
  fg(token: ThemeColor, text: string): string;
};

/** One painted row. `text` is already colored; truncation happens at render. */
export type Row = {
  /** Pre-colored left marker, or "" when the gutter is disabled. */
  gutter: string;
  /** Fully colored row content. */
  text: string;
  /**
   * Set on an expanded row: wrap instead of truncating. `head` is the colored
   * `glyph label` prefix (no timer badge, whose width changes) and `body` the
   * colored `[badge] details`; continuation lines are indented under `head`.
   */
  wrap?: { head: string; body: string };
  /** Header line drawn above an opened run's first row (then one blank line); clicking it folds the run back. */
  header?: Row;
  /**
   * Rows drawn directly below `text` by the same host (a segmented summary whose
   * host entry's own segment is expanded draws that entry's normal row here).
   */
  follow?: Row[];
  /** Assistant hosts only: also draw the wrapped inner component below the summary. */
  withInner?: boolean;
  /**
   * Clickable regions of `text`, in visible columns relative to the content
   * (after the gutter). A segmented activity summary uses one per segment.
   */
  hits?: Hit[];
};

/** A clickable region on a row: `[start, end)` in content columns (gutter excluded). */
export type Hit = { key: string; start: number; end: number };

/**
 * Visible columns a gutter occupies: one space, the glyph, one space.
 *
 * DERIVED from the row's own gutter text, never configured, so it cannot
 * disagree with the real glyph width and shift every row.
 */
export function gutterWidth(gutter: string): number {
  return gutter === "" ? 0 : 3;
}

/**
 * A `glyph label [badge] details` row — the shared grammar of tool calls
 * (`✓ read src/a.ts`) and thinking previews (`• think The user wants…`).
 * Segments are colored independently and joined with single spaces; an absent
 * segment leaves no stray space behind.
 */
export type Labeled = {
  /** Status glyph: `›` queued, `•` running, `✓` done, `✗` failed. */
  glyph?: string;
  glyphColor?: ThemeColor;
  /** Action word: a tool name, or "think". Also picks the gutter color. */
  label: string;
  labelColor?: ThemeColor;
  /** Elapsed-timer badge, between label and details. */
  badge?: string;
  /** Path, command, or preview text. */
  details?: string;
  /** Wrap long details onto more lines instead of truncating (expanded tool rows). */
  wrap?: boolean;
};

/** One folded name and how many times it appeared in a run. */
export type Count = { name: string; count: number };

/**
 * What a folded run collapses to, grouped by outcome.
 *
 * `running` is a group of its own because a still-running row folds by default.
 * Without it, a folded running call was counted nowhere and simply vanished from
 * the transcript until it finished.
 *
 * An object rather than three positional arrays: they are the same type, so
 * transposing two of them would have been silent.
 */
export type RunSummary = {
  done: Count[];
  failed: Count[];
  running: Count[];
};

/**
 * One clickable segment of a turn's one-line activity summary, e.g.
 * `think 20s`, `read ×2`, `bash ×2`, `text ×1`.
 *
 * Timing is kept as raw milliseconds + the start timestamp of any still-running
 * thinking run; `Painter.segmentSummary(segments, now)` computes the displayed
 * elapsed time AT PAINT TIME, so a live streaming thought keeps counting even
 * though the fold views are cached.
 */
export type Segment = {
  /** Stable id inside the cycle: "think", "prose", or `tool:${name}`. */
  key: string;
  kind: "thinking" | "tool" | "prose";
  label: string;
  count: number;
  failed: boolean;
  pending: boolean;
  /** Completed thinking time (sum of finished runs), when any is known. */
  durationMs?: number;
  /** Start timestamp of a still-running thinking run, so paint time can add it. */
  activeSince?: number;
  expanded: boolean;
};

/** Compact elapsed time: 3s, 2m 7s, 1h 4m. */
export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Paints rows for one theme and one settings object.
 *
 * Created per render pass, so `/theme` and every setting toggle are picked up
 * without any shared mutable state.
 */
export class Painter {
  private theme: ThemeLike;
  private config: Config;

  constructor(theme: ThemeLike, config: Config) {
    this.theme = theme;
    this.config = config;
  }

  /**
   * Vertical bar at the left of a compact row. Model prose stays flush left, so a
   * run of tool rows reads as one indented block instead of same-weight lines
   * mixed into text. Indented one column so the bar sits inside the text area.
   */
  gutter(token: ThemeColor = this.config.tokens().label): string {
    if (!this.config.get("gutter")) return "";
    return ` ${this.theme.fg(token, this.config.glyphs().gutter)} `;
  }

  /**
   * Gutter for expanded OUTPUT lines: same glyph and column as the call row but
   * dimmed, so the call row still reads as the block header.
   */
  outputGutter(): string {
    if (!this.config.get("gutter")) return "";
    const { outputGutter } = this.config.tokens();
    return ` ${this.theme.fg(outputGutter, this.config.glyphs().gutter)} `;
  }

  labeled(spec: Labeled): Row {
    const tokens = this.config.tokens();
    const labelColor = spec.labelColor ?? tokens.label;
    const parts: string[] = [];
    if (spec.glyph) parts.push(this.theme.fg(spec.glyphColor ?? tokens.label, spec.glyph));
    parts.push(this.theme.fg(labelColor, spec.label));
    // The wrap indent is `glyph label` ONLY: the timer badge changes width every
    // 1s/10s/100s and must not shift (re-wrap) the continuation lines.
    const head = parts.join(" ");
    // `text` is always ONE line. Details with real newlines (an expanded
    // command) are flattened for it and kept for `wrap`, colored line by line so
    // no color escape spans a newline.
    const details = spec.details ?? "";
    const flat = details.includes("\n") ? details.replace(/\s+/g, " ").trim() : details;
    const paintDetails = (text: string) => this.theme.fg(tokens.details, text);
    const badge = spec.badge ? this.theme.fg(tokens.label, spec.badge) : "";
    const rest = [badge, flat && paintDetails(flat)].filter(Boolean);
    const wrapBody = [badge, details && details.split("\n").map(paintDetails).join("\n")].filter(Boolean);
    return {
      // The gutter follows the label's hue, so thinking rows stay purple and tool
      // rows stay green without either caller naming a gutter color.
      gutter: this.gutter(labelColor),
      text: [head, ...rest].join(" "),
      wrap: spec.wrap && spec.details ? { head, body: wrapBody.join(" ") } : undefined,
    };
  }

  /**
   * The single line a folded run collapses to, e.g.
   * `✓ read ×2, edit ×1 · ✗ bash ×1 · • bash ×1`.
   *
   * Always label-colored, even when it replaces a purple thinking row: the
   * summary belongs to the run, not to one of its members.
   */
  summary(summary: RunSummary): Row {
    const { label, details, error } = this.config.tokens();
    const glyphs = this.config.glyphs();
    const groups = [
      { counts: summary.done, glyph: glyphs.done, token: label },
      { counts: summary.failed, glyph: glyphs.failed, token: error },
      { counts: summary.running, glyph: glyphs.running, token: label },
    ]
      .filter((group) => group.counts.length > 0)
      .map((group) => `${this.theme.fg(group.token, group.glyph)} ${this.counts(group.counts, group.token)}`);

    return { gutter: this.gutter(label), text: groups.join(this.theme.fg(details, " · ")) };
  }

  /**
   * The one-line activity summary of a turn with individually clickable segments:
   *
   *     think 20s · read ×2 · bash ×2
   *
   * Each segment carries a hit range in content columns, so a click on `read ×2`
   * toggles only the read rows. Status glyphs appear only when they mean
   * something: `•` running, `✗` failed, `▾` expanded; a done, collapsed segment
   * is just `name ×N`.
   */
  segmentSummary(segments: Segment[], now = Date.now()): Row {
    const tokens = this.config.tokens();
    const glyphs = this.config.glyphs();
    const pieces: string[] = [];
    const hits: Hit[] = [];
    let column = 0;
    const push = (colored: string, plain: string) => {
      pieces.push(colored);
      column += visibleWidth(plain);
    };

    segments.forEach((segment, index) => {
      if (index > 0) push(this.theme.fg(tokens.details, " · "), " · ");
      const token: ThemeColor = segment.failed
        ? tokens.error
        : segment.kind === "thinking"
          ? tokens.thinking
          : segment.kind === "prose"
            ? tokens.details
            : tokens.label;
      const start = column;

      const meta: string[] = [];
      let duration: string | undefined;
      if (segment.kind === "thinking") {
        if (segment.durationMs !== undefined || segment.activeSince !== undefined) {
          const ms =
            (segment.durationMs ?? 0) +
            (segment.activeSince !== undefined ? Math.max(0, now - segment.activeSince) : 0);
          duration = ms < 1000 ? "<1s" : formatDuration(ms);
        }
      }
      if (segment.kind === "thinking") {
        if (segment.count > 1) meta.push(`${glyphs.count}${segment.count}`);
        if (duration) meta.push(duration);
      } else {
        meta.push(`${glyphs.count}${segment.count}`);
      }

      // Status glyphs win over the expanded marker so a failed/running segment
      // keeps that information while open (open rows below make expansion obvious).
      const statusGlyphs = `${segment.failed ? glyphs.failed : ""}${segment.pending ? glyphs.running : ""}`;
      const glyph = statusGlyphs || (segment.expanded ? OPEN_MARKER[this.config.get("glyphStyle")] : "");
      if (glyph) push(`${this.theme.fg(token, glyph)} `, `${glyph} `);
      push(this.theme.fg(token, segment.label), segment.label);
      if (meta.length > 0) {
        const text = meta.join(" ");
        push(` ${this.theme.fg(tokens.details, text)}`, ` ${text}`);
      }
      hits.push({ key: segment.key, start, end: column });
    });

    return { gutter: this.gutter(tokens.label), text: pieces.join(""), hits };
  }

  /**
   * The header of an opened run: a muted control line, not data, so it carries
   * no counts. Clicking it folds the run back. ASCII mode swaps `·` for `-`.
   * No gutter bar: blank padding of the gutter width keeps its text aligned with
   * the rows below it (no padding at all when the gutter is off).
   */
  header(): Row {
    const ascii = this.config.get("glyphStyle") === "ascii";
    const text = `${OPEN_MARKER[this.config.get("glyphStyle")]} Expanded ${ascii ? "-" : "·"} click to fold`;
    return { gutter: this.config.get("gutter") ? "   " : "", text: this.theme.fg("muted", text) };
  }

  /** Paint text in the configured thinking hue (used by expanded thinking Markdown). */
  thinkingHue(text: string): string {
    return this.theme.fg(this.config.tokens().thinking, text);
  }

  private counts(counts: Count[], color: ThemeColor): string {
    const tokens = this.config.tokens();
    const glyphs = this.config.glyphs();
    return counts
      .map(({ name, count }) => {
        const token = name === "think" && color === tokens.label ? tokens.thinking : color;
        return `${this.theme.fg(token, name)} ${this.theme.fg(tokens.details, `${glyphs.count}${count}`)}`;
      })
      .join(this.theme.fg(tokens.details, ", "));
  }
}
