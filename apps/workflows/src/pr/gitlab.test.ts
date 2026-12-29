import { gitLabRepo, type RepoFullName, type RepoHost, type RunStatus, SandboxGroupId, type TaskName, type TaskStarter } from "@factory/core";
import { claimJob, createDatabase, type Database, gitLabToken, llmTurnToken, readStream, saveGitLabConnection, schema, sealingKeysFrom, seedRepo, unsealRepoSecrets } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { type DriverBundle, loadDriverBundle } from "@factory/driver/host";
import { baseProvision, type SandboxApi, SandboxClient } from "@factory/sandbox";
import { describeDb, FAKE_ACP_AGENT, FakeGitLab, freshDatabase, LocalSandboxApi, NO_LIMIT, started, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { seedReadyBaseSnapshot } from "../dev/seed-base-snapshot";
import { advanceJob } from "../job/advance-job";
import { noJobCrash } from "../job/crash";
import type { JobDeps } from "../job/deps";
import { syncRepo } from "../repo/sync-repo";
import { cloneSource, connectionStore, hostReaderOf, pullRequestsOf } from "../services";
import { sourceLinks } from "../sources/links";
import { jobPolicy } from "../turn/connection";
import { noCrash } from "../turn/crash";
import type { TurnDeps, WorkspaceSource } from "../turn/deps";
import { runTurn } from "../turn/run-turn";
import { openPr, OpenPrInput, type PrDeps } from "./open-pr";

const ENV_KEY = "k".repeat(32);
const KEYS = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: ENV_KEY });
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = `${REPO_ROOT}packages/testing/fixtures/acp/claude-0.110.1-turn.acp.jsonl`;
const GROUP = SandboxGroupId.parse("sbg-local000000000000000");
const PATH = "acme/tools/widgets";
const REPO = gitLabRepo(PATH) as RepoFullName;
const TIMEOUT = 60_000;
const attempt = { runId: "trn-pr", last: false };

