/**
 * Folding adjacent low-noise rows into one summary (the `groupToolRuns` setting).
 *
 * WHY THIS STATE EXISTS AT ALL
 * ---------------------------
 * Each tool row is an independent transcript entry that knows nothing about its
 * neighbours, but folding is a question about NEIGHBOURS. Their renderers are
 * constructed in transcript order, so recording that order here lets every row
 * decide AT RENDER TIME whether it is hidden, unchanged, or the visible tail of a
 * folded run. That is what makes a settings toggle re-fold existing history with
 * no core rebuild and no core patch.
 */

import type { Config } from "./config.ts";
import { formatDuration, type Count, type Painter, type Row, type RunSummary, type Segment } from "./row.ts";
export { formatDuration };

export type Outcome = "success" | "failure" | "pending";

/** "other" = visible in the transcript but not ours to fold (user message, excluded tool card). */
type EntryKind = "tool" | "thinking" | "prose" | "other";

type Entry = {
  id: string;
  name: string;
  outcome: Outcome;
  kind: EntryKind;
  cycle: number;
  /** The user expanded this row (Ctrl+O), so it must stay visible. */
  expanded: boolean;
  /** False for rows that are never folded, e.g. assistant prose. */
  foldable: boolean;
  /** A tool call that just finished and keeps its running view for a few seconds (`toolLingerSeconds`). */
  lingering: boolean;
  /** Thinking only: first observation as pending, and the completion observation (live streaming). */
  startedAt?: number;
  endedAt?: number;
};

type Cycle = { startedAt: number; settledAt?: number };

/** "show" keeps the row as-is, "hide" draws nothing, a summary folds a whole run. */
export type RowView = "show" | "hide" | RunSummary;
type ActivityState = "show" | "hide" | "summary";
/** A run the user opened. Every member id maps to the same object. */
type OpenRun = { members: Entry[]; activity: boolean };
type ViewCache = {
  key: string;
  activity: Map<string, ActivityState>;
  grouped: Map<string, RowView>;
  actions: Map<number, RunSummary>;
  /** Segmented summaries (`activitySummary: "segments"`): one per cycle. */
  segments: Map<number, Segment[]>;
  /** Entry id of the entry drawing a segmented summary → its cycle. */
  summaryCycle: Map<string, number>;
};

export class RunGrouping {
  private config: Config;
  private entries: Entry[] = [];
  private byId = new Map<string, Entry>();
  private ownerIds = new WeakMap<object, number>();
  private ownerEntries = new WeakMap<object, Set<string>>();
  /** Message identity per owner. Rebuilt components of one message share it, so they share entries. */
  private messageKeys = new WeakMap<object, string>();
  private nextOwnerId = 1;
  private cycle = 0;
  private cycles = new Map<number, Cycle>();
  private agentActive = false;
  /** Rows the user opened out of a summary by clicking it. They stay out of folds until `close()`. */
  private opened = new Map<string, OpenRun>();
  /** Expanded segments of a segmented summary, keyed `${cycle}:${segmentKey}`. */
  private expandedSegments = new Set<string>();
  private version = 0;
  private cache?: ViewCache;
  private now: () => number;
  /** Repaint the TUI after a mouse-driven toggle; set by the bridge install. */
  private requestRender?: () => void;

  constructor(config: Config, now: () => number = Date.now) {
    this.config = config;
    this.now = now;
  }

  /** Toggle one summary segment (`think`, `read`, …) of a cycle; returns the new state. */
  toggleSegment(cycle: number, key: string): boolean {
    const id = `${cycle}:${key}`;
    const expanded = !this.expandedSegments.has(id);
    if (expanded) this.expandedSegments.add(id);
    else this.expandedSegments.delete(id);
    this.invalidateViews();
    return expanded;
  }

  /** Repaint hook for click-driven state changes (the TUI does not repaint on its own). */
  setRequestRender(requestRender: (() => void) | undefined): void {
    this.requestRender = requestRender;
  }

  isSegmentExpanded(cycle: number, key: string): boolean {
    return this.expandedSegments.has(`${cycle}:${key}`);
  }

  /** True when the entry's own segment is expanded, so a host still shows its own row. */
  private ownSegmentExpanded(entry: Entry): boolean {
    if (this.config.get("activitySummary") !== "segments") return false;
    if (entry.kind === "other") return false;
    return this.expandedSegments.has(`${entry.cycle}:${segmentKey(entry)}`);
  }

