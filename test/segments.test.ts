import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { CompactLine, FoldableProse, RENDERS_NOTHING } from "../src/components.ts";
import { Painter, type Segment } from "../src/row.ts";
import { RunGrouping, type Outcome } from "../src/run-grouping.ts";
import { fakeClock, fakeTheme, fakeTimers, plain, plainTheme, testConfig, testPainter } from "./test-support.ts";

function observe(grouping: RunGrouping, id: string, name: string, outcome: Outcome = "success", expanded = false): void {
  grouping.observe(id, name, outcome, expanded);
}

function segments(settings: Parameters<typeof testConfig>[0] = {}, clock?: () => number) {
  const config = testConfig({ foldIntermediateActivity: true, activitySummary: "segments", ...settings });
  const grouping = clock ? new RunGrouping(config, clock) : new RunGrouping(config);
  return { config, grouping };
}

const painter = testPainter({}, plainTheme());

function summaryText(grouping: RunGrouping, host: string): string {
  return plain(grouping.rowFor(host, painter, () => ({ gutter: "", text: "host-row" }))!.text);
}

function segment(over: Partial<Segment> & Pick<Segment, "key" | "kind" | "label" | "count">): Segment {
  return { failed: false, pending: false, expanded: false, ...over };
}

describe("segment summary rows", () => {
  it("paints think duration and tool counts on one line", () => {
    const p = testPainter({}, plainTheme());
    const row = p.segmentSummary([
      segment({ key: "think", kind: "thinking", label: "think", count: 1, durationMs: 20_000 }),
      segment({ key: "tool:read", kind: "tool", label: "read", count: 2 }),
      segment({ key: "tool:bash", kind: "tool", label: "bash", count: 2 }),
    ]);
    assert.equal(row.gutter, " ▌ ");
    assert.equal(plain(row.text), "think 20s · read ×2 · bash ×2");
  });

  it("adds a running thinking run's time at paint time, down to <1s", () => {
    const p = testPainter({}, plainTheme());
    const active = [segment({ key: "think", kind: "thinking", label: "think", count: 1, durationMs: 5_000, activeSince: 10_000, pending: true })];
    assert.equal(plain(p.segmentSummary(active, 11_000).text), "• think 6s");
    const fresh = [segment({ key: "think", kind: "thinking", label: "think", count: 1, activeSince: 10_000, pending: true })];
    assert.equal(plain(p.segmentSummary(fresh, 10_400).text), "• think <1s");
  });

  it("marks running, failed and expanded segments, keeping status before expansion", () => {
    const p = testPainter({}, plainTheme());
    const row = p.segmentSummary([
      segment({ key: "think", kind: "thinking", label: "think", count: 1, pending: true }),
      segment({ key: "tool:read", kind: "tool", label: "read", count: 1, failed: true }),
      segment({ key: "tool:bash", kind: "tool", label: "bash", count: 2, expanded: true }),
    ]);
    assert.equal(row.gutter, " ▌ ");
    assert.equal(plain(row.text), "• think · ✗ read ×1 · ▾ bash ×2");
  });

  it("shows both running and failed glyphs when a segment has both", () => {
    const p = testPainter({}, plainTheme());
    const row = p.segmentSummary([
      segment({ key: "tool:bash", kind: "tool", label: "bash", count: 2, failed: true, pending: true }),
    ]);
    assert.equal(plain(row.text), "✗• bash ×2");
  });

  it("paints intermediate prose as a `text ×N` segment", () => {
    const p = testPainter({}, fakeTheme());
    const row = p.segmentSummary([segment({ key: "prose", kind: "prose", label: "text", count: 1 })]);
    assert.equal(row.text, "<toolTitle>text</toolTitle> <toolTitle>×1</toolTitle>");
  });

  it("colors failed segments with the error token and thinking with the thinking token", () => {
    const p = testPainter({}, fakeTheme());
    const row = p.segmentSummary([
      segment({ key: "think", kind: "thinking", label: "think", count: 1, durationMs: 3_000 }),
      segment({ key: "tool:bash", kind: "tool", label: "bash", count: 1, failed: true }),
      segment({ key: "tool:read", kind: "tool", label: "read", count: 1 }),
    ]);
    assert.equal(row.gutter, " <success>▌</success> ");
    assert.equal(
      row.text,
      "<thinkingText>think</thinkingText> <toolTitle>3s</toolTitle><toolTitle> · </toolTitle><error>✗</error> <error>bash</error> <toolTitle>×1</toolTitle><toolTitle> · </toolTitle><success>read</success> <toolTitle>×1</toolTitle>",
    );
  });

  it("reports a clickable range in content columns for every segment, excluding separators", () => {
    const p = testPainter({}, plainTheme());
    const row = p.segmentSummary([
      segment({ key: "think", kind: "thinking", label: "think", count: 1, durationMs: 20_000 }),
      segment({ key: "tool:read", kind: "tool", label: "read", count: 2 }),
      segment({ key: "tool:bash", kind: "tool", label: "bash", count: 2 }),
    ]);
    const content = row.text;
    assert.deepEqual(
      row.hits?.map((hit) => [hit.key, content.slice(hit.start, hit.end)]),
      [
        ["think", "think 20s"],
        ["tool:read", "read ×2"],
        ["tool:bash", "bash ×2"],
      ],
    );
    // The separator sits between ranges, so a click on it hits nothing.
    const gap = row.hits![0].end + 1;
    assert.equal(row.hits!.some((hit) => gap >= hit.start && gap < hit.end), false);
  });

  it("shows the segment summary without a gutter when the gutter is off", () => {
    const p = testPainter({ gutter: false }, plainTheme());
    const row = p.segmentSummary([segment({ key: "tool:read", kind: "tool", label: "read", count: 1 })]);
    assert.equal(row.gutter, "");
    assert.equal(row.hits?.[0].start, 0);
  });
});

