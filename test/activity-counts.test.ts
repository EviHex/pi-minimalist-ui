import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ActivityCount } from "../src/row.ts";
import { RunGrouping, type Outcome } from "../src/run-grouping.ts";
import { fakeTheme, plain, plainTheme, testConfig, testPainter } from "./test-support.ts";

function observe(grouping: RunGrouping, id: string, name: string, outcome: Outcome = "success", expanded = false): void {
  grouping.observe(id, name, outcome, expanded);
}

function counts(settings: Parameters<typeof testConfig>[0] = {}) {
  return new RunGrouping(testConfig({ foldIntermediateActivity: true, activitySummary: "counts", ...settings }));
}

function item(over: Partial<ActivityCount> & Pick<ActivityCount, "label" | "count">): ActivityCount {
  return { kind: "tool", failed: false, pending: false, ...over };
}

const painter = testPainter({}, plainTheme());

function summaryText(grouping: RunGrouping, host: string): string {
  const row = grouping.rowFor(host, painter, () => ({ gutter: "", text: "host-row" }));
  return row ? plain(row.text) : "(hidden)";
}

describe("plain count summary rows", () => {
  it("paints kinds of work in first-seen order on one line", () => {
    const row = testPainter({}, plainTheme()).countSummary([
      item({ label: "think", kind: "thinking", count: 1 }),
      item({ label: "read", count: 2 }),
      item({ label: "text", kind: "prose", count: 1 }),
      item({ label: "bash", count: 2 }),
    ]);
    assert.equal(row.gutter, " ▌ ");
    assert.equal(plain(row.text), "think ×1 · read ×2 · text ×1 · bash ×2");
    assert.equal("hits" in row, false, "no clickable hit ranges");
    assert.equal(row.header, undefined);
  });

  it("marks failed and running work, showing both glyphs when mixed", () => {
    const row = testPainter({}, plainTheme()).countSummary([
      item({ label: "think", kind: "thinking", count: 2, pending: true }),
      item({ label: "bash", count: 2, failed: true }),
      item({ label: "read", count: 1, failed: true, pending: true }),
    ]);
    assert.equal(plain(row.text), "• think ×2 · ✗ bash ×2 · ✗• read ×1");
  });

  it("colors tools, thinking, prose and failures with their tokens", () => {
    const row = testPainter({}, fakeTheme()).countSummary([
      item({ label: "think", kind: "thinking", count: 1 }),
      item({ label: "read", count: 2 }),
      item({ label: "text", kind: "prose", count: 1 }),
      item({ label: "bash", count: 1, failed: true }),
    ]);
    assert.equal(
      row.text,
      "<thinkingText>think</thinkingText> <toolTitle>×1</toolTitle><toolTitle> · </toolTitle><success>read</success> <toolTitle>×2</toolTitle><toolTitle> · </toolTitle><toolTitle>text</toolTitle> <toolTitle>×1</toolTitle><toolTitle> · </toolTitle><error>✗</error> <error>bash</error> <toolTitle>×1</toolTitle>",
    );
  });

  it("shows no gutter when the gutter is off", () => {
    const row = testPainter({ gutter: false }, plainTheme()).countSummary([item({ label: "read", count: 1 })]);
    assert.equal(row.gutter, "");
    assert.equal(plain(row.text), "read ×1");
  });
});