  /**
   * Should the entry render its OWN row in addition to the segmented summary it
   * hosts? True when the user expanded the row directly (Ctrl+O or an opened
   * run), when its segment is expanded, or when `keepActiveToolsExpanded` keeps
   * a running/lingering tool visible.
   */
  private hostContentVisible(entry: Entry): boolean {
    return entry.expanded || this.opened.has(entry.id) || this.ownSegmentExpanded(entry) || this.keptActive(entry);
  }

  get enabled(): boolean {
    return this.config.get("groupToolRuns");
  }

  /** Start/finish one user-prompt agent cycle without discarding old transcript state. */
  agentStarted(now = Date.now()): void {
    // Replay leaves `cycle` pointing at the next empty slot. A subsequent live
    // interaction can use it directly; consecutive live interactions advance.
    if (this.entries.some((entry) => entry.cycle === this.cycle)) this.cycle++;
    this.cycles.set(this.cycle, { startedAt: now });
    this.agentActive = true;
    this.invalidateViews();
  }

  agentSettled(now = Date.now()): void {
    const cycle = this.cycles.get(this.cycle);
    if (cycle) cycle.settledAt = now;
    this.agentActive = false;
  }

  /** Record the current row state. Re-renders update one stable entry in place. */
  observe(
    id: string,
    name: string,
    outcome: Outcome,
    expanded: boolean,
    foldable = true,
    kind: EntryKind = "tool",
    lingering = false,
  ): void {
    const existing = this.byId.get(id);
    if (!existing) {
      const entry: Entry = { id, name, outcome, kind, cycle: this.cycle, expanded, foldable, lingering };
      this.byId.set(id, entry);
      this.entries.push(entry);
      this.invalidateViews();
      return;
    }
    if (
      existing.name === name &&
      existing.outcome === outcome &&
      existing.expanded === expanded &&
      existing.foldable === foldable &&
      existing.kind === kind &&
      existing.lingering === lingering
    ) return;
    existing.name = name;
    existing.outcome = outcome;
    existing.expanded = expanded;
    existing.foldable = foldable;
    existing.kind = kind;
    existing.lingering = lingering;
    this.invalidateViews();
  }

  /**
   * Record something visible that we never fold or draw (a user message, an
   * excluded tool card). It only exists to cut runs, so no summary jumps over it.
   */
  observeBarrier(id: string): void {
    this.observe(id, "other", "success", false, false, "other");
  }

  /** Observe a thinking block by its message identity and local run index. */
  observeThinking(owner: object, runIndex: number, done: boolean, expanded: boolean, timestamp?: number): void {
    this.identify(owner, timestamp);
    const id = this.thinkingId(owner, runIndex);
    this.rememberOwnerEntry(owner, id);
    this.observe(id, "think", done ? "success" : "pending", expanded, true, "thinking");
    // Duration is measured from live streaming only: replayed history arrives
    // already done, so it has no startedAt and contributes no time.
    const entry = this.byId.get(id)!;
    if (!done) {
      entry.startedAt ??= this.now();
      return;
    }
    if (entry.startedAt !== undefined && entry.endedAt === undefined) {
      entry.endedAt = this.now();
      this.invalidateViews();
    }
  }

  /** Record prose and return its stable id. `stopReason=stop` marks a final answer. */
  observeProse(
    owner: object,
    contentIndex: number,
    signal: {
      stopReason?: string;
      streaming?: boolean;
      timestamp?: number;
    } = {},
  ): string {
    this.identify(owner, signal.timestamp);
    const id = `prose:${this.messageKey(owner)}:${contentIndex}`;
    const isNew = !this.byId.has(id);
    const timestamp = signal.timestamp ?? Date.now();
    if (!this.cycles.has(this.cycle)) {
      this.cycles.set(this.cycle, { startedAt: timestamp });
    }
    this.rememberOwnerEntry(owner, id);
    this.observe(id, "prose", "pending", false, false, "prose");

    const isFinal = signal.stopReason === "stop";
    // session replay has no agent_start/agent_settled events. A newly observed,
    // finalized answer is therefore the only reliable boundary between old user
    // interactions. Advance AFTER assigning the answer so it remains the latest
    // prose of its own cycle; stable ids prevent re-renders from advancing twice.
    if (!this.agentActive && isNew && isFinal && !signal.streaming) {
      this.cycles.get(this.byId.get(id)!.cycle)!.settledAt = timestamp;
      this.cycle++;
    }
    return id;
  }

