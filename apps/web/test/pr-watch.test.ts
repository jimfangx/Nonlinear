import { describe, expect, it } from "vitest";
import { newPulls } from "../src/lib/prWatch";

const pr = (number: number, login = "someone") => ({ number, user: { login } });

describe("new-PR notifications", () => {
  it("stays quiet the first time a repository is checked", () => {
    expect(newPulls([pr(5), pr(4)], undefined, "me")).toEqual([]);
  });
  it("announces PRs above the highest number seen, oldest first", () => {
    expect(newPulls([pr(9), pr(7), pr(5)], 5, "me")).toEqual([7, 9]);
  });
  it("skips PRs opened by the signed-in user", () => {
    expect(newPulls([pr(8, "Me"), pr(7)], 6, "me")).toEqual([7]);
  });
});
