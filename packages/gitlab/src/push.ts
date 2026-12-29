import type { RepoFullName } from "@factory/core";
import { type BranchHeads, type ChangeSet, changeSetDigest, DIGEST_TRAILER, GitSha, type PushResult, trailerOf } from "@factory/github";
import { z } from "zod";
import type { GitLabUser } from "./account";
import { commitBody, DIRECTORY, ObjectStore, type TreeItem, treeWith } from "./git-objects";
import { type GitLabClient, GitLabError, projectPath } from "./http";
import { movePushedBranch } from "./receive-pack";

const Branch = z.object({ commit: z.object({ id: GitSha, message: z.string() }) });
const Entry = z.object({ id: GitSha, name: z.string().min(1), mode: z.string().regex(/^\d{6}$/) });
/** 10,000 entries in one directory. */
const DIRECTORY_PAGES_MAX = 100;

export interface GitLabPush {
  repo: RepoFullName;
  baseSha: string;
  branch: string;
  title: string;
  changes: ChangeSet;
  heads: BranchHeads;
  user: GitLabUser;
  now: Date;
}

export async function branchAt(client: GitLabClient, repo: RepoFullName, branch: string) {
  try {
    return (await client.json("GET", `${projectPath(repo)}/repository/branches/${encodeURIComponent(branch)}`, Branch)).commit;
  } catch (error) {
    if (error instanceof GitLabError && error.status === 404 && /branch not found/i.test(error.gitLabMessage)) return null;
    throw error;
  }
}

async function directory(client: GitLabClient, repo: RepoFullName, sha: string, path: string): Promise<TreeItem[]> {
  const { items, complete } = await client.list(`${projectPath(repo)}/repository/tree`, { ref: sha, pagination: "keyset", ...(path ? { path } : {}) }, Entry, DIRECTORY_PAGES_MAX);
  if (!complete) throw new Error(`${path || "The repository's root"} holds more entries than the factory reads, so it cannot rebuild that directory`);
  return items.map(({ id, name, mode }) => ({ id, name, mode: mode === `0${DIRECTORY}` ? DIRECTORY : mode }));
}

const authorOf = ({ id, username }: GitLabUser) => ({ name: "Kirubel Factory", email: `${id}-${username}@users.noreply.gitlab.com` });

/**
 * GitLab's commits API makes a commit and moves the branch in one call, so a crash in between would leave a head the
 * factory cannot tell from a stranger's. Building the commit here gives its sha first: it is recorded, and only then does
 * the branch move, from exactly the head this read. It also allows the two parents a merge of main needs.
 */
export async function pushToGitLab(client: GitLabClient, input: GitLabPush): Promise<PushResult> {
  const { repo, branch, baseSha, changes, heads } = input;
  const head = await branchAt(client, repo, branch);
  const known = new Set([baseSha, ...heads.bases, ...heads.baseOfOwned.keys()]);
  if (head && !known.has(head.id)) return { kind: "refused", reason: "head_unknown", detail: `refs/heads/${branch} points at ${head.id}, which this factory did not record` };
  const digest = changeSetDigest(changes);
  if (head && heads.baseOfOwned.has(head.id) && trailerOf(head.message) === digest) return { kind: "pushed", headSha: head.id, commit: "unchanged" };

  const builtOn = head ? heads.baseOfOwned.get(head.id) : undefined;
  const parents = !head ? [baseSha] : builtOn !== undefined && builtOn !== baseSha ? [head.id, baseSha] : [head.id];
  const store = new ObjectStore();
  const tree = await treeWith(changes, (path) => directory(client, repo, baseSha, path), store);
  const commit = store.add("commit", commitBody({ tree, parents, author: authorOf(input.user), at: input.now, message: `${input.title}\n\n${DIGEST_TRAILER}: ${digest}\n` }));
  await heads.record(commit);
  await movePushedBranch(client, repo, { branch, from: head?.id ?? null, to: commit, pack: store.pack() });
  return { kind: "pushed", headSha: commit, commit: "created" };
}
