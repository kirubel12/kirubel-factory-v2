import { baseSnapshotPhase, type HealthReadings, type HookReading, isLoginProviderId, loginStateAt, type Source, type SourceReading } from "@factory/core";
import { connectedSources, deliveriesBySource, gitLabConnectionInfo, latestLogins, listConnections, listRepos, newestBaseSnapshotOverview, type Queryable, readHeartbeats, storedGitHubApp, warmSnapshotOverviews } from "@factory/db";
import { authConfig } from "./auth";
import { storedApp } from "./github/app";
import { readHookState } from "./github/hook-state";
import { db } from "./services";

/** A factory that works on GitLab alone expects nothing from GitHub. */
async function usesGitHub(q: Queryable): Promise<boolean> {
  const [app, gitLab] = await Promise.all([storedGitHubApp(q), gitLabConnectionInfo(q)]);
  return app !== null || gitLab === null;
}

async function sourcesWithReceiver(q: Queryable, gitHub: boolean): Promise<Source[]> {
  return [...(gitHub ? (["github"] as const) : []), ...(await connectedSources(q))];
}
const HOOK_WAIT_MS = 3_000;

async function askHook(signal: AbortSignal): Promise<HookReading> {
  try {
    const app = await storedApp();
    if (!app) return "no_app";
    return (await readHookState(app, new URL(authConfig(process.env).baseURL).origin, signal)).kind;
  } catch {
    return "unknown";
  }
}

async function hookReading(): Promise<HookReading> {
  const giveUp = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<HookReading>((resolve) => {
    timer = setTimeout(() => {
      giveUp.abort();
      resolve("unknown");
    }, HOOK_WAIT_MS);
  });
  try {
    return await Promise.race([askHook(giveUp.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function healthReadings(now: Date, { askGitHub }: { askGitHub: boolean }): Promise<HealthReadings> {
  const q = db().db;
  const gitHub = await usesGitHub(q);
  const [deliveries, receivers, connections, logins, beats, base, repos, hook] = await Promise.all([
    deliveriesBySource(q, now),
    sourcesWithReceiver(q, gitHub),
    listConnections(q),
    latestLogins(q),
    readHeartbeats(q),
    newestBaseSnapshotOverview(q),
    listRepos(q),
    askGitHub && gitHub ? hookReading() : ("not_asked" as const),
  ]);
  const enabled = new Set<string>(repos.filter((repo) => repo.enabled).map((repo) => repo.fullName));
  const warm = (await warmSnapshotOverviews(q, base?.newest ?? null)).filter((overview) => enabled.has(overview.repo));
  const delivered: SourceReading[] = deliveries.map(({ source, last, lastDay }) => ({ source, last: { at: last.at, event: last.event, verdict: last.verdict }, lastDay }));
  const quiet: SourceReading[] = receivers.filter((source) => !delivered.some((d) => d.source === source)).map((source) => ({ source, last: null, lastDay: 0 }));
  const loginOf = new Map(logins.map((login) => [login.provider, loginStateAt(login, now)]));
  return {
    sources: [...delivered, ...quiet],
    hook,
    connections: connections.map((c) => ({ provider: c.provider, method: c.method, updatedAt: c.updatedAt, login: isLoginProviderId(c.provider) ? (loginOf.get(c.provider) ?? null) : null })),
    serverKey: Boolean(process.env.ANTHROPIC_API_KEY),
    tick: beats.tick,
    cron: beats.cron,
    sweep: beats.sweep,
    base: baseSnapshotPhase(base?.state ?? null),
    warm: warm.map((w) => ({ repo: w.repo, ready: w.ready !== null, newest: w.newest.status, state: w.state })),
  };
}
