import { describe, expect, it } from "vitest";
import { buildAskPrompt, fileContextBlocks } from "../src/lib/ai";

const base = { prTitle: "T", prUrl: "https://github.com/o/r/pull/1", question: "Q?", history: [] };

describe("AI chat context", () => {
  it("adds other files after the selection, and the whole PR when asked", () => {
    const p = buildAskPrompt({ ...base, path: "a.ts", selected: "+sel", context: "ctx", files: [{ path: "b.ts", diff: "+bbb" }], wholePR: "+whole" });
    expect(p).toContain("Selected lines:");
    expect(p).toContain("Other files in context:");
    expect(p).toContain("File: b.ts\n```diff\n+bbb\n```");
    expect(p).toContain("+whole");
  });
  it("narrows a whole-PR chat to the chosen files", () => {
    const p = buildAskPrompt({ ...base, path: "", selected: "", context: "+everything", files: [{ path: "b.ts", diff: "+bbb" }] });
    expect(p).toContain("Files in context (chosen from the PR):");
    expect(p).not.toContain("+everything");
  });
  it("keeps to the budget, marks truncation and names files left out", () => {
    const blocks = fileContextBlocks([{ path: "big.ts", diff: "x".repeat(900) }, { path: "next.ts", diff: "y" }], 1000);
    expect(blocks[0]).toContain("File: big.ts\n");
    expect(blocks.join("\n")).toContain("next.ts");
    const cut = fileContextBlocks([{ path: "big.ts", diff: "x".repeat(2000) }, { path: "skipped.ts", diff: "z" }], 1000);
    expect(cut[0]).toContain("(truncated)");
    expect(cut.at(-1)).toBe("Also in context but omitted for length: skipped.ts");
  });
});
