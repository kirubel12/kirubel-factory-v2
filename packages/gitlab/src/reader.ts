import { BaseBranch, clipText, type PrSnapshot, type RepoFullName, SNAPSHOT_LIMITS } from "@factory/core";
import { type CloseAnswer, type Fetch, GitSha, type PrReader, type PullRead, type RetryPolicy } from "@factory/github";
import { z } from "zod";
import { currentUser, type GitLabUser } from "./account";
import { gitLabClient, GitLabError, projectPath } from "./http";
import { openMergeRequestOf } from "./merge-requests";
import { branchAt } from "./push";

/** Something the factory does on GitHub and does not do on GitLab. */
export class NotOnGitLab extends Error {
  override readonly name = "NotOnGitLab";
  constructor(what: string) {
    super(`The factory does not ${what} on GitLab yet.`);
  }
}

/** Null while the project has no commit. */
const Project = z.object({ default_branch: BaseBranch.nullish() });
const Person = z.object({ username: z.string() });
const MergeRequest = z.object({
  iid: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["opened", "closed", "merged", "locked"]),
  draft: z.boolean(),
  sha: GitSha,
  target_branch: z.string(),
  author: Person,
  merge_user: Person.nullish(),
  merge_commit_sha: GitSha.nullish(),
  squash_commit_sha: GitSha.nullish(),
  has_conflicts: z.boolean(),
  detailed_merge_status: z.string().optional(),
  changes_count: z.string().nullish(),
});
type MergeRequest = z.infer<typeof MergeRequest>;
/** GitLab locks a merge request while it merges it. */
const STATE = { opened: "open", locked: "open", closed: "closed", merged: "merged" } as const;

const Diff = z.object({ old_path: z.string(), new_path: z.string(), new_file: z.boolean(), deleted_file: z.boolean(), renamed_file: z.boolean(), diff: z.string() });
const Commit = z.object({ parent_ids: z.array(z.string()), author_name: z.string() });
const TreeEntry = z.object({ id: z.string(), path: z.string(), type: z.string() });
const Note = z.object({ id: z.number().int().positive(), body: z.string(), author: z.object({ id: z.number() }) });

const DIFF_PAGES_MAX = 30;
const NOTE_PAGES_MAX = 10;
const TREE_PAGES_MAX = 100;

const label = (text: string) => clipText(text, SNAPSHOT_LIMITS.name) || "(unnamed)";
const statusOf = (diff: z.infer<typeof Diff>): NonNullable<PrSnapshot["files"][number]["status"]> => (diff.new_file ? "added" : diff.deleted_file ? "removed" : diff.renamed_file ? "renamed" : "modified");
const linesStarting = (diff: string, sign: string) => diff.split("\n").filter((line) => line.startsWith(sign)).length;

function pullOf(mr: MergeRequest): PullRead {
  const merged = mr.state === "merged";
  return {
    number: mr.iid,
    state: STATE[mr.state],
    draft: mr.draft,
    headSha: mr.sha,
    baseRef: label(mr.target_branch),
    author: label(mr.author.username),
    mergedSha: merged ? (mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha) : null,
    mergedBy: merged && mr.merge_user ? label(mr.merge_user.username) : null,
    // GitLab checks in the background and may leave that undone, so only a conflict it found counts; a later poll sees one it finds late.
    mergeable: mr.has_conflicts || mr.detailed_merge_status === "conflict" ? "conflicting" : "mergeable",
    changedFiles: mr.changes_count && /^\d+$/.test(mr.changes_count) ? Number(mr.changes_count) : null,
    baseBranch: mr.target_branch,
    title: mr.title,
  };
}

