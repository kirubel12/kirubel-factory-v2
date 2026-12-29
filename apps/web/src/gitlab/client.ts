import { gitLabToken } from "@factory/db";
import { type GitLabClient, gitLabClient, gitLabFetch } from "@factory/gitlab";
import { RATE_LIMIT_RETRY } from "@factory/github";
import { db, sealingKey } from "../services";

const NO_RATE_LIMIT_WAIT = { ...RATE_LIMIT_RETRY, attempts: 1 };

/** GitLab as the dashboard calls it with a token: no request waits out a rate limit. */
export const clientFor = (token: string): GitLabClient => gitLabClient(token, { fetch: gitLabFetch(process.env), retry: NO_RATE_LIMIT_WAIT });

/** The connected GitLab account, or null when none is. */
export async function storedGitLab(): Promise<GitLabClient | null> {
  const token = await gitLabToken(db().db, sealingKey());
  return token ? clientFor(token) : null;
}
