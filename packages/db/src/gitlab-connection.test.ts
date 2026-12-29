import { DEFAULT_REPO_POLICY, RepoFullName } from "@factory/core";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { gitLabConnectionInfo, gitLabToken, removeGitLabConnection, resealGitLabConnection, saveGitLabConnection } from "./gitlab-connection";
import { migrate } from "./migrate";
import { createDatabase, type Database } from "./pool";
import { addRepo, enabledRepo, seedRepo } from "./repos";
import { gitlabConnection, repos } from "./schema";
import { sealingKeysFrom } from "./sealed";

const OLD = "o".repeat(32);
const NEW = "n".repeat(32);
const keys = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: OLD });
const facts = { username: "kay", userId: 7001, tokenName: "Kirubel Factory", expiresOn: "2027-06-30" };

describeDb("the GitLab connection on Postgres", () => {
  let database: TestDatabase;
  let pg: Database;
  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 2);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  test("a saved token is sealed, a second save replaces it, a reseal moves it to the new key, and remove forgets it", async () => {
    expect(await gitLabConnectionInfo(pg.db)).toBeNull();
    expect(await gitLabToken(pg.db, keys)).toBeNull();
    expect(await resealGitLabConnection(pg.db, keys)).toBe("none");

    await saveGitLabConnection(pg.db, keys, { ...facts, token: "glpat-first" });
    await saveGitLabConnection(pg.db, keys, { ...facts, username: "ada", expiresOn: null, token: "glpat-second" });
    const rows = await pg.db.select().from(gitlabConnection);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("glpat");
    expect(await gitLabConnectionInfo(pg.db)).toMatchObject({ username: "ada", expiresOn: null });
    expect(await gitLabToken(pg.db, keys)).toBe("glpat-second");

    const rotated = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: NEW, FACTORY_ENCRYPTION_KEY_PREVIOUS: OLD });
    expect(await resealGitLabConnection(pg.db, rotated)).toBe("resealed");
    expect(await resealGitLabConnection(pg.db, rotated)).toBe("current");
    expect(await gitLabToken(pg.db, sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: NEW }))).toBe("glpat-second");

    expect(await removeGitLabConnection(pg.db)).toBe(true);
    expect(await removeGitLabConnection(pg.db)).toBe(false);
    expect(await gitLabConnectionInfo(pg.db)).toBeNull();
  });

  test("a GitLab repo starts with autonomy Off, however it is added, and the table refuses anything else", async () => {
    const added = RepoFullName.parse("gitlab:acme/tools/widgets");
    const seeded = RepoFullName.parse("gitlab:acme/seeded");
    const twin = RepoFullName.parse("acme/seeded");
    await addRepo(pg.db, { repo: added, by: "user:1" as never, requestId: "9d3ad4c0-36c8-4b0e-9d2b-0c2f5a4b1f11" });
    await seedRepo(pg.db, seeded);
    await seedRepo(pg.db, twin);
    for (const repo of [added, seeded]) expect((await enabledRepo(pg.db, repo))?.policy).toEqual({ ...DEFAULT_REPO_POLICY, autonomy: "off" });
    expect((await enabledRepo(pg.db, twin))?.policy.autonomy, "the same name on GitHub is another repo").toBe("auto");
    await expect(Promise.resolve(pg.db.update(repos).set({ autonomy: "auto" }).where(eq(repos.fullName, added)))).rejects.toThrow();
  });
});
