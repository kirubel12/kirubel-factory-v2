import { pathOnHost, type RepoFullName } from "@factory/core";
import { z } from "zod";
import { GITLAB_ORIGIN, type GitLabClient, projectPath } from "./http";

const DeployToken = z.object({ id: z.number().int().positive(), username: z.string().min(1), token: z.string().min(1) });
/** A clone revokes its token when it ends. This bounds one whose run died first. */
const LIFETIME_MS = 60 * 60_000;

export interface GitLabCloneAccess {
  cloneUrl: string;
  username: string;
  token: string;
  revoke(): Promise<void>;
}

/** A read-only token for this one project, so a sandbox never holds the personal token, which can write to every project its user can. */
export async function gitLabCloneAccess(client: GitLabClient, repo: RepoFullName, now: Date): Promise<GitLabCloneAccess> {
  const tokens = `${projectPath(repo)}/deploy_tokens`;
  const body = { name: "Kirubel Factory clone", scopes: ["read_repository"], expires_at: new Date(now.getTime() + LIFETIME_MS).toISOString() };
  const { id, username, token } = await client.json("POST", tokens, DeployToken, body);
  return { cloneUrl: `${GITLAB_ORIGIN}/${pathOnHost(repo)}.git`, username, token, revoke: () => client.send("DELETE", `${tokens}/${id}`) };
}
