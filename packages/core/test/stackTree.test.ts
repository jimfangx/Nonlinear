import { describe, expect, it } from "vitest";
import { DependencyGraph } from "../src/chain/dag";
import { parseDependencies } from "../src/chain/parser";
import { renderManagedBlock, upsertManagedBlock, rebaseManagedUpdate } from "../src/chain/managedBlock";
import { deriveStack, flattenStack, moveStackItem, shiftStackItem, toSpec, ungroupStackItem } from "../src/chain/stackTree";

const T = "ucb-bar/testchipip#275", C90 = "ucb-bar/chipyard#2390", F = "firesim/firesim#1904", C92 = "ucb-bar/chipyard#2392", REL = "ucb-bar/chipyard#2402";
const e = (from: string, to: string) => ({ from, to, source: "depends-on" as const, confidence: 1, sync: "synced" as const });

describe("stack tree", () => {
  // Two submodule-bump pairs, both prerequisites of the release PR.
  const g = DependencyGraph.from([e(T, C90), e(F, C92), e(C90, REL), e(C92, REL)]).graph;
  const members = [T, C90, F, C92, REL];

  it("derives one level of groups for one-to-one runs, top-down", () => {
    const s = deriveStack(g, members);
    expect(toSpec(s)).toEqual([[F, C92], [T, C90], REL]);
  });
  it("keeps a linear chain flat", () => {
    const lin = DependencyGraph.from([e(T, C90), e(C90, REL)]).graph;
    expect(toSpec(deriveStack(lin, [T, C90, REL]))).toEqual([T, C90, REL]);
  });
  it("uses a saved layout that respects the edges, and slots in new members", () => {
    expect(toSpec(deriveStack(g, members, [[T, C90], [F, C92]]))).toEqual([[T, C90], [F, C92], REL]);
  });
  it("ignores a saved layout that puts a PR above its prerequisite", () => {
    expect(toSpec(deriveStack(g, members, [C90, T, F, C92, REL]))).toEqual([[F, C92], [T, C90], REL]);
  });
  it("moves, groups, shifts and ungroups", () => {
    const s = deriveStack(g, members, [[T, C90], [F, C92], REL]);
    const g1 = s[0]!.id, g2 = s[1]!.id;
    expect(toSpec(moveStackItem(s, g2, g1, "before")!)).toEqual([[F, C92], [T, C90], REL]);
    expect(toSpec(moveStackItem(s, REL, g2, "inside")!)).toEqual([[T, C90], [F, C92, REL]]);
    expect(toSpec(moveStackItem(s, g2, g1, "group")!)).toEqual([[[T, C90], [F, C92]], REL]);
    expect(moveStackItem(s, g1, C90, "after")).toBeNull(); // into itself
    expect(moveStackItem(s, REL, g2, "after")).toBeNull(); // no-op
    expect(toSpec(shiftStackItem(s, g1, 1)!)).toEqual([[F, C92], [T, C90], REL]);
    expect(toSpec(ungroupStackItem(s, g1)!)).toEqual([T, C90, [F, C92], REL]);
    expect(flattenStack(s)).toEqual([T, C90, F, C92, REL]);
  });
  it("round-trips groups through the managed block", () => {
    const block = renderManagedBlock({ chainId: "chain_1", dependsOn: [], stack: [T, C90, F, C92, REL], layout: [[T, C90], [F, C92], REL] });
    expect(block).toContain("PR-Stack: [https://github.com/ucb-bar/testchipip/pull/275 -> https://github.com/ucb-bar/chipyard/pull/2390] -> [");
    const r = parseDependencies(block, { owner: "ucb-bar", repo: "chipyard", number: 2402 });
    expect(r.stacks[0]!.tree).toEqual([[T, C90], [F, C92], REL]);
    expect(r.stacks[0]!.managed).toBe(true);
    expect(r.edges.map((x) => `${x.from}>${x.to}`)).toEqual([`${T}>${C90}`, `${C90}>${F}`, `${F}>${C92}`, `${C92}>${REL}`]);
  });
  it("parses nested groups and short refs, warns on unbalanced brackets", () => {
    const self = { owner: "ucb-bar", repo: "chipyard", number: 2402 };
    expect(parseDependencies("PR Stack: [[a/b#1 -> a/b#2] -> c/d#3] -> #2402", self).stacks[0]!.tree).toEqual([[["a/b#1", "a/b#2"], "c/d#3"], REL]);
    const bad = parseDependencies("PR Stack: [a/b#1 -> a/b#2 -> #2402", self);
    expect(bad.stacks[0]!.tree).toEqual(["a/b#1", "a/b#2", REL]);
    expect(bad.warnings.some((w) => /Unbalanced/.test(w.message))).toBe(true);
  });
});