/** The factory's PrReader for gitlab.com. It reads no pipelines or approvals, and a person does every merge. */
export function gitLabReader(token: string, fetchFn: Fetch = fetch, retry?: RetryPolicy): PrReader {
  const counts = { gets: 0, posts: 0, requests: 0 };
  const counted: Fetch = (url, init) => {
    counts.requests++;
    if ((init.method ?? "GET") === "GET") counts.gets++;
    else if (init.method === "POST") counts.posts++;
    return fetchFn(url, init);
  };
  const client = gitLabClient(token, { fetch: counted, ...(retry ? { retry } : {}) });
  let user: Promise<GitLabUser> | undefined;
  const me = () => {
    user ??= currentUser(client);
    user.catch(() => (user = undefined));
    return user;
  };
  const mergeRequest = (repo: RepoFullName, number: number) => `${projectPath(repo)}/merge_requests/${number}`;
  const diffs = (repo: RepoFullName, number: number, pages: number) => client.list(`${mergeRequest(repo, number)}/diffs`, {}, Diff, pages);

  const upsertComment = async (repo: RepoFullName, number: number, marker: string, body: string) => {
    const notes = `${mergeRequest(repo, number)}/notes`;
    const { id } = await me();
    const { items } = await client.list(notes, { sort: "asc", order_by: "created_at" }, Note, NOTE_PAGES_MAX);
    const mine = items.find((note) => note.author.id === id && note.body.includes(marker));
    if (mine) await client.json("PUT", `${notes}/${mine.id}`, Note, { body });
    return mine ? { commentId: mine.id, action: "edited" as const } : { commentId: (await client.json("POST", notes, Note, { body })).id, action: "created" as const };
  };

  const unsupported = (what: string) => async (): Promise<never> => {
    throw new NotOnGitLab(what);
  };
  const issues = unsupported("read or write issues");
  const pipelines = unsupported("read pipelines");
  const reverts = unsupported("revert merge requests");

  return {
    pull: async (repo, number) => pullOf(await client.json("GET", mergeRequest(repo, number), MergeRequest)),
    async openPullOf(repo, branch) {
      const mr = await openMergeRequestOf(client, repo, branch);
      return mr ? { number: mr.iid, url: mr.web_url, state: "open", headSha: GitSha.parse(mr.sha), author: label(mr.author.username) } : null;
    },
    checks: async () => ({ kind: "read", value: { runs: [], runsTotal: 0, statuses: { totalCount: 0, statuses: [] } } }),
    requiredChecks: async () => ({ kind: "read", names: [] }),
    reviews: async () => [],
    async files(repo, number) {
      const { items } = await diffs(repo, number, 1);
      return items.slice(0, SNAPSHOT_LIMITS.files).flatMap((diff) => {
        const path = clipText(diff.new_path, SNAPSHOT_LIMITS.path);
        return path ? [{ path, status: statusOf(diff), additions: linesStarting(diff.diff, "+"), deletions: linesStarting(diff.diff, "-") }] : [];
      });
    },
    async allFiles(repo, number, maxPages = DIFF_PAGES_MAX) {
      const { items, complete } = await diffs(repo, number, Math.min(maxPages, DIFF_PAGES_MAX));
      return { paths: items.map((diff) => diff.new_path), complete };
    },
    upsertComment: (repo, number, marker, body) => upsertComment(repo, number, marker, body),
    /** GitLab's close takes no sha, as GitHub's does not: a push between `read` and the close still closes it. */
    async close(repo, pr, read, comment, _botLogin, hooks = {}): Promise<CloseAnswer> {
      if (read.state === "merged") return { kind: "already_merged" };
      if (read.state === "closed") return { kind: "already_closed" };
      if (read.headSha !== pr.headSha) return { kind: "head_moved", headSha: read.headSha };
      const { commentId } = await upsertComment(repo, pr.number, comment.marker, comment.body);
      await hooks.afterComment?.();
      const closed = await client.json("PUT", mergeRequest(repo, pr.number), MergeRequest.pick({ state: true }), { state_event: "close" });
      return closed.state === "merged" ? { kind: "already_merged" } : { kind: "closed", commentId };
    },
    async commit(repo, sha) {
      const commit = await client.json("GET", `${projectPath(repo)}/repository/commits/${sha}`, Commit);
      return { parents: commit.parent_ids, author: commit.author_name, byGitHub: false };
    },
    async defaultBranch(repo) {
      const { default_branch } = await client.json("GET", projectPath(repo), Project);
      if (!default_branch) throw new GitLabError(404, "GET", projectPath(repo), "the project has no default branch: push a first commit to it");
      return default_branch;
    },
    async branchHead(repo, branch) {
      const commit = await branchAt(client, repo, branch);
      if (!commit) throw new GitLabError(404, "GET", `${projectPath(repo)}/repository/branches/${branch}`, `the project has no ${branch} branch`);
      return commit.id;
    },
    async readFile(repo, path, ref) {
      try {
        return Buffer.from(await client.bytes(`${projectPath(repo)}/repository/files/${encodeURIComponent(path)}/raw?${new URLSearchParams({ ref })}`)).toString("utf8");
      } catch (error) {
        if (error instanceof GitLabError && error.status === 404 && /file not found/i.test(error.gitLabMessage)) return null;
        throw error;
      }
    },
    async blob(repo, sha, maxBytes) {
      GitSha.parse(sha);
      try {
        const bytes = await client.bytes(`${projectPath(repo)}/repository/blobs/${sha}/raw`);
        if (bytes.length > maxBytes) throw new Error(`blob ${sha} is larger than ${maxBytes} bytes`);
        return bytes;
      } catch (error) {
        if (error instanceof GitLabError && error.status === 404 && !error.noAccess) return null;
        throw error;
      }
    },
    async treeFiles(repo, sha) {
      const { items, complete } = await client.list(`${projectPath(repo)}/repository/tree`, { ref: sha, recursive: "true", pagination: "keyset" }, TreeEntry, TREE_PAGES_MAX);
      return { files: items.filter((entry) => entry.type === "blob").map(({ path, id }) => ({ path, sha: id })), truncated: !complete };
    },
    checkRunDetails: pipelines,
    annotations: pipelines,
    jobLogTail: pipelines,
    reviewComments: unsupported("read reviews"),
    merge: unsupported("merge"),
    revertTarget: reverts,
    revert: reverts,
    findRevert: reverts,
    issue: issues,
    repoRole: issues,
    upsertIssueComment: issues,
    filedIssues: issues,
    labelTimeline: issues,
    issueCommentsSince: issues,
    addLabels: issues,
    removeLabel: issues,
    createLabel: issues,
    setIssueState: issues,
    reads: () => ({ ...counts }),
  };
}
