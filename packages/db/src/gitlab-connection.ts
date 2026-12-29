import { eq, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { gitlabConnection } from "./schema";
import { needsReseal, type SealingKeys, seal, unseal } from "./sealed";

const PURPOSE = "gitlab_connection.token";

export interface GitLabConnectionInfo {
  username: string;
  userId: number;
  tokenName: string;
  /** A date such as `2027-01-31`, or null for a token that does not expire. */
  expiresOn: string | null;
  updatedAt: Date;
}

/** Saves the factory's one GitLab connection, in place of the one before it. */
export async function saveGitLabConnection(db: Queryable, keys: SealingKeys, connection: Omit<GitLabConnectionInfo, "updatedAt"> & { token: string }): Promise<void> {
  const { token, ...facts } = connection;
  const values = { ...facts, token: seal(keys, PURPOSE, token) };
  await db.insert(gitlabConnection).values(values).onConflictDoUpdate({ target: gitlabConnection.singleton, set: { ...values, updatedAt: sql`now()` } });
}

export async function gitLabConnectionInfo(db: Queryable): Promise<GitLabConnectionInfo | null> {
  const { username, userId, tokenName, expiresOn, updatedAt } = gitlabConnection;
  const [row] = await db.select({ username, userId, tokenName, expiresOn, updatedAt }).from(gitlabConnection);
  return row ?? null;
}

export async function gitLabToken(db: Queryable, keys: SealingKeys): Promise<string | null> {
  const [row] = await db.select({ token: gitlabConnection.token }).from(gitlabConnection);
  return row ? unseal(keys, PURPOSE, row.token) : null;
}

/** Forgets the token. It stays valid in GitLab until its owner revokes it there. */
export async function removeGitLabConnection(db: Queryable): Promise<boolean> {
  return (await db.delete(gitlabConnection).returning({ singleton: gitlabConnection.singleton })).length > 0;
}

export async function resealGitLabConnection(db: Queryable, keys: SealingKeys): Promise<"resealed" | "current" | "none"> {
  const [row] = await db.select({ token: gitlabConnection.token }).from(gitlabConnection);
  if (!row) return "none";
  if (!needsReseal(keys, row.token)) return "current";
  const updated = await db
    .update(gitlabConnection)
    .set({ token: seal(keys, PURPOSE, unseal(keys, PURPOSE, row.token)) })
    .where(eq(gitlabConnection.token, row.token))
    .returning({ singleton: gitlabConnection.singleton });
  if (updated.length !== 1) throw new Error("gitlab_connection.token changed while it was being re-sealed; run reseal again");
  return "resealed";
}