  /**
   * `undefined` keeps native prose, `null` hides it, and a Row replaces all
   * earlier prose. This is resolved on every render, so a newly streamed block
   * immediately moves the summary forward without rebuilding old components.
   */
  proseView(id: string, painter: Painter, now = Date.now()): Row | null | undefined {
    const entry = this.byId.get(id);
    const state = this.activityState(entry);
    if (state === "show") return undefined;
    if (state === "hide") return null;
    const row = this.activitySummary(entry!, painter, now);
    // A prose/thinking host that must stay visible draws its own content below
    // the summary line (expanded segment, Ctrl+O, or kept-active tool).
    return entry && this.hostContentVisible(entry) ? { ...row, withInner: true } : row;
  }

  /** True when this row owns the single folded-activity replacement. */
  isActivitySummary(id: string): boolean {
    return this.activityState(this.byId.get(id)) === "summary";
  }

  /** Let the host component remove spacer-only output or normalize its summary gap. */
  activityMessageView(owner: object): "normal" | "hidden" | "summary" {
    const ids = this.ownerEntries.get(owner);
    if (!ids) return "normal";
    const states = [...ids].map((id) => this.activityState(this.byId.get(id)));
    if (states.includes("summary")) return "summary";
    return states.length > 0 && states.every((state) => state === "hide") ? "hidden" : "normal";
  }

  thinkingId(owner: object, runIndex: number): string {
    return `think:${this.messageKey(owner)}:${runIndex}`;
  }

  /** Hide a message's leading spacer only when every one of its rows is hidden. */
  showsMessageSpacer(owner: object): boolean {
    const entries = this.ownerEntries.get(owner);
    return !entries || [...entries].some((id) => {
      const entry = this.byId.get(id);
      const activity = this.activityState(entry);
      // A summary row draws its own compact line; unlike native prose it does
      // not need the AssistantMessageComponent's leading blank spacer.
      if (activity !== "show") return false;
      return entry?.kind === "prose" || this.view(id) !== "hide";
    });
  }

  /**
   * The single translation from grouping state to something drawable: the row's
   * own appearance, nothing at all, or the folded run summary.
   *
   * Every feature routes through here, so fold semantics live in exactly one
   * place. `base` is a thunk so an unfolded row is only painted when needed.
   */
  rowFor(id: string, painter: Painter, base: () => Row): Row | null {
    const entry = this.byId.get(id);
    const activity = this.activityState(entry);
    if (activity === "hide") return null;
    if (activity === "summary") {
      const row = this.activitySummary(entry!, painter);
      // The host always draws the summary; when its own row must stay visible
      // (expanded segment, Ctrl+O, kept-active) it is drawn directly below it.
      return entry && this.hostContentVisible(entry) ? { ...row, follow: [base()] } : row;
    }

    const view = this.view(id);
    if (view === "show") return entry ? this.withHeader(entry, base(), painter) : base();
    if (view === "hide") return null;
    return painter.summary(view);
  }