describe("segmented turn folding", () => {
  it("hosts ONE summary at the first region entry and hides everything before the final reply", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    const owner = {};
    grouping.observeThinking(owner, 0, true, false);
    const think = grouping.thinkingId(owner, 0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    const middle = grouping.observeProse({}, 0);
    observe(grouping, "bash-1", "bash");
    const final = grouping.observeProse({}, 0);

    assert.equal(grouping.isActivitySummary(think), true, "the first entry hosts the summary");
    for (const id of ["read-1", "read-2", "bash-1"]) {
      assert.equal(grouping.rowFor(id, painter, () => ({ gutter: "", text: id })), null, id);
    }
    assert.equal(grouping.proseView(middle, painter), null);
    assert.equal(summaryText(grouping, think), "think · read ×2 · text ×1 · bash ×1");
    assert.equal(grouping.proseView(final, painter), undefined, "the final reply stays visible");
  });

  it("makes intermediate prose reachable through its own text segment", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    const middle = grouping.observeProse({}, 0);
    const final = grouping.observeProse({}, 0);
    assert.equal(grouping.proseView(middle, painter), null);

    assert.equal(grouping.click("read-1", "prose"), true);
    assert.equal(grouping.isSegmentExpanded(0, "prose"), true);
    assert.equal(grouping.proseView(middle, painter), undefined, "the hidden note is visible again");
    assert.equal(grouping.proseView(final, painter), undefined);

    grouping.toggleSegment(0, "prose");
    assert.equal(grouping.proseView(middle, painter), null);
  });

  it("folds a live turn before its reply arrives", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read", "pending");
    observe(grouping, "read-2", "read", "pending");
    assert.equal(grouping.isActivitySummary("read-1"), true);
    assert.equal(summaryText(grouping, "read-1"), "• read ×2");
  });

  it("expands only the clicked segment, in transcript order below the summary", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "bash-1", "bash", "failure");
    observe(grouping, "read-2", "read");
    grouping.observeProse({}, 0);

    const host = "read-1";
    assert.equal(grouping.isActivitySummary(host), true);
    assert.equal(grouping.click(host, "tool:read"), true, "a hit on read toggles the read segment only");
    assert.equal(grouping.isSegmentExpanded(0, "tool:read"), true);

    // Host draws the summary plus its own row below it; the other read row shows in place.
    const row = grouping.rowFor(host, painter, () => ({ gutter: "", text: "✓ read src/a.ts" }))!;
    assert.equal(plain(row.text), "▾ read ×2 · ✗ bash ×1");
    assert.deepEqual(row.follow?.map((follow) => plain(follow.text)), ["✓ read src/a.ts"]);
    assert.equal(grouping.view("read-2"), "show");
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "✓ read src/b.ts" }))?.text, "✓ read src/b.ts");
    assert.equal(grouping.rowFor("bash-1", painter, () => ({ gutter: "", text: "bash" })), null, "bash stays folded");

    // Clicking the same segment again folds it back.
    assert.equal(grouping.click(host, "tool:read"), true);
    assert.equal(grouping.isSegmentExpanded(0, "tool:read"), false);
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "read-2" })), null);
    assert.equal(grouping.rowFor(host, painter, () => ({ gutter: "", text: "read-1" }))?.follow, undefined);
  });

  it("a thinking host draws its own row below the summary when `think` expands", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    const owner = {};
    grouping.observeThinking(owner, 0, true, false);
    const think = grouping.thinkingId(owner, 0);
    observe(grouping, "read-1", "read");
    grouping.observeProse({}, 0);

    const folded = grouping.proseView(think, painter)!;
    assert.equal(plain(folded.text), "think · read ×1");
    assert.equal(folded.withInner, undefined);

    grouping.toggleSegment(0, "think");
    const expanded = grouping.proseView(think, painter)!;
    assert.equal(plain(expanded.text), "▾ think · read ×1");
    assert.equal(expanded.withInner, true, "native/compact host renders its inner row below the summary");
    // The compact-preview host path goes through rowFor, which uses `follow`.
    assert.deepEqual(
      grouping.rowFor(think, painter, () => ({ gutter: "", text: "✓ think preview" }))!.follow?.map((r) => plain(r.text)),
      ["✓ think preview"],
    );
    assert.equal(grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "read-1" })), null);
  });

  it("keeps the first entry as host even when it was expanded directly", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read", "success", true);
    observe(grouping, "read-2", "read");
    grouping.observeProse({}, 0);

    assert.equal(grouping.isActivitySummary("read-1"), true, "host does not move to another row");
    const row = grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "✓ read src/a.ts" }))!;
    assert.equal(plain(row.text), "read ×2");
    assert.deepEqual(row.follow?.map((f) => plain(f.text)), ["✓ read src/a.ts"], "expanded host row stays visible below the summary");
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "read-2" })), null);
  });

  it("shows directly expanded later members below the summary", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read", "success", true);
    grouping.observeProse({}, 0);
    assert.equal(grouping.isActivitySummary("read-1"), true);
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "✓ read src/b.ts" }))?.text, "✓ read src/b.ts");
  });

  it("respects keepActiveToolsExpanded: running tools stay visible below the summary", () => {
    const off = segments();
    off.grouping.agentStarted(0);
    observe(off.grouping, "read-1", "read", "pending");
    observe(off.grouping, "read-2", "read", "pending");
    off.grouping.observeProse({}, 0);
    assert.equal(off.grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "read-1" }))?.follow, undefined);
    assert.equal(off.grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "read-2" })), null);

    const on = segments({ keepActiveToolsExpanded: true });
    on.grouping.agentStarted(0);
    observe(on.grouping, "read-1", "read", "pending");
    observe(on.grouping, "read-2", "read", "pending");
    on.grouping.observeProse({}, 0);
    assert.equal(on.grouping.isActivitySummary("read-1"), true);
    const host = on.grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "• read src/a.ts" }))!;
    assert.equal(plain(host.text), "• read ×2");
    assert.deepEqual(host.follow?.map((f) => plain(f.text)), ["• read src/a.ts"], "the host's running row stays visible");
    assert.equal(on.grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "• read src/b.ts" }))?.text, "• read src/b.ts");
  });

  it("drops expanded segments when switching back to an old summary mode", () => {
    const { config, grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    const note = grouping.observeProse({}, 0);
    const final = grouping.observeProse({}, 0);
    grouping.toggleSegment(0, "tool:read");
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "read-2" }))?.text, "read-2");

    config.set("activitySummary", "elapsed");
    // The old mode's tail-hosted `Worked for` summary must not inherit expanded
    // segment state from the previous mode.
    const oldSummary = grouping.proseView(note, painter)!;
    assert.match(plain(oldSummary.text), /Worked for/);
    assert.equal(oldSummary.withInner, undefined);
    assert.equal(grouping.rowFor("read-2", painter, () => ({ gutter: "", text: "read-2" })), null);
    assert.equal(grouping.proseView(final, painter), undefined);
  });

  it("swallows clicks on the summary line that miss a segment", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    grouping.observeProse({}, 0);
    assert.equal(grouping.click("read-1", undefined), true);
    assert.equal(grouping.isSegmentExpanded(0, "tool:read"), false);
    assert.equal(grouping.isActivitySummary("read-1"), true);
  });

  it("never folds a cycle of prose only", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    const a = grouping.observeProse({}, 0);
    const b = grouping.observeProse({}, 0);
    assert.equal(grouping.proseView(a, painter), undefined);
    assert.equal(grouping.proseView(b, painter), undefined);
  });

  it("a visible barrier cuts the summary so it never jumps over it", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "early", "read");
    grouping.observeBarrier("excluded-card");
    observe(grouping, "late", "read");
    grouping.observeProse({}, 0);

    assert.equal(grouping.isActivitySummary("early"), false, "the early row stays visible above the barrier");
    assert.equal(grouping.isActivitySummary("late"), true);
    assert.equal(summaryText(grouping, "late"), "read ×1");
  });

  it("keeps managed rows out of the tool-run fold while a segment is expanded", () => {
    const { grouping } = segments({ groupToolRuns: true });
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    grouping.observeProse({}, 0);
    grouping.toggleSegment(0, "tool:read");

    // Both read rows show individually instead of collapsing into a second summary.
    assert.equal(grouping.view("read-1"), "show");
    assert.equal(grouping.view("read-2"), "show");
  });

  it("groups tools by summary name, keeps first-seen order, and marks mixed outcomes", () => {
    const { grouping } = segments();
    grouping.agentStarted(0);
    observe(grouping, "b1", "bash", "pending");
    observe(grouping, "r1", "read");
    observe(grouping, "b2", "bash", "failure");
    observe(grouping, "r2", "read");
    grouping.observeProse({}, 0);
    assert.equal(summaryText(grouping, "b1"), "✗• bash ×2 · read ×2");
  });

  it("sums thinking time, keeps advancing while a thought streams, and omits it for replay", () => {
    const clock = fakeClock(1_000);
    const { grouping } = segments({}, clock.now);
    grouping.agentStarted(0);
    const live = {};
    grouping.observeThinking(live, 0, false, false);
    const host = grouping.thinkingId(live, 0);

    // While streaming, the cached view holds raw timing, so paint time advances it.
    assert.equal(summaryText(grouping, host), "• think <1s");
    clock.advance(5_000);
    grouping.observeThinking(live, 0, false, false);
    assert.equal(summaryText(grouping, host), "• think 5s");

    clock.advance(15_000);
    grouping.observeThinking(live, 0, true, false);
    assert.equal(summaryText(grouping, host), "think 20s");

    const replayed = {};
    grouping.observeThinking(replayed, 0, true, false);
    observe(grouping, "read-1", "read");
    grouping.observeProse({}, 0);
    assert.equal(summaryText(grouping, host), "think ×2 20s · read ×1");
  });

  it("asks for a repaint after a handled click", () => {
    const { grouping } = segments();
    let renders = 0;
    grouping.setRequestRender(() => void renders++);
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    grouping.observeProse({}, 0);

    assert.equal(grouping.click("read-1", "tool:read"), true);
    assert.equal(renders, 1);
    assert.equal(grouping.click("read-1", "tool:read"), true);
    assert.equal(renders, 2);
  });

  it("with foldEarlierTurnsOnly, keeps the latest turn open until the next prompt", () => {
    const grouping = new RunGrouping(testConfig({ foldIntermediateActivity: true, foldEarlierTurnsOnly: true, activitySummary: "segments" }));
    const turn = (prefix: string) => {
      grouping.agentStarted(0);
      observe(grouping, `${prefix}-a`, "read");
      grouping.observeProse({}, 0);
      grouping.agentSettled(1);
    };
    turn("first");
    assert.equal(grouping.isActivitySummary("first-a"), false);
    turn("second");
    assert.equal(grouping.isActivitySummary("first-a"), true);
    assert.equal(grouping.isActivitySummary("second-a"), false);
  });
});

