import type { LoginProviderId } from "./harness";

export const LOGIN_STATES = ["starting", "waiting", "approved", "failed", "expired", "cancelled"] as const;
export type LoginState = (typeof LOGIN_STATES)[number];
export const OPEN_LOGIN_STATES = ["starting", "waiting"] as const satisfies readonly LoginState[];
export type OpenLoginState = (typeof OPEN_LOGIN_STATES)[number];

export const isOpenLoginState = (state: LoginState): state is OpenLoginState => OPEN_LOGIN_STATES.some((open) => open === state);

type LoginTimes = { state: LoginState; createdAt: Date; expiresAt: Date | null };

export const loginDeadline = (login: LoginTimes): Date =>
  login.expiresAt ? new Date(login.expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs) : new Date(login.createdAt.getTime() + LOGIN_TIMINGS.startingMs);

export const loginStateAt = (login: LoginTimes, now: Date): LoginState => {
  if (!isOpenLoginState(login.state) || now < loginDeadline(login)) return login.state;
  return login.expiresAt ? "expired" : "failed";
};

export const isLiveLogin = (login: LoginTimes, now: Date): boolean => isOpenLoginState(loginStateAt(login, now));

export interface LoginPrompt {
  url: string;
  userCode: string | null;
}

export type Login =
  | { state: "starting"; startedAt: Date }
  | ({ state: "waiting"; expiresAt: Date } & LoginPrompt)
  | { state: "approved" }
  | { state: "failed"; error: string }
  | { state: "expired"; error: string }
  | { state: "cancelled" };

export type LoginEvent =
  /** Everything the CLI printed so far, both streams: Grok prints its prompt on stderr. */
  | { kind: "output"; text: string; at: Date }
  | { kind: "exit"; code: number; loginFile: string | null; lastLine: string; at: Date }
  | { kind: "tick"; at: Date }
  | { kind: "cancelled" }
  | { kind: "crashed"; error: string };

const CREDS_ROOT = "/factory/creds";

export interface LoginSpec {
  command: string;
  loginFile: string;
  /** Where the CLI's stdin reads the code the person pasted, for a sign-in that asks for one back. */
  codeFile: string | null;
  linkLifetimeMs: number;
  prompt: (output: string) => LoginPrompt | null;
}

export type LoginCodeCheck = { kind: "ok"; code: string } | { kind: "refused"; reason: string };

const LOGIN_CODE_MAX = 2_048;

/** The code goes to a CLI's stdin as one line, so nothing that could end the line or reach a shell gets through. */
export function checkLoginCode(raw: string): LoginCodeCheck {
  const code = raw.trim();
  if (code.length === 0) return { kind: "refused", reason: "Paste the code first." };
  if (code.length > LOGIN_CODE_MAX || !/^[A-Za-z0-9/_.~%+=-]+$/.test(code)) return { kind: "refused", reason: "That is not a sign-in code. Copy the whole code from the sign-in page." };
  return { kind: "ok", code };
}

const minutes = (n: number) => n * 60_000;

const asRunner = (dir: string, env: string, cli: string, setup: string[] = []) =>
  [
    "set -e",
    `install -d -m 0755 ${CREDS_ROOT}`,
    `install -d -o runner -g runner -m 0700 ${dir}`,
    ...setup,
    `cd "$(getent passwd runner | cut -d: -f6)"`,
    `exec runuser -u runner -- env ${env} ${cli} </dev/null`,
  ].join("\n");

/** An exec has no stdin, so the CLI reads a FIFO that a waiting feeder fills once the whole code file has landed. */
const asRunnerWithCode = (dir: string, env: string, cli: string, codeFile: string) =>
  [
    "set -e",
    `install -d -m 0755 ${CREDS_ROOT}`,
    `install -d -o runner -g runner -m 0700 ${dir}`,
    `rm -f ${codeFile} ${codeFile}.fifo`,
    `mkfifo -m 0600 ${codeFile}.fifo`,
    `( exec 3>${codeFile}.fifo; until [ "$(tail -c 1 ${codeFile} 2>/dev/null | wc -l)" -eq 1 ]; do sleep 1; done; cat ${codeFile} >&3; rm -f ${codeFile} ) </dev/null >/dev/null 2>&1 &`,
    `cd "$(getent passwd runner | cut -d: -f6)"`,
    `exec runuser -u runner -- env ${env} ${cli} <${codeFile}.fifo`,
  ].join("\n");

const antigravityHome = `${CREDS_ROOT}/antigravity-login`;
const antigravityCode = `${CREDS_ROOT}/antigravity-code`;
const codexHome = `${CREDS_ROOT}/codex`;
const cursorConfig = `${CREDS_ROOT}/cursor`;
const grokAuth = `${CREDS_ROOT}/grok/auth.json`;

const firstMatch = (text: string, pattern: RegExp) => pattern.exec(text)?.[1] ?? null;

