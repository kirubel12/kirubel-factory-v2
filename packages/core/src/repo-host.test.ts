import { MAIN_BRANCH } from "./branch";
import { describe, expect, test } from "bun:test";
import { RepoFullName } from "./ids";
import { decideMerge, GITLAB_MERGE, mergeGate, type MergeInput } from "./merge-decision";
import { autonomyProblem, GITLAB_AUTONOMY_REASON, gitLabRepo, hostOf, initialAutonomy, notConnectedText, pathOnHost, pullUrlOf, repoEgress } from "./repo-host";
import { AUTONOMY_LEVELS } from "./merge-decision";

const github = RepoFullName.parse("acme/web");
const gitlab = RepoFullName.parse("gitlab:acme/tools/web");

describe("a repo's name says its host", () => {
  test.each(["acme/web", "acme/we.b_c-d", "gitlab:acme/web", "gitlab:acme/a/b/c/web", "gitlab:acme/..web"])("%p is a repo", (name) => {
    expect(RepoFullName.safeParse(name).success).toBe(true);
  });
  test.each(["acme", "a/b/c", "gitlab:acme", "gitlab:/web", "gitlab:acme/", "gitlab:acme//web", "gitlab:acme/../web", "gitlab:acme/.", "gitlab:acme/we b", "gitlab:acme/web?x", "gitlab:acme/web#1", "gitlab:acme/%2e%2e/web", "bitbucket:acme/web", "gitlab:gitlab:acme/web"])("%p is not", (name) => {
    expect(RepoFullName.safeParse(name).success).toBe(false);
  });

  test("the same path on both hosts is two repos", () => {
    const twin = gitLabRepo("acme/web");
    expect(twin as string).not.toBe(github);
    expect([hostOf(github), hostOf(twin as string)]).toEqual(["github", "gitlab"]);
    expect(pathOnHost(twin as RepoFullName)).toBe("acme/web");
    expect(gitLabRepo("acme/../web")).toBeNull();
  });

  test("links, egress and what to say while the host is not connected", () => {
    expect(pullUrlOf(github, 7)).toBe("https://github.com/acme/web/pull/7");
    expect(pullUrlOf(gitlab, 7)).toBe("https://gitlab.com/acme/tools/web/-/merge_requests/7");
    expect([repoEgress(github), repoEgress(gitlab)]).toEqual([[], ["gitlab.com"]]);
    expect([notConnectedText(github), notConnectedText(gitlab)]).toEqual(["no GitHub App is set up", "GitLab is not connected"]);
  });
});

test("a GitLab repo starts at Off and takes no other autonomy", () => {
  expect([initialAutonomy(github), initialAutonomy(gitlab)]).toEqual(["auto", "off"]);
  for (const level of AUTONOMY_LEVELS) {
    expect(autonomyProblem(github, level)).toBeNull();
    expect(autonomyProblem(gitlab, level)).toBe(level === "off" ? null : GITLAB_AUTONOMY_REASON);
  }
});

describe("the merge decision on a GitLab merge request", () => {
  const input = (over: Partial<MergeInput> = {}, pr: Partial<MergeInput["pr"]> = {}): MergeInput => ({
    host: "gitlab",
    pr: { headSha: "a".repeat(40), draft: false, mergeable: "mergeable", checks: { kind: "read", value: { kind: "none" } }, bugbot: { state: "pending" }, baseRef: "main", author: "kay", reviews: [], files: [{ path: "a.txt", additions: 1, deletions: 0 }], filesTruncated: false, ...pr },
    headOwned: true,
    baseBranch: MAIN_BRANCH,
    assessment: { recommendation: "merge", interpretation: "Do it.", assumptions: [], confidence: { confident: true } },
    limits: [],
    refused: null,
    autonomy: "off",
    requireBugbot: false,
    waitedMs: 0,
    purpose: "work",
    ...over,
  });

  test("is always a person's, at any autonomy, and no approval in the factory opens the gate", () => {
    for (const autonomy of AUTONOMY_LEVELS) {
      const facts = input({ autonomy });
      expect(decideMerge(facts)).toMatchObject({ outcome: "handover", blockers: [GITLAB_MERGE] });
      for (const via of ["owner", "auto"] as const) expect(mergeGate(facts, via as never)).toContain(GITLAB_MERGE);
    }
  });

  test("says nothing about checks, which it does not read, and names a conflict, a stranger's commit and an edit of the pipeline", () => {
    const { blockers, reasons } = decideMerge(input({ headOwned: false }, { mergeable: "conflicting", files: [{ path: ".gitlab-ci.yml", additions: 1, deletions: 0 }] }));
    expect(blockers).toHaveLength(4);
    expect(blockers.join(" ")).toMatch(/commits the factory did not make.*conflicts with.*\.gitlab-ci\.yml/);
    expect([...blockers, ...reasons].join(" ")).not.toMatch(/CI|Checks are/);
  });
});
