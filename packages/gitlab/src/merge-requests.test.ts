import { gitLabRepo, type RepoFullName } from "@factory/core";
import { type BranchHeads, type ChangeSet, changeSetDigest, type PrTarget, type PullRequests, type RetryPolicy } from "@factory/github";
import { FakeGitLab } from "@factory/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gitLabClient, GitLabError } from "./http";
import { mergeRequests } from "./merge-requests";
import { PushDeclined } from "./receive-pack";

const path = "acme/tools/widgets";
const repo = gitLabRepo(path) as RepoFullName;
const branch = "factory/FAC-5";
const b64 = (text: string) => Buffer.from(text).toString("base64");

let gitlab: FakeGitLab;
let baseSha: string;
let mrs: PullRequests;
let target: PrTarget;
let recorded: string[];
let waits: number[];
const retry: RetryPolicy = { attempts: 3, maxWaitMs: 300_000, sleep: async (ms) => void waits.push(ms), now: () => 0 };

beforeEach(() => {
  gitlab = new FakeGitLab();
  baseSha = gitlab.seedProject(path, { "README.md": "hello\n", "old.txt": "remove me\n", "lib/a/deep.txt": "deep\n", "lib/a.txt": "beside\n", "build.sh": { mode: "100755", content: "make\n" } });
  mrs = mergeRequests(gitLabClient(gitlab.token, { fetch: gitlab.fetch, retry }), { secrets: [{ name: "the GitLab token", value: gitlab.token }] });
  target = { repo, base: { branch: "main", sha: baseSha }, head: { branch }, title: "Say hello louder", body: "Turn 1" };
  recorded = [];
  waits = [];
});
afterEach(() => gitlab.dispose());

const heads = (owned: readonly string[] = [], bases: readonly string[] = [], baseOfOwned = baseSha): BranchHeads => ({
  baseOfOwned: new Map(owned.map((sha) => [sha, baseOfOwned])),
  bases,
  record: async (sha) => {
    expect(gitlab.shaOf(path, branch), "recorded before the branch moves").not.toBe(sha);
    recorded.push(sha);
  },
});
const changes = (files: ChangeSet["files"], extra: Partial<ChangeSet> = {}): ChangeSet => ({ baseSha, files, truncated: false, markers: [], ...extra });
const hello = (text = "HELLO\n") => changes([{ path: "README.md", mode: "100644", contentBase64: b64(text) }]);
async function opened(set = hello(), known = heads()) {
  const outcome = await mrs.openOrUpdate(target, set, known);
  if (outcome.kind !== "pr") throw new Error(`expected a merge request, got ${JSON.stringify(outcome)}`);
  return outcome;
}

test("a first openOrUpdate pushes one commit on the base with exactly the changed files, and opens the merge request", async () => {
  const set = changes([
    { path: "README.md", mode: "100644", contentBase64: b64("HELLO\n") },
    { path: "old.txt", deleted: true },
    { path: "lib/a/deep.txt", deleted: true },
    { path: "scripts/ci/run.sh", mode: "100755", contentBase64: b64("#!/bin/sh\n") },
    { path: "latest", mode: "120000", contentBase64: b64("scripts/ci/run.sh") },
  ]);
  const outcome = await opened(set);

  expect(outcome).toMatchObject({ number: 1, url: `https://gitlab.com/${path}/-/merge_requests/1`, commit: "created", pr: "opened", evidence: null });
  expect(gitlab.shaOf(path, branch)).toBe(outcome.headSha);
  expect(recorded).toEqual([outcome.headSha]);
  expect(gitlab.parentsOf(path, outcome.headSha)).toEqual([baseSha]);
  expect(gitlab.messageOf(path, outcome.headSha)).toBe(`Say hello louder\n\nFactory-Changes: ${changeSetDigest(set)}`);
  expect(gitlab.filesAt(path, outcome.headSha)).toEqual({
    "README.md": { mode: "100644", content: "HELLO\n" },
    "build.sh": { mode: "100755", content: "make\n" },
    "lib/a.txt": { mode: "100644", content: "beside\n" },
    "scripts/ci/run.sh": { mode: "100755", content: "#!/bin/sh\n" },
    latest: { mode: "120000", content: "scripts/ci/run.sh" },
  });
  gitlab.fsck(path);
  expect(gitlab.mergeRequest(path, 1)).toMatchObject({ targetBranch: "main", title: "Say hello louder", state: "opened" });
});

test("a file can become a directory, and a directory a file", async () => {
  const outcome = await opened(
    changes([
      { path: "old.txt", deleted: true },
      { path: "old.txt/inside.md", mode: "100644", contentBase64: b64("in\n") },
      { path: "lib/a/deep.txt", deleted: true },
      { path: "lib/a", mode: "100644", contentBase64: b64("now a file\n") },
    ]),
  );
  expect(Object.keys(gitlab.filesAt(path, outcome.headSha)).sort()).toEqual(["README.md", "build.sh", "lib/a", "lib/a.txt", "old.txt/inside.md"]);
  gitlab.fsck(path);
});

test("a retry of the same change pushes nothing and finds the same merge request", async () => {
  const first = await opened();
  const again = await opened(hello(), heads([first.headSha]));
  expect(again).toMatchObject({ number: first.number, headSha: first.headSha, commit: "unchanged", pr: "existing" });
  expect(recorded).toEqual([first.headSha]);
});

test("a run that died after its push and before the merge request opens it on the retry", async () => {
  gitlab.failures.push({ status: 500, match: /^POST .*merge_requests$/ });
  await expect(mrs.openOrUpdate(target, hello(), heads())).rejects.toThrow("500");
  expect(await opened(hello(), heads(recorded))).toMatchObject({ number: 1, commit: "unchanged", pr: "opened" });
});

