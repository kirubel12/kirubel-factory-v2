import { actorOf } from "@factory/core";
import { createDatabase, type Database, gitLabConnectionInfo, gitLabToken, sealingKeysFrom } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, FakeGitLab, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, beforeEach, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as services from "../../../../services";

let database: Database | undefined;
let gitlab: FakeGitLab;
const KEYS = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: "g".repeat(32) });

mock.module("../../../../principal", () => ({
  requireCan: async () => ({ id: "owner1", actor: actorOf("owner1"), login: "octocat", role: "owner", sessionId: "s1" }),
}));
mock.module("next/cache", () => ({ revalidatePath: () => {} }));
mock.module("../../../../services", () => ({
  ...services,
  db: () => {
    if (!database) throw new Error("the action reached the database");
    return database;
  },
  sealingKey: () => KEYS,
}));

const { connectGitLab, disconnectGitLab } = await import("./actions");
const save = (token: string) => {
  const form = new FormData();
  form.set("token", token);
  return connectGitLab({ kind: "idle" }, form);
};

describeDb("Connect GitLab", () => {
  let pg: TestDatabase;
  const before = { dev: process.env.RENDER_USE_LOCAL_DEV, url: process.env.FACTORY_LOCAL_GITLAB_API_URL };
  const put = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
  beforeAll(async () => {
    pg = await freshDatabase({ setup: migrate });
    database = createDatabase(pg.url, 1);
  });
  afterAll(async () => {
    put("RENDER_USE_LOCAL_DEV", before.dev);
    put("FACTORY_LOCAL_GITLAB_API_URL", before.url);
    await database?.end();
    await pg?.drop();
  });
  beforeEach(() => {
    gitlab = new FakeGitLab();
    put("RENDER_USE_LOCAL_DEV", "true");
    put("FACTORY_LOCAL_GITLAB_API_URL", gitlab.listen());
  });
  afterEach(() => gitlab.dispose());

  test.each([
    ["", "Paste a GitLab"],
    ["ghp_0123456789012345678901", "starts with glpat-"],
    [`glpat-${"x".repeat(20)}`, "refused this token"],
  ])("a token %p is refused on its field and nothing is saved", async (token, message) => {
    expect(await save(token)).toEqual({ kind: "error", field: "token", message: expect.stringContaining(message) });
    expect(await gitLabConnectionInfo(database!.db)).toBeNull();
  });

  test("a token without the api scope is refused by name of what it lacks", async () => {
    gitlab.scopes = ["read_api", "read_repository"];
    expect(await save(gitlab.token)).toMatchObject({ kind: "error", field: "token", message: expect.stringMatching(/read_api, read_repository.*needs the api scope/) });
    expect(await gitLabConnectionInfo(database!.db)).toBeNull();
  });

  test("an outage saves nothing, blames no token and logs no token", async () => {
    const logged: unknown[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
    try {
      gitlab.failures.push({ status: 503 }, { status: 503 });
      expect(await save(gitlab.token)).toEqual({ kind: "error", message: expect.stringContaining("did not answer") });
      expect(JSON.stringify(logged)).not.toContain(gitlab.token);
    } finally {
      spy.mockRestore();
    }
  });

  test("a good token is sealed and named, the state carries no token, and Disconnect forgets it", async () => {
    const state = await save(` ${gitlab.token}\n`);
    expect(state).toEqual({ kind: "connected", username: "kay" });
    expect(await gitLabConnectionInfo(database!.db)).toMatchObject({ username: "kay", userId: 7001, tokenName: "Kirubel Factory", expiresOn: "2027-06-30" });
    expect(await gitLabToken(database!.db, KEYS)).toBe(gitlab.token);
    await expect(disconnectGitLab()).rejects.toThrow("NEXT_REDIRECT");
    expect(await gitLabToken(database!.db, KEYS)).toBeNull();
  });
});
