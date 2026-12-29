import { expect, test } from "bun:test";
import { BaseBranch, attemptBranch } from "./branch";

test("the first attempt's branch has no suffix; later attempts count from a2", () => {
  expect([1, 2, 3].map((n) => attemptBranch("FAC-5", n))).toEqual(["factory/FAC-5", "factory/FAC-5-a2", "factory/FAC-5-a3"]);
});

test.each(["main", "master", "release/2026.12", "team-a/trunk", "v2_dev", "feature#1"])("%s is a base branch", (name) => {
  expect(BaseBranch.safeParse(name).success).toBe(true);
});

test.each(["", "-main", "--upload-pack=x", "/main", "main/", "main.", ".main", "a..b", "a//b", "a@{b", "main.lock", "a b", "a'b", 'a"b', "$(id)", "a`b", "a;b", "a\nb", "é"])("%p is refused as a base branch", (name) => {
  expect(BaseBranch.safeParse(name).success).toBe(false);
});
