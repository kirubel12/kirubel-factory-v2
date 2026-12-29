import { BaseBranch, MAIN_BRANCH, gitLabRepo, type RepoFullName } from "@factory/core";
import { FakeGitLab } from "@factory/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { checkProjectAccess, maintainedProject, maintainedProjects, tokenInfo } from "./account";
import { gitLabCloneAccess } from "./clone";
import { gitLabClient, GitLabError, gitLabFetch } from "./http";
import { gitLabReader, NotOnGitLab } from "./reader";

const path = "acme/widgets";
const repo = gitLabRepo(path) as RepoFullName;
let gitlab: FakeGitLab;
beforeEach(() => {
  gitlab = new FakeGitLab();
  gitlab.seedProject(path, { "README.md": "one\ntwo\n", "docs/a b.md": "spaced\n" });
});
afterEach(() => gitlab.dispose());

const client = () => gitLabClient(gitlab.token, { fetch: gitlab.fetch });
const reader = () => gitLabReader(gitlab.token, gitlab.fetch);
async function openRequest(files: Record<string, string | null> = { "README.md": "one\nTWO\n", "new.txt": "n\n" }) {
  const sha = gitlab.commit(path, "factory/FAC-1", files, { from: "main" });
  await client().send("GET", "/user");
  const response = await gitlab.fetch(`https://gitlab.com/api/v4/projects/${encodeURIComponent(path)}/merge_requests`, { method: "POST", headers: { authorization: `Bearer ${gitlab.token}` }, body: JSON.stringify({ source_branch: "factory/FAC-1", target_branch: "main", title: "Shout" }) });
  expect(response.status).toBe(201);
  return sha;
}

test("a merge request reads as a pull request, open and then merged by a person", async () => {
  const headSha = await openRequest();
  expect(await reader().pull(repo, 1)).toEqual({ number: 1, state: "open", draft: false, headSha, baseRef: "main", baseBranch: "main", author: "kay", mergedSha: null, mergedBy: null, mergeable: "mergeable", changedFiles: 2, title: "Shout" });
  expect(await reader().openPullOf(repo, "factory/FAC-1")).toMatchObject({ number: 1, headSha });
  expect(await reader().files(repo, 1)).toEqual([
    { path: "README.md", status: "modified", additions: 1, deletions: 1 },
    { path: "new.txt", status: "added", additions: 1, deletions: 0 },
  ]);

  const mergedSha = gitlab.mergeByHand(path, 1, "ada");
  expect(await reader().pull(repo, 1)).toMatchObject({ state: "merged", mergedSha, mergedBy: "ada", headSha });
  expect(await reader().openPullOf(repo, "factory/FAC-1")).toBeNull();
});

test("a conflict GitLab found reads as conflicting", async () => {
  await openRequest();
  gitlab.mergeRequest(path, 1).conflicts = true;
  expect(await reader().pull(repo, 1)).toMatchObject({ mergeable: "conflicting" });
});

test("close leaves one comment and closes, and a moved head or a finished request is left as it is", async () => {
  const headSha = await openRequest();
  const read = await reader().pull(repo, 1);
  const comment = { marker: "<!-- m -->", body: "Stopped. <!-- m -->" };
  expect(await reader().close(repo, { number: 1, headSha: "0".repeat(40) }, read, comment, "")).toEqual({ kind: "head_moved", headSha });
  expect(await reader().close(repo, { number: 1, headSha }, read, comment, "")).toMatchObject({ kind: "closed" });
  expect(gitlab.mergeRequest(path, 1).state).toBe("closed");
  expect(await reader().close(repo, { number: 1, headSha }, await reader().pull(repo, 1), comment, "")).toEqual({ kind: "already_closed" });
  expect(gitlab.notes).toHaveLength(1);
});

test("files: a path with a space reads, a missing file is null, and a missing project is an error rather than a missing file", async () => {
  const head = await reader().branchHead(repo, "main");
  expect(await reader().readFile(repo, "docs/a b.md", head)).toBe("spaced\n");
  expect(await reader().readFile(repo, "nope.md", head)).toBeNull();
  expect((await reader().treeFiles(repo, head)).files.map((f) => f.path)).toEqual(["README.md", "docs/a b.md"]);
  const gone = await reader().readFile(gitLabRepo("acme/gone") as RepoFullName, "README.md", head).catch((e: unknown) => e);
  expect(gone).toBeInstanceOf(GitLabError);
  expect((gone as GitLabError).noAccess).toBe(true);
  await expect(reader().branchHead(repo, "trunk")).rejects.toThrow("no trunk branch");
});