  /**
   * Open the summary this row draws back into separate rows, after a click.
   *
   * Needed because the summary is drawn by ONE member (the tail) and the others
   * draw zero lines: Pi's own click handler would expand only the tail.
   * Returns false when the row draws no summary, so Pi's click still applies.
   */
  open(id: string): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    const { activity, grouped } = this.views();
    const members = [entry];
    const isActivity = activity.get(id) === "summary";
    if (isActivity) {
      members.unshift(...this.entries.filter((e) => e.cycle === entry.cycle && activity.get(e.id) === "hide"));
    } else if (typeof grouped.get(id) === "object") {
      // A run's hidden members are the contiguous "hide" rows before its tail.
      for (let i = this.entries.indexOf(entry) - 1; i >= 0 && grouped.get(this.entries[i].id) === "hide"; i--) {
        members.unshift(this.entries[i]);
      }
    } else {
      return false;
    }
    const run: OpenRun = { members, activity: isActivity };
    for (const member of members) this.opened.set(member.id, run);
    this.invalidateViews();
    return true;
  }

  /**
   * Fold an opened run back, after a click on its header. `CompactLine` reports
   * `onHeader` only for a row that drew the header, so `id` is that row.
   */
  close(id: string): boolean {
    const run = this.opened.get(id);
    if (!run) return false;
    for (const member of run.members) this.opened.delete(member.id);
    this.invalidateViews();
    return true;
  }

  /**
   * The click handler of a row drawn by `CompactLine` / `FoldableProse`.
   * - header of an opened run: folds it back;
   * - a hit on a segmented summary: toggles that segment only;
   * - any other click on a segmented summary: swallowed (no whole-run open);
   * - otherwise: opens the folded run this row draws (old summary modes).
   */
  click(id: string, hit?: string, onHeader = false): boolean {
    const cycle = this.views().summaryCycle.get(id);
    const handled = onHeader
      ? this.close(id)
      : cycle !== undefined
        ? (hit !== undefined && this.toggleSegment(cycle, hit), true)
        : this.open(id);
    if (handled) this.requestRender?.();
    return handled;
  }

  /** The header of an opened run, on its first member only, while the fold that made it is on. */
  headerFor(id: string, painter: Painter): Row | undefined {
    const entry = this.byId.get(id);
    const run = this.opened.get(id);
    if (!entry || !run || run.members[0].id !== id || !(run.activity ? this.config.get("foldIntermediateActivity") : this.enabled)) {
      return undefined;
    }
    return painter.header();
  }

  private withHeader(entry: Entry, row: Row, painter: Painter): Row {
    const header = this.headerFor(entry.id, painter);
    return header ? { ...row, header } : row;
  }

  view(id: string): RowView {
    return this.views().grouped.get(id) ?? "show";
  }

  /** Collapse every collapsible row before the latest prose into ONE activity summary. */
  private activityState(entry: Entry | undefined): ActivityState {
    return entry ? (this.views().activity.get(entry.id) ?? "show") : "show";
  }

  /** The `activitySummary` mode decides what a folded activity run shows. */
  private activitySummary(entry: Entry, painter: Painter, now = Date.now()): Row {
    const views = this.views();
    if (this.config.get("activitySummary") === "segments") {
      const segments = views.segments.get(entry.cycle);
      if (segments && segments.length > 0) return painter.segmentSummary(segments, this.now());
      return painter.summary({ done: [], failed: [], running: [] });
    }
    const actions = views.actions.get(entry.cycle);
    if (this.config.get("activitySummary") === "tools" && actions) return painter.summary(actions);
    const cycle = this.cycles.get(entry.cycle);
    const elapsed = Math.max(0, (cycle?.settledAt ?? now) - (cycle?.startedAt ?? now));
    return painter.labeled({ label: "Worked", details: `for ${formatDuration(elapsed)}` });
  }

  private views(): ViewCache {
    const key = [
      this.version,
      this.config.get("groupToolRuns"),
      this.config.get("thinkingAsToolCall"),
      this.config.get("foldIntermediateActivity"),
      this.config.get("keepActiveToolsExpanded"),
      this.config.get("foldEarlierTurnsOnly"),
      this.config.get("activitySummary"),
    ].join(":");
    if (this.cache?.key === key) return this.cache;

    const activity = new Map<string, ActivityState>();
    const grouped = new Map<string, RowView>();
    const actions = new Map<number, RunSummary>();
    const segments = new Map<number, Segment[]>();
    const summaryCycle = new Map<string, number>();
    /** Entries owned by a segmented activity summary: run grouping must leave them alone. */
    const managed = new Set<string>();
    const segmentsMode = this.config.get("activitySummary") === "segments";

    if (this.config.get("foldIntermediateActivity")) {
      const byCycle = new Map<number, Entry[]>();
      for (const entry of this.entries) {
        const entries = byCycle.get(entry.cycle) ?? [];
        entries.push(entry);
        byCycle.set(entry.cycle, entries);
      }
      // With `foldEarlierTurnsOnly`, the latest turn (the newest cycle that has
      // entries) stays open until the next prompt's first row starts a new one.
      const latest = this.config.get("foldEarlierTurnsOnly") ? Math.max(...byCycle.keys()) : undefined;
      for (const [cycleId, entries] of byCycle) {
        if (cycleId === latest) continue;
        if (segmentsMode) this.foldSegments(cycleId, entries, activity, segments, summaryCycle, managed);
        else this.foldEarlierProse(cycleId, entries, activity, actions);
      }
    }

    if (this.enabled) {
      const runFoldable = (entry: Entry | undefined) => this.foldable(entry) && !managed.has(entry!.id);
      for (let first = 0; first < this.entries.length;) {
        if (!runFoldable(this.entries[first])) {
          first++;
          continue;
        }
        let last = first + 1;
        // A new agent cycle (user prompt) also cuts the run.
        while (
          last < this.entries.length &&
          runFoldable(this.entries[last]) &&
          this.entries[last].cycle === this.entries[first].cycle
        ) last++;
        if (last - first > 1) {
          for (let index = first; index < last - 1; index++) grouped.set(this.entries[index].id, "hide");
          grouped.set(this.entries[last - 1].id, summarize(this.entries.slice(first, last)));
        }
        first = last;
      }
    }

    return (this.cache = { key, activity, grouped, actions, segments, summaryCycle });
  }

  /**
   * Old summary modes (`elapsed` / `tools`): hide everything before a cycle's
   * latest prose behind ONE tail-hosted summary.
   */
  private foldEarlierProse(
    cycleId: number,
    entries: Entry[],
    activity: Map<string, ActivityState>,
    actions: Map<number, RunSummary>,
  ): void {
    const prose = entries.filter((entry) => entry.kind === "prose");
    if (prose.length < 2) return;

    const beforeLatest = entries.slice(0, entries.indexOf(prose.at(-1)!));
    // A cycle of consecutive prose only (no tool, no thinking) has nothing to fold.
    if (!beforeLatest.some(isAction)) return;
    const collapsible = beforeLatest.filter((entry) => this.activityFoldable(entry));
    for (let index = 0; index < collapsible.length - 1; index++) {
      activity.set(collapsible[index].id, "hide");
    }
    const tail = collapsible.at(-1);
    if (tail) activity.set(tail.id, "summary");
    const actionEntries = beforeLatest.filter(isAction);
    if (actionEntries.length > 0) actions.set(cycleId, summarize(actionEntries));
  }

  /**
   * Segmented summary mode: one clickable line at the TOP of a cycle's activity,
   * e.g. `think 20s · read ×2 · bash ×2`. Every foldable entry before the latest
   * prose (or the whole cycle, while no prose exists yet) is hidden unless its
   * segment is expanded; expanded entries then render in their original
   * transcript order BELOW the summary and above the final reply.
   */
  private foldSegments(
    cycleId: number,
    entries: Entry[],
    activity: Map<string, ActivityState>,
    segments: Map<number, Segment[]>,
    summaryCycle: Map<string, number>,
    managed: Set<string>,
  ): void {
    const latestProse = entries.findLastIndex((entry) => entry.kind === "prose");
    const before = latestProse === -1 ? entries : entries.slice(0, latestProse);
    // A summary must never jump over something visible: cut at the last barrier.
    const lastBarrier = before.findLastIndex((entry) => entry.kind === "other");
    const region = before.slice(lastBarrier + 1);
    // A cycle with no tool/thinking work (prose only) never folds, matching the
    // old summary modes; intermediate prose joins the summary as a `text` segment.
    if (!region.some(isAction)) return;

    segments.set(cycleId, buildSegments(region, cycleId, this.expandedSegments));
    // The host is ALWAYS the first entry of the region, so the summary keeps its
    // place above expanded rows even while a row is open or lingering.
    const host = region[0];
    for (const entry of region) {
      if (entry.kind === "other") continue;
      managed.add(entry.id);
      if (entry.id === host.id) continue;
      // A member stays visible when the user expanded it directly (Ctrl+O),
      // when its segment is expanded, or when keepActiveToolsExpanded keeps a
      // running/lingering tool open; everything else folds into the summary.
      const shown = this.hostContentVisible(entry);
      activity.set(entry.id, shown ? "show" : "hide");
    }
    activity.set(host.id, "summary");
    summaryCycle.set(host.id, cycleId);
  }

  private invalidateViews(): void {
    this.version++;
    this.cache = undefined;
  }

  private activityFoldable(entry: Entry): boolean {
    if (entry.kind === "other") return false;
    if (entry.expanded || this.opened.has(entry.id)) return false;
    if (this.keptActive(entry)) return false;
    return true;
  }

  private foldable(entry: Entry | undefined): boolean {
    if (!entry?.foldable || entry.expanded || this.opened.has(entry.id)) return false;
    if (entry.kind === "thinking" && !this.config.get("thinkingAsToolCall")) return false;
    if (this.keptActive(entry)) return false;
    return true;
  }

  /** A running (or just-finished, lingering) TOOL call that `keepActiveToolsExpanded` keeps out of folds. */
  private keptActive(entry: Entry): boolean {
    if (entry.kind !== "tool") return false;
    return (entry.outcome === "pending" || entry.lingering) && this.config.get("keepActiveToolsExpanded") !== false;
  }

  private rememberOwnerEntry(owner: object, entryId: string): void {
    let entries = this.ownerEntries.get(owner);
    if (!entries) {
      entries = new Set();
      this.ownerEntries.set(owner, entries);
    }
    entries.add(entryId);
  }

  /**
   * Ids follow the MESSAGE, not the component: Pi builds new components for the
   * same messages on every rebuild (Ctrl+T, tree navigation), and ids tied to
   * the dropped components would leave ghost entries counted in summaries.
   * `timestamp` is set once when a message starts streaming and never changes.
   */
  private identify(owner: object, timestamp?: number): void {
    if (timestamp !== undefined) this.messageKeys.set(owner, `t${timestamp}`);
  }

  private messageKey(owner: object): string {
    return this.messageKeys.get(owner) ?? `o${this.ownerId(owner)}`;
  }

  private ownerId(owner: object): number {
    let id = this.ownerIds.get(owner);
    if (id === undefined) {
      id = this.nextOwnerId++;
      this.ownerIds.set(owner, id);
    }
    return id;
  }
}

