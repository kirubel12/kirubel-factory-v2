"use client";

import { useId } from "react";
import { FormError } from "@/components/form-error";
import { fieldError, useFormAction } from "@/components/kit/use-form-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { submitLoginCode } from "../../app/(dashboard)/settings/harnesses/actions";

export function PasteCodeForm({ login, pasted }: { login: string; pasted: boolean }) {
  const { state, pending, form } = useFormAction(submitLoginCode, { error: null }, fieldError);
  const id = useId();
  const errorId = useId();
  if (pasted) {
    return (
      <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground" data-login-code="pasted">
        <Spinner />
        Finishing the sign-in…
      </span>
    );
  }
  return (
    <form {...form} className="flex flex-col gap-2" data-login-code="wanted">
      <input type="hidden" name="login" value={login} />
      <label className="text-sm font-medium" htmlFor={id}>
        Code
      </label>
      <div className="flex gap-2">
        <Input id={id} name="code" type="text" required autoComplete="off" spellCheck={false} aria-invalid={state.error ? true : undefined} aria-describedby={state.error ? errorId : undefined} className="font-mono" />
        <Button type="submit" variant="outline" disabled={pending} className="shrink-0">
          {pending ? <Spinner /> : null}
          Finish sign-in
        </Button>
      </div>
      {state.error ? (
        <FormError id={errorId} className="text-xs">
          {state.error}
        </FormError>
      ) : null}
    </form>
  );
}