test("the default branch is the project's own, and a project with no commit is refused by name", async () => {
  const master = gitLabRepo("acme/old") as RepoFullName;
  gitlab.seedProject("acme/old", { "README.md": "x\n" }, { branch: "master" });
  expect(await reader().defaultBranch(repo)).toBe(MAIN_BRANCH);
  expect(await reader().defaultBranch(master)).toBe(BaseBranch.parse("master"));
  gitlab.projects.set("acme/old", { id: 99, role: 40, defaultBranch: "unborn" });
  await expect(reader().defaultBranch(master)).rejects.toThrow("no default branch: push a first commit");
});

test("what the factory does not do on GitLab throws and sends nothing", async () => {
  await expect(reader().merge(repo, { number: 1, headSha: "a".repeat(40) } as never, {} as never)).rejects.toBeInstanceOf(NotOnGitLab);
  expect(gitlab.calls).toEqual([]);
});

test("a clone gets a read-only token for its project that expires, and revoking deletes it", async () => {
  const now = new Date("2026-12-29T10:00:00Z");
  const access = await gitLabCloneAccess(client(), repo, now);
  expect(access.token).not.toBe(gitlab.token);
  expect(access.cloneUrl).toBe("https://gitlab.com/acme/widgets.git");
  expect(gitlab.deployTokens).toMatchObject([{ project: path, scopes: ["read_repository"], expiresAt: "2026-12-29T11:00:00.000Z" }]);
  await access.revoke();
  expect(gitlab.deployTokens).toEqual([]);
});

test("only projects the user maintains are listed, across pages, and access is checked per project", async () => {
  gitlab.seedProject("acme/readonly", { a: "a" }, { role: 30 });
  for (let i = 0; i < 101; i++) gitlab.projects.set(`bulk/p${i}`, { id: 9000 + i, role: 50, defaultBranch: "main" });
  const { repos, complete } = await maintainedProjects(client());
  const names: string[] = repos;
  expect(complete).toBe(true);
  expect(names).toHaveLength(102);
  expect(names[0]).toBe("gitlab:acme/widgets");
  expect(names).not.toContain("gitlab:acme/readonly");
  await checkProjectAccess(client(), repo);
  expect(await maintainedProject(client(), repo)).toBe(repo);
  expect(await maintainedProject(client(), gitLabRepo("acme/readonly") as RepoFullName)).toBeNull();
  expect(await maintainedProject(client(), gitLabRepo("acme/gone") as RepoFullName)).toBeNull();
  await expect(checkProjectAccess(client(), gitLabRepo("acme/readonly") as RepoFullName)).rejects.toMatchObject({ noAccess: true });
});

test("the token's own facts, and a refused token", async () => {
  expect(await tokenInfo(client())).toEqual({ user: { id: 7001, username: "kay" }, name: "Kirubel Factory", scopes: ["api"], expiresOn: "2027-06-30" });
  gitlab.revoked = true;
  await expect(tokenInfo(client())).rejects.toMatchObject({ status: 401, noAccess: true });
});

test("a redirect is an error, so the token never follows one", async () => {
  const moved = gitLabClient("glpat-x", { fetch: async (_url, init) => (expect(init.redirect).toBe("manual"), new Response("", { status: 301, headers: { location: "https://elsewhere.test" } })) });
  await expect(moved.send("GET", "/user")).rejects.toMatchObject({ status: 301 });
});

test("the local override applies only on a loopback address and off Render", async () => {
  const seen: string[] = [];
  const spy = async (url: string) => (seen.push(url), new Response("{}"));
  const url = "https://gitlab.com/api/v4/user";
  const local = { FACTORY_LOCAL_GITLAB_API_URL: "http://127.0.0.1:9", RENDER_USE_LOCAL_DEV: "true" };
  await gitLabFetch(local, spy)(url, {});
  await gitLabFetch({ ...local, FACTORY_LOCAL_GITLAB_API_URL: "http://evil.test" }, spy)(url, {});
  await gitLabFetch({ ...local, RENDER_USE_LOCAL_DEV: undefined }, spy)(url, {});
  expect(seen).toEqual(["http://127.0.0.1:9/api/v4/user", url, url]);
});
