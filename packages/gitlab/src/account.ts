import { gitLabRepo, type RepoFullName } from "@factory/core";
import { z } from "zod";
import { type GitLabClient, GitLabError, projectPath } from "./http";

const User = z.object({ id: z.number().int().positive(), username: z.string().min(1) });
export type GitLabUser = z.infer<typeof User>;
const Token = z.object({ name: z.string(), scopes: z.array(z.string()), expires_at: z.string().nullable() });

export const currentUser = (client: GitLabClient): Promise<GitLabUser> => client.json("GET", "/user", User);

export const NEEDED_SCOPE = "api";

export interface TokenInfo {
  user: GitLabUser;
  name: string;
  scopes: string[];
  /** A date such as `2027-01-31`, or null for a token that does not expire. */
  expiresOn: string | null;
}

export async function tokenInfo(client: GitLabClient): Promise<TokenInfo> {
  const [token, user] = await Promise.all([client.json("GET", "/personal_access_tokens/self", Token), currentUser(client)]);
  return { user, name: token.name, scopes: token.scopes, expiresOn: token.expires_at?.slice(0, 10) ?? null };
}

const Project = z.object({ path_with_namespace: z.string() });
const projectOf = ({ path_with_namespace }: z.infer<typeof Project>) => gitLabRepo(path_with_namespace);
/** The factory makes a deploy token for each clone, which takes a Maintainer. */
const MAINTAINER = "40";
const PROJECT_PAGES_MAX = 10;

export interface MaintainedProjects {
  repos: RepoFullName[];
  /** False when the user maintains more projects than the factory lists. */
  complete: boolean;
}

/** The projects the token's user maintains, sorted by name. One whose path is too long to store is left out. */
export async function maintainedProjects(client: GitLabClient): Promise<MaintainedProjects> {
  const query = { membership: "true", min_access_level: MAINTAINER, archived: "false", simple: "true", order_by: "id", sort: "asc" };
  const { items, complete } = await client.list("/projects", query, Project, PROJECT_PAGES_MAX);
  const repos = items.flatMap((project) => projectOf(project) ?? []);
  return { repos: repos.sort((a, b) => a.localeCompare(b)), complete };
}

/** Throws a GitLabError with `noAccess` unless the token may make deploy tokens on the project, which every clone needs. */
export const checkProjectAccess = async (client: GitLabClient, repo: RepoFullName): Promise<void> => client.send("GET", `${projectPath(repo)}/deploy_tokens?per_page=1`);

/** The project under GitLab's own spelling of its path, or null when the token cannot reach or does not maintain it. */
export async function maintainedProject(client: GitLabClient, repo: RepoFullName): Promise<RepoFullName | null> {
  try {
    await checkProjectAccess(client, repo);
    return projectOf(await client.json("GET", `${projectPath(repo)}?simple=true`, Project));
  } catch (error) {
    if (error instanceof GitLabError && error.noAccess) return null;
    throw error;
  }
}
