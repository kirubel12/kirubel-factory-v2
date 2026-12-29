import type { RepoFullName } from "@factory/core";
import { ChangeSet, prBody, PrTarget, prTitle, type PullRequests, refusalOf, type Secret } from "@factory/github";
import { z } from "zod";
import { currentUser } from "./account";
import { type GitLabClient, GitLabError, projectPath } from "./http";
import { pushToGitLab } from "./push";
import { neutralizeForGitLab } from "./text";

const Listed = z.object({ iid: z.number().int().positive(), web_url: z.url(), sha: z.string().nullable(), source_project_id: z.number().nullable(), target_project_id: z.number(), author: z.object({ username: z.string() }) });

/** The open merge request from the project's own `source`. A fork may use the same branch name, so forks are left out. */
export async function openMergeRequestOf(client: GitLabClient, repo: RepoFullName, source: string, target?: string) {
  const query = { state: "opened", source_branch: source, ...(target ? { target_branch: target } : {}) };
  const { items } = await client.list(`${projectPath(repo)}/merge_requests`, query, Listed, 1);
  return items.find((mr) => mr.source_project_id === mr.target_project_id) ?? null;
}

export interface MergeRequestOptions {
  /** Values that must never reach GitLab. */
  secrets?: readonly Secret[];
  now?: () => Date;
}

/** Screenshots are not stored on GitLab: `evidence` is always null. */
export function mergeRequests(client: GitLabClient, { secrets = [], now = () => new Date() }: MergeRequestOptions = {}): PullRequests {
  return {
    async openOrUpdate(rawTarget, rawChanges, heads) {
      const target = PrTarget.parse(rawTarget);
      const changes = ChangeSet.parse(rawChanges);
      if (changes.baseSha !== target.base.sha) throw new Error(`The change set is against ${changes.baseSha}, but the merge request's base is ${target.base.sha}`);
      const refused = refusalOf(changes, [target.title, target.body], secrets, "gitlab");
      if (refused) return refused;
      const title = prTitle(target.title, neutralizeForGitLab);
      const pushed = await pushToGitLab(client, { repo: target.repo, baseSha: target.base.sha, branch: target.head.branch, title, changes, heads, user: await currentUser(client), now: now() });
      if (pushed.kind === "refused") return pushed;
      const mr = await findOrOpen(client, target, title);
      return { kind: "pr", number: mr.iid, url: mr.web_url, headSha: pushed.headSha, commit: pushed.commit, pr: mr.state, evidence: null };
    },
  };
}

const Opened = Listed.pick({ iid: true, web_url: true });

async function findOrOpen(client: GitLabClient, target: z.output<typeof PrTarget>, title: string) {
  const find = () => openMergeRequestOf(client, target.repo, target.head.branch, target.base.branch);
  const existing = await find();
  if (existing) return { ...existing, state: "existing" as const };
  try {
    const body = { source_branch: target.head.branch, target_branch: target.base.branch, title, description: prBody(target.body, "", neutralizeForGitLab) };
    return { ...(await client.json("POST", `${projectPath(target.repo)}/merge_requests`, Opened, body)), state: "opened" as const };
  } catch (error) {
    const raced = error instanceof GitLabError && [400, 409, 422].includes(error.status) ? await find() : null;
    if (raced) return { ...raced, state: "existing" as const };
    throw error;
  }
}