describe("counts activity folding", () => {
  it("folds a turn's work into one plain line before the final reply", () => {
    const grouping = counts();
    grouping.agentStarted(0);
    const owner = {};
    grouping.observeThinking(owner, 0, true, false);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    const middle = grouping.observeProse({}, 0);
    observe(grouping, "bash-1", "bash");
    const final = grouping.observeProse({}, 0);

    assert.equal(grouping.isActivitySummary("bash-1"), true, "the tail of the folded activity hosts the summary");
    for (const id of [grouping.thinkingId(owner, 0), "read-1", "read-2"]) {
      assert.equal(grouping.rowFor(id, painter, () => ({ gutter: "", text: id })), null, id);
    }
    assert.equal(grouping.proseView(middle, painter), null);
    assert.equal(summaryText(grouping, "bash-1"), "think ×1 · read ×2 · text ×1 · bash ×1");
    assert.equal(grouping.proseView(final, painter), undefined, "the final reply stays visible");
  });

  it("shows failure and running markers on the folded work", () => {
    const grouping = counts();
    grouping.agentStarted(0);
    observe(grouping, "b1", "bash", "pending");
    observe(grouping, "b2", "bash", "failure");
    observe(grouping, "r1", "read", "failure");
    const middle = grouping.observeProse({}, 0);
    grouping.observeProse({}, 0);
    assert.equal(grouping.isActivitySummary(middle), true);
    assert.equal(summaryText(grouping, middle), "✗• bash ×2 · ✗ read ×1 · text ×1");
  });

  it("reports no thinking duration — live or replayed — and needs no live timing state", () => {
    const grouping = counts();
    grouping.agentStarted(0);
    const live = {};
    grouping.observeThinking(live, 0, false, false);
    grouping.observeProse({}, 0);
    observe(grouping, "read-1", "read");
    grouping.observeProse({}, 0);
    const streaming = summaryText(grouping, "read-1");
    assert.equal(streaming, "• think ×1 · text ×1 · read ×1");

    grouping.observeThinking(live, 0, true, false);
    observe(grouping, "read-1", "read", "success");
    const done = summaryText(grouping, "read-1");
    assert.equal(done, "think ×1 · text ×1 · read ×1", "no duration appears when a thought completes");
    assert.doesNotMatch(done, /\d+s|<1s/);
  });

  it("uses whole-fold click behavior like the other summary modes, with no partial expansion", () => {
    const grouping = counts();
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    const middle = grouping.observeProse({}, 0);
    grouping.observeProse({}, 0);

    assert.equal(grouping.click(middle, false), true, "click opens the whole folded run");
    assert.equal(grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "read-1" }))?.text, "read-1");
    assert.equal(grouping.headerFor("read-2", painter), undefined, "header goes on the first opened member only");
    assert.equal(grouping.headerFor("read-1", painter)?.text, painter.header().text);
    assert.equal(grouping.click("read-1", true), true);
    assert.equal(grouping.rowFor("read-1", painter, () => ({ gutter: "", text: "read-1" })), null);
  });

  it("switches between counts and the other summary modes on config changes", () => {
    const config = testConfig({ foldIntermediateActivity: true, activitySummary: "counts" });
    const grouping = new RunGrouping(config);
    grouping.agentStarted(0);
    observe(grouping, "read-1", "read");
    observe(grouping, "read-2", "read");
    const middle = grouping.observeProse({}, 0);
    const final = grouping.observeProse({}, 0);
    assert.equal(summaryText(grouping, middle), "read ×2 · text ×1");

    config.set("activitySummary", "tools");
    assert.equal(summaryText(grouping, middle), "✓ read ×2");
    config.set("activitySummary", "elapsed");
    assert.match(summaryText(grouping, middle), /Worked for/);
    assert.equal(grouping.proseView(final, painter), undefined);
    config.set("activitySummary", "counts");
    assert.equal(summaryText(grouping, middle), "read ×2 · text ×1");
  });

  it("with foldEarlierTurnsOnly, keeps the latest turn open until the next prompt", () => {
    const grouping = counts({ foldEarlierTurnsOnly: true });
    const turn = (prefix: string) => {
      grouping.agentStarted(0);
      observe(grouping, `${prefix}-a`, "read");
      const middle = grouping.observeProse({}, 0);
      grouping.observeProse({}, 0);
      grouping.agentSettled(1);
      return middle;
    };
    const first = turn("first");
    assert.equal(grouping.isActivitySummary(first), false);
    const second = turn("second");
    assert.equal(grouping.isActivitySummary(first), true);
    assert.equal(grouping.isActivitySummary(second), false);
  });

  it("never folds a cycle of prose only", () => {
    const grouping = counts();
    grouping.agentStarted(0);
    const a = grouping.observeProse({}, 0);
    const b = grouping.observeProse({}, 0);
    assert.equal(grouping.proseView(a, painter), undefined);
    assert.equal(grouping.proseView(b, painter), undefined);
  });
});
