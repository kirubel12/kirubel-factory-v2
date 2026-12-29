import { hostOf, type RepoFullName, type RepoHost } from "@factory/core";
import { maintainedProject, maintainedProjects } from "@factory/gitlab";
import { storedApp } from "../../../github/app";
import { storedGitLab } from "../../../gitlab/client";

/** `private` is null where the host's list does not say. */
export type ListedRepo = { fullName: RepoFullName; private: boolean | null };
type Unanswered = { kind: "not_connected" } | { kind: "unreachable"; error: string };
/** `complete`: false when the host has more repositories than the factory lists. */
export type HostReach = Unanswered | { kind: "listed"; repos: ListedRepo[]; complete: boolean };
export type Reach = Record<RepoHost, HostReach>;

const LIST: Record<RepoHost, () => Promise<HostReach>> = {
  async github() {
    const app = await storedApp();
    return app ? { kind: "listed", repos: await app.installationRepos(), complete: true } : { kind: "not_connected" };
  },
  async gitlab() {
    const client = await storedGitLab();
    if (!client) return { kind: "not_connected" };
    const { repos, complete } = await maintainedProjects(client);
    return { kind: "listed", repos: repos.map((fullName) => ({ fullName, private: null })), complete };
  },
};

const unreachable = (error: unknown): Unanswered => ({ kind: "unreachable", error: error instanceof Error ? error.message : String(error) });

/** Each host on its own, so one that is down or not set up never hides the other. */
export async function reachableRepos(): Promise<Reach> {
  const [github, gitlab] = await Promise.all([LIST.github().catch(unreachable), LIST.gitlab().catch(unreachable)]);
  return { github, gitlab };
}

export type RepoReach = Unanswered | { kind: "reached"; repo: RepoFullName } | { kind: "not_reachable" };

const FIND: Record<RepoHost, (repo: RepoFullName) => Promise<RepoReach>> = {
  async github(repo) {
    const reach = await LIST.github();
    if (reach.kind !== "listed") return reach;
    const found = reach.repos.find((candidate) => sameRepo(candidate.fullName, repo));
    return found ? { kind: "reached", repo: found.fullName } : { kind: "not_reachable" };
  },
  async gitlab(repo) {
    const client = await storedGitLab();
    if (!client) return { kind: "not_connected" };
    const found = await maintainedProject(client, repo);
    return found ? { kind: "reached", repo: found } : { kind: "not_reachable" };
  },
};

/** The host's live answer on one repo, under the host's own spelling of its name. */
export const reachRepo = (repo: RepoFullName): Promise<RepoReach> => FIND[hostOf(repo)](repo).catch(unreachable);

/** Both hosts match repo names without case. */
export const sameRepo = (a: RepoFullName, b: RepoFullName) => a.toLowerCase() === b.toLowerCase();
