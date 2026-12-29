import { z } from "zod";

const BRANCH_NAME = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{))[\w./+#@-]+(?<![/.]|\.lock)$/;

/** The branch a repo's work starts from and merges into: the default branch its host names. */
export const BaseBranch = z.string().max(200).regex(BRANCH_NAME, "expected a plain branch name").brand<"BaseBranch">();
export type BaseBranch = z.infer<typeof BaseBranch>;

/** What a scratch workspace uses, and what an attempt recorded before branches were means. */
export const MAIN_BRANCH = BaseBranch.parse("main");

/** factory/FAC-5 is the first attempt at FAC-5; factory/FAC-5-a2 the second. */
export const attemptBranch = (key: string, attempt: number) => (attempt > 1 ? `factory/${key}-a${attempt}` : `factory/${key}`);

export const PR_TITLE_MAX = 256;
export const PR_BODY_MAX = 65_536;

export interface ChangeLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
}

export const CHANGE_LIMITS: ChangeLimits = { maxFiles: 2_000, maxBytes: 40 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024 };