/** A tool or thinking row: what a "Worked for" fold and its tool counts are made of. */
const isAction = (entry: Entry) => entry.kind === "tool" || entry.kind === "thinking";

/** Segment a member belongs to: thinking runs, intermediate prose, or tools by name. */
const segmentKey = (entry: Entry): string =>
  entry.kind === "thinking" ? "think" : entry.kind === "prose" ? "prose" : `tool:${entry.name}`;

/** Build a cycle's segmentation, in first-seen order (raw timing; formatted at paint time). */
function buildSegments(entries: Entry[], cycleId: number, expanded: Set<string>): Segment[] {
  type Acc = {
    kind: "thinking" | "tool" | "prose";
    label: string;
    count: number;
    failed: boolean;
    pending: boolean;
    durationMs?: number;
    activeSince?: number;
  };
  const order: string[] = [];
  const map = new Map<string, Acc>();
  for (const entry of entries) {
    const key = segmentKey(entry);
    let acc = map.get(key);
    if (!acc) {
      acc = {
        kind: entry.kind === "tool" ? "tool" : entry.kind === "thinking" ? "thinking" : "prose",
        label: entry.kind === "thinking" ? "think" : entry.kind === "prose" ? "text" : entry.name,
        count: 0,
        failed: false,
        pending: false,
      };
      map.set(key, acc);
      order.push(key);
    }
    acc.count++;
    if (entry.outcome === "failure") acc.failed = true;
    // Prose entries stay `pending` by construction (they never settle like a
    // tool), so only a tool/thinking row can mark a segment as running.
    if (entry.kind !== "prose" && entry.outcome === "pending") acc.pending = true;
    if (entry.kind === "thinking" && entry.startedAt !== undefined) {
      if (entry.endedAt !== undefined) {
        acc.durationMs = (acc.durationMs ?? 0) + Math.max(0, entry.endedAt - entry.startedAt);
      } else {
        acc.activeSince ??= entry.startedAt;
      }
    }
  }
  return order.map((key) => {
    const acc = map.get(key)!;
    return {
      key,
      kind: acc.kind,
      label: acc.label,
      count: acc.count,
      failed: acc.failed,
      pending: acc.pending,
      durationMs: acc.durationMs,
      activeSince: acc.activeSince,
      expanded: expanded.has(`${cycleId}:${key}`),
    };
  });
}

/** Group a run's entries by outcome, each in first-seen order. */
export function summarize(run: Entry[]): RunSummary {
  const named = (outcome: Outcome) =>
    countNames(run.filter((entry) => entry.outcome === outcome).map((entry) => entry.name));
  return { done: named("success"), failed: named("failure"), running: named("pending") };
}

/** Count names in first-seen order: read, edit, read → read ×2, edit ×1. */
export function countNames(names: string[]): Count[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count }));
}