describe("managed block notice", () => {
  const self = { owner: "ucb-bar", repo: "chipyard", number: 2402 };
  const note = "Do Not Delete, PR Stack managed by [Nonlinear](https://nonlinear.cx/)";
  const content = { chainId: "chain_1", dependsOn: [C92], stack: [C92, REL] };
  it("is written at the top of a new block and parses cleanly", () => {
    const body = upsertManagedBlock("Release notes", content);
    expect(body).toContain(`id=chain_1 -->\n${note}\nDepends-On:`);
    const r = parseDependencies(body, self);
    expect(r.warnings).toEqual([]);
    expect(r.edges.map((x) => `${x.from}>${x.to}`)).toEqual([`${C92}>${REL}`]);
  });
  it("is re-added when an edit finds it missing, once", () => {
    const stripped = upsertManagedBlock("Release notes", content).replace(`${note}\n`, "");
    expect(stripped).not.toContain(note);
    const again = upsertManagedBlock(stripped, content);
    expect(again.split(note).length - 1).toBe(1);
    const out = rebaseManagedUpdate(stripped, stripped, content);
    expect(out.kind === "unchanged-remote" && out.body.includes(note)).toBe(true);
  });
});

describe("stackFromSpec", () => {
  it("rebuilds editable items from a proposed order without a graph", async () => {
    const { stackFromSpec } = await import("../src/chain/stackTree");
    const s = stackFromSpec([[T, C90], [F], C92, REL]);
    expect(toSpec(s)).toEqual([[T, C90], F, C92, REL]);
    expect(toSpec(shiftStackItem(s, F, 1)!)).toEqual([[T, C90], C92, F, REL]);
  });
});

describe("duplicate managed blocks (two chains joined)", () => {
  const self = { owner: "ucb-bar", repo: "chipyard", number: 2402 };
  const blk = (id: string, dep: string) => `<!-- nonlinear:chain:start v1 id=${id} -->\nDo Not Delete, PR Stack managed by [Nonlinear](https://nonlinear.cx/)\nDepends-On: ${dep}\n<!-- nonlinear:chain:end -->`;
  const body = `Release notes\n\n${blk("chain_a", "https://github.com/ucb-bar/chipyard/pull/2398")}\n\n${blk("chain_b", "https://github.com/ucb-bar/chipyard/pull/2392")}\n\nFooter`;
  const content = { chainId: "chain_b", dependsOn: [C92], stack: [C92, REL] };
  it("collapses to one block, keeping the same-id block's place and other text", () => {
    const out = upsertManagedBlock(body, content);
    expect(out.match(/chain:start/g)).toHaveLength(1);
    expect(out).toContain("id=chain_b");
    expect(out.startsWith("Release notes\n\n<!-- nonlinear:chain:start v1 id=chain_b")).toBe(true);
    expect(out.trimEnd().endsWith("Footer")).toBe(true);
    expect(parseDependencies(out, self).edges.map((x) => x.from)).toEqual([C92]);
  });
  it("uses the first block's place when no id matches", () => {
    const out = upsertManagedBlock(body, { ...content, chainId: "chain_c" });
    expect(out.match(/chain:start/g)).toHaveLength(1);
    expect(out.indexOf("<!-- nonlinear:chain:start v1 id=chain_c")).toBe(out.indexOf("<!--"));
  });
  it("treats an edit to any of our blocks as a conflict", () => {
    const tampered = body.replace("pull/2392", "pull/2391");
    expect(rebaseManagedUpdate(body, tampered, content).kind).toBe("conflict");
    const textOnly = body.replace("Footer", "Footer edited");
    const r = rebaseManagedUpdate(body, textOnly, content);
    expect(r.kind === "rebased" && r.body.match(/chain:start/g)!.length === 1 && r.body.includes("Footer edited")).toBe(true);
  });
});