test("a second turn adds a commit on the branch, and one built on a newer main merges it in", async () => {
  const first = await opened();
  const second = await opened(hello("LOUDER\n"), heads([first.headSha]));
  expect(second).toMatchObject({ commit: "created", pr: "existing", number: 1 });
  expect(gitlab.parentsOf(path, second.headSha)).toEqual([first.headSha]);

  const newBase = gitlab.commit(path, "main", { "new.txt": "from main\n" });
  target = { ...target, base: { branch: "main", sha: newBase } };
  const third = await opened({ ...hello("LOUDER\n"), baseSha: newBase }, heads([first.headSha, second.headSha]));
  expect(gitlab.parentsOf(path, third.headSha)).toEqual([second.headSha, newBase]);
  expect(gitlab.filesAt(path, third.headSha)).toMatchObject({ "new.txt": { content: "from main\n" }, "README.md": { content: "LOUDER\n" } });
  gitlab.fsck(path);
});

test("a branch someone else pushed to is refused and left alone", async () => {
  const first = await opened();
  const foreign = gitlab.commit(path, branch, { "theirs.txt": "x\n" });
  expect(await mrs.openOrUpdate(target, hello("LOUDER\n"), heads([first.headSha]))).toMatchObject({ kind: "refused", reason: "head_unknown" });
  expect(gitlab.shaOf(path, branch)).toBe(foreign);
});

test("a commit that lands between the read and the push is never overwritten", async () => {
  const first = await opened();
  let foreign = "";
  const racing: BranchHeads = { ...heads([first.headSha]), record: async () => void (foreign = gitlab.commit(path, branch, { "theirs.txt": "x\n" })) };
  await expect(mrs.openOrUpdate(target, hello("LOUDER\n"), racing)).rejects.toBeInstanceOf(GitLabError);
  expect(gitlab.shaOf(path, branch)).toBe(foreign);
});

test("a fork's merge request from a branch of the same name is not taken for the factory's", async () => {
  gitlab.openFromFork(path, branch);
  expect(await opened()).toMatchObject({ number: 2, pr: "opened" });
});

describe("nothing reaches GitLab", () => {
  const refusals: [string, () => ChangeSet, string][] = [
    ["a truncated change set", () => ({ ...hello(), truncated: true }), "truncated"],
    ["an empty change set", () => changes([]), "empty"],
    ["an edit of .gitlab-ci.yml", () => changes([{ path: ".gitlab-ci.yml", mode: "100644", contentBase64: b64("x") }]), "gitlab_ci_files"],
    ["a deleted .gitlab-ci.yml", () => changes([{ path: ".gitlab-ci.yml", deleted: true }]), "gitlab_ci_files"],
    ["an included pipeline file", () => changes([{ path: "ci/Build.GitLab-CI.yaml", mode: "100644", contentBase64: b64("x") }]), "gitlab_ci_files"],
    ["a file under .gitlab", () => changes([{ path: ".gitlab/CODEOWNERS", mode: "100644", contentBase64: b64("x") }]), "gitlab_ci_files"],
    ["the GitLab token", () => hello(`token = ${gitlab.token}\n`), "secret_in_changes"],
    ["conflict markers", () => ({ ...hello(), markers: ["README.md"] }), "unresolved_markers"],
  ];
  test.each(refusals)("%s", async (_name, set, reason) => {
    const outcome = await mrs.openOrUpdate(target, set(), heads());
    expect(outcome).toMatchObject({ kind: "refused", reason });
    expect(JSON.stringify(outcome)).not.toContain(gitlab.token);
    expect(gitlab.calls).toEqual([]);
  });

  test("a .github file is an ordinary file on GitLab", async () => {
    expect(await opened(changes([{ path: ".github/notes.md", mode: "100644", contentBase64: b64("x") }]))).toMatchObject({ commit: "created" });
  });
});

test("agent text in the title and description runs no quick action, mentions nobody and closes nothing", async () => {
  target = { ...target, title: "Fixes #3 for @kay", body: "Done.\n/merge\n  /approve\n> /close\n@kay please look\nCloses #4, #6\nImplements acme/tools#7" };
  await opened();
  const { title, description, state } = gitlab.mergeRequest(path, 1);
  expect(state).toBe("opened");
  for (const text of [title, description]) {
    expect(text).not.toMatch(/^[\s>]*\/[a-z]/m);
    expect(text).not.toContain("@kay");
    expect(text).not.toMatch(/\b(fixes|closes|implements)\b/i);
  }
  expect(description.replaceAll("\u200b", "")).toContain("/merge\n  /approve\n> /close\n@kay please look\nCloses #4, #6");
});

test("a push that GitLab's own rules refuse says why", async () => {
  gitlab.pushRule = "You are not allowed to push code to this project.";
  const error = await mrs.openOrUpdate(target, hello(), heads()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PushDeclined);
  expect(String(error)).toContain("not allowed to push code");
  expect(gitlab.mergeRequests).toEqual([]);
});

test("a rate limit is waited out for as long as GitLab asks", async () => {
  gitlab.failures.push({ status: 429, retryAfter: 7 });
  await opened();
  expect(waits).toEqual([7_000]);
});

test("a directory longer than one page is rebuilt whole", async () => {
  const many = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`many/f${i}.txt`, `${i}\n`]));
  const sha = gitlab.commit(path, "main", many);
  target = { ...target, base: { branch: "main", sha } };
  const outcome = await opened({ ...changes([{ path: "many/f0.txt", deleted: true }]), baseSha: sha });
  expect(Object.keys(gitlab.filesAt(path, outcome.headSha)).filter((name) => name.startsWith("many/"))).toHaveLength(129);
});