export const LOGIN_SPECS: Record<LoginProviderId, LoginSpec> = {
  codex: {
    command: asRunner(codexHome, `CODEX_HOME=${codexHome} NO_BROWSER=1`, "codex login --device-auth", [
      `printf 'cli_auth_credentials_store = "file"\\n' | runuser -u runner -- tee ${codexHome}/config.toml >/dev/null`,
    ]),
    loginFile: `${codexHome}/auth.json`,
    codeFile: null,
    linkLifetimeMs: minutes(15),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/auth\.openai\.com\/codex\/device\S*)/);
      const userCode = firstMatch(output, /^\s*([A-Z0-9]{4}-[A-Z0-9]{5})\s*$/m);
      return url && userCode ? { url, userCode } : null;
    },
  },
  cursor: {
    command: asRunner(cursorConfig, `XDG_CONFIG_HOME=${cursorConfig} NO_OPEN_BROWSER=1 AGENT_CLI_CREDENTIAL_STORE=file`, "agent login"),
    loginFile: `${cursorConfig}/cursor/auth.json`,
    codeFile: null,
    linkLifetimeMs: minutes(24),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/cursor\.com\/loginDeepControl\?\S+)/);
      return url ? { url, userCode: null } : null;
    },
  },
  grok: {
    command: asRunner(`${CREDS_ROOT}/grok`, `GROK_AUTH_PATH=${grokAuth} GROK_DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1`, "grok login --device-auth"),
    loginFile: grokAuth,
    codeFile: null,
    linkLifetimeMs: minutes(25),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/accounts\.x\.ai\/oauth2\/device\?\S+)/);
      const userCode = url ? new URL(url).searchParams.get("user_code") : null;
      return url && userCode ? { url, userCode } : null;
    },
  },
  /** `agy login` signs in too, but `agy acp`, which runs the turns, never reads the file it writes. */
  antigravity: {
    command: asRunnerWithCode(antigravityHome, `HOME=${antigravityHome} AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true AGY_CLI_DISABLE_AUTO_UPDATE=true`, "agy acp --login", antigravityCode),
    loginFile: `${antigravityHome}/.gemini/antigravity-cli/antigravity-oauth-token`,
    codeFile: antigravityCode,
    linkLifetimeMs: minutes(15),
    prompt(output) {
      const url = firstMatch(output, /(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?\S+)\s+Then paste the authorization code/);
      return url ? { url, userCode: null } : null;
    },
  },
};

export const LOGIN_TIMINGS = {
  promptWithinMs: 60_000,
  startingMs: 10 * 60_000,
  exitGraceMs: 60_000,
  expiredExitWindowMs: 120_000,
} as const;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const stripAnsi = (text: string): string => text.replace(ANSI, "");

export const loginPrompt = (provider: LoginProviderId, output: string): LoginPrompt | null => LOGIN_SPECS[provider].prompt(stripAnsi(output));

const TOKENISH = /[A-Za-z0-9_\-+/=.]{32,}/g;

export const scrubLine = (line: string): string => stripAnsi(line).replace(TOKENISH, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 300);

export const lastLineOf = (output: string): string =>
  stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? "";

export function stepLogin(provider: LoginProviderId, login: Login, event: LoginEvent): Login {
  if (login.state !== "starting" && login.state !== "waiting") return login;
  if (event.kind === "cancelled") return { state: "cancelled" };
  if (event.kind === "crashed") return { state: "failed", error: scrubLine(event.error) };
  if (event.kind === "output") {
    if (login.state !== "starting") return login;
    const prompt = loginPrompt(provider, event.text);
    return prompt ? { state: "waiting", ...prompt, expiresAt: new Date(event.at.getTime() + LOGIN_SPECS[provider].linkLifetimeMs) } : login;
  }
  if (event.kind === "tick") {
    if (login.state === "starting") return event.at.getTime() - login.startedAt.getTime() >= LOGIN_TIMINGS.promptWithinMs ? { state: "failed", error: "The sign-in printed no link." } : login;
    return event.at.getTime() >= login.expiresAt.getTime() + LOGIN_TIMINGS.exitGraceMs ? { state: "expired", error: "The sign-in link expired." } : login;
  }
  if (login.state === "starting") return { state: "failed", error: scrubLine(event.lastLine) || `The sign-in exited ${event.code} before it printed a link.` };
  if (event.code === 0) return event.loginFile ? { state: "approved" } : { state: "failed", error: "The sign-in finished but wrote no login file." };
  if (event.at.getTime() >= login.expiresAt.getTime() - LOGIN_TIMINGS.expiredExitWindowMs) return { state: "expired", error: scrubLine(event.lastLine) || "The sign-in link expired." };
  return { state: "failed", error: scrubLine(event.lastLine) || `The sign-in exited ${event.code}.` };
}

export const loginSandboxName = (provider: LoginProviderId, loginId: string): string => `login_${provider}_${loginId}`;

export const connectLoginKey = (loginId: string): string => `connectLogin:${loginId}`;
