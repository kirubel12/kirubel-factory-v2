"use server";

import { removeGitLabConnection, saveGitLabConnection } from "@factory/db";
import { GitLabError, NEEDED_SCOPE, type TokenInfo, tokenInfo } from "@factory/gitlab";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { clientFor } from "../../../../gitlab/client";
import { requireCan } from "../../../../principal";
import { db, sealingKey } from "../../../../services";

export type GitLabFormState = { kind: "idle" } | { kind: "connected"; username: string } | { kind: "error"; message: string; field?: "token" };

/** Checking the shape here saves a round trip to GitLab for a pasted typo. */
const TOKEN = /^glpat-[\w.-]{20,}$/;

const refused = (message: string): GitLabFormState => ({ kind: "error", message, field: "token" });

/** Nothing GitLab says reaches the page or the log with the token in it: neither its error nor ours carries the request's headers. */
async function check(token: string): Promise<TokenInfo | GitLabFormState> {
  try {
    const info = await tokenInfo(clientFor(token));
    if (info.scopes.includes(NEEDED_SCOPE)) return info;
    return refused(`This token has the scopes ${info.scopes.join(", ") || "none"}. The factory needs the ${NEEDED_SCOPE} scope to push branches and open merge requests.`);
  } catch (error) {
    if (error instanceof GitLabError && error.status === 401) return refused("GitLab refused this token. It may be expired, revoked or cut short. Create a new one and paste it here.");
    if (error instanceof GitLabError && error.status === 403) return refused(`GitLab did not let this token read its own account. Create one with the ${NEEDED_SCOPE} scope.`);
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "GitLab did not check the token", error: String(error) }));
    return { kind: "error", message: "GitLab did not answer, so nothing was saved. Try again in a minute." };
  }
}

export async function connectGitLab(_previous: GitLabFormState, form: FormData): Promise<GitLabFormState> {
  await requireCan("change_settings");
  const token = String(form.get("token") ?? "").trim();
  if (!token) return refused("Paste a GitLab personal access token.");
  if (!TOKEN.test(token)) return refused("A gitlab.com token starts with glpat-. Copy it again from GitLab.");
  const checked = await check(token);
  if ("kind" in checked) return checked;
  const { user, name, expiresOn } = checked;
  await saveGitLabConnection(db().db, sealingKey(), { token, username: user.username, userId: user.id, tokenName: name, expiresOn });
  revalidatePath("/setup/gitlab");
  revalidatePath("/repos");
  return { kind: "connected", username: user.username };
}

export async function disconnectGitLab(): Promise<void> {
  await requireCan("change_settings");
  await removeGitLabConnection(db().db);
  revalidatePath("/repos");
  redirect("/setup/gitlab");
}
