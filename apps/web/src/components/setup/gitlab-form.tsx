"use client";

import { useRef } from "react";
import { refusalProps, useFocusRefused } from "@/components/kit/field-refusal";
import { kindError, useFormAction } from "@/components/kit/use-form-action";
import { rowError, SaveRow } from "@/components/setup/save-row";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { connectGitLab, type GitLabFormState } from "../../app/(dashboard)/setup/gitlab/actions";

export function GitLabForm({ saved, tokenPage }: { saved: boolean; tokenPage: string }) {
  const { state, pending, form } = useFormAction<GitLabFormState>(connectGitLab, { kind: "idle" }, kindError);
  const formRef = useRef<HTMLFormElement>(null);
  useFocusRefused(formRef, state);
  return (
    <section className="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs/5">
      <form ref={formRef} {...form} aria-label="GitLab connection" className="flex flex-col">
        <div className="flex w-full flex-col gap-5 p-4">
          <Field>
            <FieldLabel htmlFor="token">Personal access token</FieldLabel>
            <Input id="token" {...refusalProps(state, "token", "gitlab-error")} name="token" type="password" autoComplete="off" required placeholder={saved ? "Stored. Paste a new token to replace it." : "glpat-…"} />
            <FieldDescription>
              <a href={tokenPage} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                Create one in GitLab
              </a>{" "}
              with the api scope, then paste it here.
            </FieldDescription>
          </Field>
        </div>
        <SaveRow pending={pending} errorId="gitlab-error" error={rowError(state)} status={state.kind === "connected" ? `Connected as @${state.username}.` : null} label={saved ? "Replace token" : "Connect GitLab"} />
      </form>
    </section>
  );
}
