import { gitLabConnectionInfo, type GitLabConnectionInfo } from "@factory/db";
import Link from "next/link";
import { ConfirmButton } from "@/components/kit/confirm-button";
import { GitLabForm } from "@/components/setup/gitlab-form";
import { Page } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { requireCan } from "../../../../principal";
import { db } from "../../../../services";
import { pageTitle } from "@/lib/page-title";
import { disconnectGitLab } from "./actions";
import { expiryOf } from "./expiry";

export const metadata = pageTitle("GitLab", "Setup");

export const dynamic = "force-dynamic";

const TOKEN_PAGE = "https://gitlab.com/-/user_settings/personal_access_tokens?name=Kirubel+Factory&scopes=api";

function Connected({ connection }: { connection: GitLabConnectionInfo }) {
  const expiry = expiryOf(connection.expiresOn, new Date());
  return (
    <section aria-label="Connected account" className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm">
      <div className="flex min-w-0 flex-1 basis-60 flex-col gap-0.5">
        <p data-gitlab-user>
          Connected as <span className="font-medium">@{connection.username}</span>. <Link href="/repos" className="underline underline-offset-4">Add a project</Link>.
        </p>
        <p className={expiry.due ? "text-pretty text-warning-foreground text-xs" : "text-pretty text-muted-foreground text-xs"} data-gitlab-expiry>
          Token {connection.tokenName}. {expiry.text}
        </p>
      </div>
      <ConfirmButton
        action={disconnectGitLab}
        fields={{}}
        title="Disconnect GitLab?"
        body="The stored token is deleted, and jobs on GitLab projects stop until you connect again. To end the token itself, revoke it in GitLab."
        confirm="Disconnect"
        variant="destructive-outline"
        size="sm"
      >
        Disconnect
      </ConfirmButton>
    </section>
  );
}

export default async function GitLabSetup() {
  await requireCan("change_settings");
  const connection = await gitLabConnectionInfo(db().db);
  return (
    <Page
      parent={{ href: "/setup", label: "Setup" }}
      width="2xl"
      crumb="GitLab"
      actions={
        <Badge variant={connection ? "success" : "outline"} data-gitlab-state={connection ? "connected" : "none"}>
          {connection ? "Connected" : "Not connected"}
        </Badge>
      }
    >
      <h1 className="sr-only">GitLab</h1>
      <p className="text-pretty text-muted-foreground text-sm">
        The factory clones your gitlab.com projects, pushes a branch for each job and opens a merge request. You review and merge it in GitLab. It works with or without a GitHub App.
      </p>
      {connection ? <Connected connection={connection} /> : null}
      <GitLabForm saved={connection !== null} tokenPage={TOKEN_PAGE} />
      <section className="flex flex-col gap-2 text-sm">
        <h2 className="font-medium">What the token is used for</h2>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-pretty text-muted-foreground">
          <li>It acts as your GitLab user, so merge requests show you as their author.</li>
          <li>It is encrypted, never shown again and never given to an agent. Each clone uses its own read-only token for one project, which is deleted after the clone.</li>
          <li>Making those needs the Maintainer role, so only projects you maintain are listed.</li>
          <li>The factory never pushes a change to .gitlab-ci.yml or to files under .gitlab.</li>
        </ul>
      </section>
    </Page>
  );
}