describeDb("a GitLab job, from its clone to its merge, with no GitHub App set up", () => {
  let database: TestDatabase;
  let pg: Database;
  let api: LocalSandboxApi;
  let bundle: DriverBundle;
  let gitlab: FakeGitLab;
  let env: Record<string, string>;

  beforeAll(async () => {
    const dist = `${process.env.TMPDIR ?? "/tmp"}/gitlab-dist-${process.pid}`;
    const build = Bun.spawnSync(["bun", `${REPO_ROOT}packages/driver/scripts/build.ts`, dist], { stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    bundle = loadDriverBundle(dist);
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 8);
    await seedRepo(pg.db, REPO);
    api = new LocalSandboxApi();
    mkdirSync(`${api.root}/workspace`, { recursive: true });
    await seedReadyBaseSnapshot(pg, baseProvision().hash, GROUP, "snp-local");
  });
  afterAll(async () => {
    api?.dispose();
    await pg?.end();
    await database?.drop();
  });
  beforeEach(async () => {
    gitlab = new FakeGitLab();
    gitlab.seedProject(PATH, { "README.md": "hello\n" });
    env = { FACTORY_ENCRYPTION_KEY: ENV_KEY, RENDER_USE_LOCAL_DEV: "true", FACTORY_LOCAL_GITLAB_API_URL: gitlab.listen() };
    await saveGitLabConnection(pg.db, KEYS, { token: gitlab.token, username: "kay", userId: 7001, tokenName: "Kirubel Factory", expiresOn: null });
  });
  afterEach(() => gitlab.dispose());

  /** The factory's own clone source, with git in the sandbox sent to the fake too. */
  function localClones(): WorkspaceSource {
    const source = cloneSource(pg.db, env);
    if (source.mode !== "clone") throw new Error("expected clones");
    return { ...source, mint: async (repo) => source.mint(repo).then((made) => ({ ...made, cloneUrl: made.cloneUrl.replace("https://gitlab.com", gitlab.listen()) })) };
  }

  async function turnOf(edit: string) {
    const starts: { task: TaskName; args: unknown[]; key: string }[] = [];
    const tasks: TaskStarter = {
      async start(task, args, key) {
        starts.push({ task, args, key });
        return { runId: `trn-${task}-${starts.length}` };
      },
      status: async (): Promise<RunStatus> => "running",
      cancel: async () => "canceled" as const,
    };
    const sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 10 });
    const deps: TurnDeps = {
      db: pg.db,
      sandboxes,
      groupId: GROUP,
      provisionHash: baseProvision().hash,
      tasks,
      maxRunning: NO_LIMIT,
      networkPolicy: { type: "allow-list", hosts: ["registry.npmjs.org"] },
      sandboxEnv: {
        FACTORY_AGENT_COMMAND: JSON.stringify(["bash", "-c", `${edit}; exec bun '${FAKE_ACP_AGENT}' '${FIXTURE}'`]),
        FACTORY_AGENT_USER: "",
        FACTORY_WORKSPACE_ROOT: `${api.root}/workspace`,
        FACTORY_CREDS_ROOT: `${api.root}/factory/creds`,
      },
      llm: { baseUrl: "https://factory.test/api/llm", tokenFor: (turn) => llmTurnToken(KEYS, turn), openCallWaitMs: 0 },
      connections: connectionStore(pg.db, KEYS),
      repoSecrets: (repo) => unsealRepoSecrets(pg.db, KEYS, repo),
      driver: { bundle, root: `${api.root}/factory`, credsRoot: `${api.root}/factory/creds` },
      workspace: { rootInSandbox: `${api.root}/workspace`, user: null },
      source: localClones(),
      crash: noCrash,
      clock: () => new Date(),
      timings: { segmentMs: 30_000, reattachDelayMs: () => 10, batchLines: 50, batchMs: 20, setupMs: 60_000 },
      log: () => {},
    };
    const claimed = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Say hello louder", repo: REPO, claimedBy: "test", harness: "claude" }, NO_LIMIT).then(started);
    const { outcome } = await runTurn(deps, claimed.turn, { runId: "trn-turn", last: false });
    const readers = (host: Parameters<JobDeps["prReader"]>[0]) => hostReaderOf(pg.db, env, host);
    const prDeps: PrDeps = { db: pg.db, tasks, sandboxes, driver: deps.driver, pullRequests: pullRequestsOf(pg.db, env), prReader: readers, crash: () => {}, log: () => {} };
    const jobDeps: JobDeps = {
      db: pg.db,
      runId: "trn-advance",
      tasks,
      maxRunning: NO_LIMIT,
      keptSandboxMs: 0,
      llmSettleMs: 0,
      sandboxes: { terminate: async () => {} },
      deliverControl: async () => {},
      stopCommand: async () => {},
      followTurn: async () => {},
      publicUrl: async () => null,
      prReader: readers,
      links: sourceLinks(pg.db, { github: () => readers("github"), linear: async () => null }),
      crash: noJobCrash,
      clock: () => new Date(),
      sleep: async () => {},
      log: () => {},
    };
    const input = () => OpenPrInput.parse(starts.find((s) => s.task === "openPr")?.args[0]);
    const jobRow = async () => (await pg.db.select().from(schema.jobs).where(eq(schema.jobs.id, claimed.job)))[0]!;
    return { claimed, outcome, starts, prDeps, jobDeps, input, jobRow };
  }

  const holding = (secret: string) => Bun.spawnSync(["grep", "-rlF", "-e", secret, api.root]).stdout.toString();

  test(
    "the job clones with a revoked read-only token, opens a merge request, waits for a person, and finishes when they merge",
    async () => {
      const job = await turnOf("echo HELLO > README.md");
      expect(job.outcome).toBe("done");
      expect(gitlab.deployTokens, "the clone's token is revoked").toEqual([]);
      expect(gitlab.writes().filter((call) => call.endsWith("/deploy_tokens"))).toHaveLength(1);
      expect(holding(gitlab.token), "the personal token never enters a sandbox").toBe("");
      expect(job.starts.map((s) => s.task)).toContain("openPr");

      const run = await openPr(job.prDeps, job.input(), attempt);
      expect(run).toMatchObject({ kind: "opened", number: 1, url: `https://gitlab.com/${PATH}/-/merge_requests/1` });
      expect(await openPr(job.prDeps, job.input(), attempt)).toMatchObject({ kind: "already" });
      const mr = gitlab.mergeRequest(PATH, 1);
      expect(gitlab.filesAt(PATH, mr.sourceBranch)["README.md"]?.content).toBe("HELLO\n");

      const waiting = await advanceJob(job.jobDeps, { job: job.claimed.job });
      expect(waiting).toMatchObject({ waiting: expect.any(String) });
      const row = await job.jobRow();
      expect(row.stage).toBe("pr");
      expect(row.decision).toMatchObject({ outcome: "handover", blockers: [expect.stringContaining("merge it in GitLab")] });
      expect(gitlab.notes, "GitLab gets no job comment").toEqual([]);

      const mergedSha = gitlab.mergeByHand(PATH, 1, "ada");
      await advanceJob(job.jobDeps, { job: job.claimed.job });
      expect((await job.jobRow()).stage).toBe("merged");
      expect(job.starts.filter((s) => s.task === "syncRepo")).toMatchObject([{ args: [{ repo: REPO }], key: expect.stringContaining(mergedSha) }]);
      const events = await readStream(pg.db, `job:${job.claimed.job}`);
      expect(JSON.stringify(events)).not.toContain(gitlab.token);
    },
    TIMEOUT,
  );

  test(
    "a merge request closed in GitLab stops the job",
    async () => {
      const job = await turnOf("echo HELLO > README.md");
      await openPr(job.prDeps, job.input(), attempt);
      gitlab.closeByHand(PATH, 1);
      for (let run = 0; run < 2; run++) await advanceJob(job.jobDeps, { job: job.claimed.job });
      expect((await job.jobRow()).stage).toBe("failed");
      expect(JSON.stringify(await readStream(pg.db, `job:${job.claimed.job}`))).toContain('"pr_closed"');
    },
    TIMEOUT,
  );

  test(
    "an edit of the pipeline, or the GitLab token in a file, fails the merge request and pushes nothing",
    async () => {
      const token = (await gitLabToken(pg.db, KEYS)) as string;
      for (const [edit, reason] of [["echo 'x: 1' > .gitlab-ci.yml", "gitlab_ci_files"], [`echo '${token}' > notes.txt`, "secret_in_changes"]] as const) {
        const job = await turnOf(edit);
        const run = await openPr(job.prDeps, job.input(), attempt);
        expect(run).toMatchObject({ kind: "failed", reason });
        expect(JSON.stringify(run)).not.toContain(token);
      }
      expect(gitlab.mergeRequests).toEqual([]);
      expect(gitlab.writes().filter((call) => call.includes("receive-pack"))).toEqual([]);
    },
    TIMEOUT,
  );

  test("without a connection, or without the role, the turn ends before a sandbox clones anything", async () => {
    gitlab.projects.set(PATH, { id: 1, role: 30, defaultBranch: "main" });
    expect((await turnOf("true")).outcome).toBe("failed_gitlab_no_access");
    await pg.db.delete(schema.gitlabConnection);
    expect((await turnOf("true")).outcome).toBe("failed_no_gitlab");
    await expect(syncRepo({ prReader: (host: RepoHost) => hostReaderOf(pg.db, env, host), db: pg.db } as never, { repo: REPO })).rejects.toThrow("GitLab is not connected");
  }, TIMEOUT);

  test("only a GitLab repo's sandbox may reach gitlab.com", async () => {
    const hostsFor = async (repo: string) => {
      const deps = { networkPolicy: { type: "allow-list", hosts: ["registry.npmjs.org"] }, connections: connectionStore(pg.db, KEYS) } as unknown as TurnDeps;
      const ready = await jobPolicy(deps, { job: { repo, harness: "claude" }, setup: { state: "none" } } as never);
      return ready.kind === "ready" && ready.policy.type === "allow-list" ? ready.policy.hosts : [];
    };
    expect(await hostsFor(REPO)).toContain("gitlab.com");
    expect(await hostsFor("acme/web")).not.toContain("gitlab.com");
  });

  test("a token revoked before the merge request opens says so", async () => {
    const job = await turnOf("echo HELLO > README.md");
    gitlab.revoked = true;
    expect(await openPr(job.prDeps, job.input(), attempt)).toMatchObject({ kind: "failed", reason: "gitlab_no_access" });
  }, TIMEOUT);
});