function mouse(over: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
  const x = over.x ?? 8;
  const y = over.y ?? 0;
  return {
    type: "click",
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width: over.width ?? 80,
    height: over.height ?? 3,
    shift: false,
    alt: false,
    ctrl: false,
    ...over,
  };
}

describe("segment clicks in components", () => {
  const row = new Painter(plainTheme(), testConfig()).segmentSummary([
    segment({ key: "think", kind: "thinking", label: "think", count: 1, durationMs: 20_000 }),
    segment({ key: "tool:read", kind: "tool", label: "read", count: 2 }),
  ]);

  it("CompactLine routes a click on a segment to its hit key and ignores the separator", () => {
    const calls: Array<string | undefined> = [];
    const line = new CompactLine(fakeTimers());
    line.setRow(
      () => row,
      (hit) => {
        calls.push(hit);
        return hit !== undefined;
      },
    );
    line.render(80);
    const gutter = visibleWidth(row.gutter);
    assert.equal(line.handleMouse(mouse({ x: gutter + 1, y: 0 }))?.handled, true);
    assert.equal(line.handleMouse(mouse({ x: gutter + row.hits![0].end + 1, y: 0 })), undefined);
    assert.equal(line.handleMouse(mouse({ x: gutter + row.hits![1].start + 1, y: 0 }))?.handled, true);
    assert.deepEqual(calls, ["think", undefined, "tool:read"]);
  });

  it("CompactLine draws follow rows below the summary and leaves their clicks to Pi", () => {
    const calls: Array<string | undefined> = [];
    const line = new CompactLine(fakeTimers());
    line.setRow(
      () => ({ ...row, follow: [{ gutter: row.gutter, text: " ✓ read src/a.ts" }] }),
      (hit) => {
        calls.push(hit);
        return true;
      },
    );
    const rendered = line.render(80);
    assert.deepEqual(rendered.map(plain), [" ▌ think 20s · read ×2", " ▌  ✓ read src/a.ts"]);
    assert.equal(line.handleMouse(mouse({ x: visibleWidth(row.gutter) + 1, y: 1 })), undefined);
    assert.deepEqual(calls, []);
  });

  it("FoldableProse renders a summary above its inner component and routes both regions", () => {
    const received: TuiMouseEvent[] = [];
    const hits: Array<string | undefined> = [];
    const inner = {
      render: () => ["inner line"],
      invalidate() {},
      handleMouse(event: TuiMouseEvent) {
        received.push(event);
        return { handled: true };
      },
    };
    const prose = new FoldableProse(
      inner,
      () => ({ ...row, withInner: true }),
      () => undefined,
      (hit) => {
        hits.push(hit);
        return true;
      },
    );
    assert.deepEqual(prose.render(80).map(plain), [" ▌ think 20s · read ×2", "inner line"]);
    const gutter = visibleWidth(row.gutter);
    assert.equal(prose.handleMouse(mouse({ x: gutter + row.hits![1].start + 1, y: 0 }))?.handled, true);
    assert.deepEqual(hits, ["tool:read"]);
    assert.equal(prose.handleMouse(mouse({ x: 0, y: 1, height: 2 }))?.handled, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].y, 0);
    assert.equal(received[0].height, 1);
  });

  it("exposes a cheap RENDERS_NOTHING probe on our wrappers only", () => {
    const inner = { render: () => ["x"], invalidate() {} };
    let state: "hidden" | "shown" = "hidden";
    const line = new CompactLine(fakeTimers());
    line.setRow(() => (state === "hidden" ? null : row));
    const probe = (component: object) => (component as Record<symbol, unknown>)[RENDERS_NOTHING] as (width: number) => boolean;
    assert.equal(probe(line)(80), true);
    state = "shown";
    assert.equal(probe(line)(80), false);

    let folded = true;
    const prose = new FoldableProse(inner, () => (folded ? null : undefined), () => undefined, () => true);
    assert.equal(probe(prose)(80), true);
    folded = false;
    assert.equal(probe(prose)(80), false);
    assert.equal(probe(inner), undefined, "native components are never probed");
  });
});
