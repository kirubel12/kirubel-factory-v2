import { HARNESSES, type LoginProviderId } from "@factory/core";
import type { LoginRow } from "@factory/db";
import { expect, mock, test } from "bun:test";
import * as navigation from "next/navigation";
import { renderToString } from "react-dom/server";

mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({ refresh() {} }) }));
const { ProviderCard } = await import("./harness-card");

const NOW = new Date("2026-12-29T12:00:00Z");
const waiting = (provider: LoginProviderId, codePasted: boolean): LoginRow => ({
  id: "00000000-0000-4000-8000-000000000001",
  provider,
  state: "waiting",
  url: "https://accounts.google.com/o/oauth2/auth?state=x",
  userCode: null,
  codePasted,
  expiresAt: new Date(NOW.getTime() + 60_000),
  error: null,
  sandboxId: "sbx-1",
  createdAt: NOW,
  updatedAt: NOW,
});
const card = (provider: LoginProviderId, login: LoginRow | null) => renderToString(<ProviderCard spec={HARNESSES[provider]} provider={provider} connection={null} login={login} now={NOW} />);

test("Antigravity offers the Google sign-in and no API key field, which the others keep", () => {
  const html = card("antigravity", null);
  expect(html).toContain("Google</button>");
  expect(html).not.toContain('data-credential-form="api_key"');
  expect(card("grok", null)).toContain('data-credential-form="api_key"');
});

test("a waiting Google sign-in asks for the code once, and a device sign-in never does", () => {
  expect(card("antigravity", waiting("antigravity", false))).toContain('data-login-code="wanted"');
  expect(card("antigravity", waiting("antigravity", true))).toContain('data-login-code="pasted"');
  expect(card("cursor", waiting("cursor", false))).not.toContain("data-login-code");
});
