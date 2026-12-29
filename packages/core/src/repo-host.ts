import { RepoFullName } from "./ids";
import type { RepoPolicy } from "./repo-policy";

export const REPO_HOSTS = ["github", "gitlab"] as const;
export type RepoHost = (typeof REPO_HOSTS)[number];

const GITLAB_PREFIX = "gitlab:";

export const hostOf = (repo: string): RepoHost => (repo.startsWith(GITLAB_PREFIX) ? "gitlab" : "github");

export const HOST_LABEL: Record<RepoHost, string> = { github: "GitHub", gitlab: "GitLab" };
export const hostLabel = (repo: string): string => HOST_LABEL[hostOf(repo)];

/** The path the repo's host knows it by: `owner/name` on GitHub, `group/subgroup/project` on GitLab. */
export const pathOnHost = (repo: RepoFullName): string => (hostOf(repo) === "gitlab" ? repo.slice(GITLAB_PREFIX.length) : repo);

/** Null for a path the factory cannot store, such as one past the length limit. */
export function gitLabRepo(path: string): RepoFullName | null {
  const parsed = RepoFullName.safeParse(`${GITLAB_PREFIX}${path}`);
  return parsed.success ? parsed.data : null;
}

export const pullUrlOf = (repo: RepoFullName, number: number): string =>
  hostOf(repo) === "gitlab" ? `https://gitlab.com/${pathOnHost(repo)}/-/merge_requests/${number}` : `https://github.com/${repo}/pull/${number}`;

const NOT_CONNECTED: Record<RepoHost, string> = { github: "no GitHub App is set up", gitlab: "GitLab is not connected" };
export const notConnectedText = (repo: string): string => NOT_CONNECTED[hostOf(repo)];

const HOST_EGRESS: Record<RepoHost, readonly string[]> = { github: [], gitlab: ["gitlab.com"] };
/** The hosts a sandbox needs for this repo on top of the ones every job sandbox reaches. */
export const repoEgress = (repo: string): readonly string[] => HOST_EGRESS[hostOf(repo)];

export const GITLAB_AUTONOMY_REASON = "The factory cannot merge on GitLab yet, so you review and merge each merge request there. Autonomy stays Off.";

/** The autonomy a newly added repo starts with. The factory never merges on GitLab, so there it is off. */
export const initialAutonomy = (repo: string): RepoPolicy["autonomy"] => (hostOf(repo) === "gitlab" ? "off" : "auto");

export const autonomyProblem = (repo: string, autonomy: RepoPolicy["autonomy"]): string | null => (hostOf(repo) === "gitlab" && autonomy !== "off" ? GITLAB_AUTONOMY_REASON : null);
