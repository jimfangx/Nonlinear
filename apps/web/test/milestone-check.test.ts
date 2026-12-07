import { describe, expect, it } from "vitest";
import type { GitHubClient } from "@nonlinear/core";
import { setMilestoneChecked } from "../src/lib/github";

const client = (reply: unknown) => ({ setMilestone: async () => reply }) as unknown as GitHubClient;

describe("setMilestoneChecked", () => {
  it("returns the milestone GitHub applied", async () => {
    await expect(setMilestoneChecked(client({ milestone: { number: 18, title: "1.23.0" } }), "o", "r", 1, 18)).resolves.toBe("1.23.0");
  });
  it("fails when GitHub answers 200 but keeps the old milestone", async () => {
    await expect(setMilestoneChecked(client({ milestone: null }), "o", "r", 1, 18)).rejects.toThrow(/didn't apply the milestone.*personal access token/);
  });
  it("accepts clearing", async () => {
    await expect(setMilestoneChecked(client({ milestone: null }), "o", "r", 1, null)).resolves.toBeNull();
  });
});
