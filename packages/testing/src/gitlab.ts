import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitHttpBackend } from "./git-http";

const ORIGIN = "https://gitlab.com";
const API = "/api/v4";

export type FakeGitLabFile = string | { mode: "100644" | "100755" | "120000"; content: string };
export interface FakeGitLabUser {
  id: number;
  username: string;
}
export interface FakeMergeRequest {
  project: string;
  /** The project the source branch lives in; a fork when it differs from `project`. */
  source: string;
  iid: number;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  state: "opened" | "closed" | "merged" | "locked";
  /** The head a merge or close froze. An open one follows its branch. */
  frozenSha: string | null;
  mergeSha: string | null;
  mergedBy: string | null;
  conflicts: boolean;
  author: FakeGitLabUser;
}
export interface FakeNote {
  id: number;
  project: string;
  iid: number;
  body: string;
  author: FakeGitLabUser;
}
interface Project {
  id: number;
  /** The token user's role: 30 is Developer, 40 Maintainer. */
  role: number;
  defaultBranch: string;
}
interface DeployToken {
  id: number;
  project: string;
  username: string;
  token: string;
  scopes: string[];
  expiresAt: string | null;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** GitLab.com for one user: its REST API over real bare repositories, and real git behind its HTTP endpoint. */
export class FakeGitLab {
  readonly user: FakeGitLabUser = { id: 7001, username: "kay" };
  readonly token = `glpat-${randomBytes(15).toString("base64url")}`;
  tokenName = "Kirubel Factory";
  scopes = ["api"];
  expiresAt: string | null = "2027-06-30";
  revoked = false;
  readonly calls: { method: string; path: string }[] = [];
  readonly projects = new Map<string, Project>();
  readonly mergeRequests: FakeMergeRequest[] = [];
  readonly notes: FakeNote[] = [];
  readonly deployTokens: DeployToken[] = [];
  /** Statuses the next requests answer instead of being applied. */
  readonly failures: { status: number; retryAfter?: number; match?: RegExp }[] = [];
  /** The text a pre-receive hook refuses the next pushes with, as a push rule does. */
  pushRule: string | null = null;
  private readonly root = mkdtempSync(join(tmpdir(), "fake-gitlab-"));
  private nextId = 100;
  private server: ReturnType<typeof Bun.serve> | null = null;

  dispose(): void {
    this.server?.stop(true);
    rmSync(this.root, { recursive: true, force: true });
  }

  /** The base URL of this fake on a loopback port, for `FACTORY_LOCAL_GITLAB_API_URL` and for a real `git clone`. */
  listen(port = 0): string {
    this.server ??= Bun.serve({ port, hostname: "127.0.0.1", fetch: (request) => this.handle(request) });
    return `http://127.0.0.1:${this.server.port}`;
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => this.handle(new Request(url, init));

  seedProject(path: string, files: Record<string, FakeGitLabFile>, { role = 40, branch = "main" }: { role?: number; branch?: string } = {}): string {
    this.projects.set(path, { id: this.nextId++, role, defaultBranch: branch });
    mkdirSync(dirname(this.dir(path)), { recursive: true });
    this.run(this.root, ["init", "-q", "--bare", "-b", branch, this.dir(path)]);
    return this.commit(path, branch, files, { message: "initial" });
  }

  /** A commit by someone else, straight onto a branch. A null file is deleted. */
  commit(path: string, branch: string, files: Record<string, FakeGitLabFile | null>, { message = "a commit", from = branch }: { message?: string; from?: string } = {}): string {
    const parent = this.shaOf(path, from);
    const index = { GIT_INDEX_FILE: join(this.root, `index-${this.nextId++}`) };
    if (parent) this.git(path, ["read-tree", parent], { env: index });
    for (const [name, file] of Object.entries(files)) {
      if (file === null) this.git(path, ["update-index", "--force-remove", name], { env: index });
      else {
        const { mode, content } = typeof file === "string" ? { mode: "100644", content: file } : file;
        const blob = this.git(path, ["hash-object", "-w", "--stdin"], { stdin: content });
        this.git(path, ["update-index", "--add", "--cacheinfo", `${mode},${blob},${name}`], { env: index });
      }
    }
    const tree = this.git(path, ["write-tree"], { env: index });
    const sha = this.git(path, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]);
    this.git(path, ["update-ref", `refs/heads/${branch}`, sha]);
    return sha;
  }

  shaOf(path: string, branch: string): string | null {
    return this.git(path, ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]) || null;
  }

  parentsOf(path: string, sha: string): string[] {
    return this.git(path, ["log", "-1", "--format=%P", sha]).split(" ").filter(Boolean);
  }

  messageOf(path: string, sha: string): string {
    return this.git(path, ["log", "-1", "--format=%B", sha]);
  }

  filesAt(path: string, ref: string): Record<string, { mode: string; content: string }> {
    const entries = this.tree(path, ref, "", true).filter((entry) => entry.type === "blob");
    return Object.fromEntries(entries.map((entry) => [entry.path, { mode: entry.mode, content: this.git(path, ["cat-file", "blob", entry.id], { raw: true }) }]));
  }

  /** Fails when git finds an object in the repository broken, such as a tree out of order. */
  fsck(path: string): void {
    this.git(path, ["fsck", "--strict", "--no-dangling"]);
  }

  mergeRequest(path: string, iid: number): FakeMergeRequest {
    const mr = this.mergeRequests.find((m) => m.project === path && m.iid === iid);
    if (!mr) throw new Refusal(404, "404 Not found");
    return mr;
  }

  /** What a person does in GitLab: the branch is merged into its target with a merge commit. */
  mergeByHand(path: string, iid: number, by = "a-maintainer"): string {
    const mr = this.mergeRequest(path, iid);
    const head = this.headOf(mr) as string;
    const target = this.shaOf(path, mr.targetBranch) as string;
    const sha = this.git(path, ["commit-tree", `${head}^{tree}`, "-p", target, "-p", head, "-m", `Merge branch '${mr.sourceBranch}'`]);
    this.git(path, ["update-ref", `refs/heads/${mr.targetBranch}`, sha]);
    Object.assign(mr, { state: "merged", mergeSha: sha, mergedBy: by, frozenSha: head });
    return sha;
  }

  closeByHand(path: string, iid: number): void {
    const mr = this.mergeRequest(path, iid);
    Object.assign(mr, { frozenSha: this.headOf(mr), state: "closed" });
  }

  openFromFork(path: string, sourceBranch: string): FakeMergeRequest {
    const mr: FakeMergeRequest = { ...this.blankRequest(path, sourceBranch), source: `someone/${path.split("/").at(-1)}`, author: { id: 9, username: "someone" }, frozenSha: "f".repeat(40) };
    this.mergeRequests.push(mr);
    return mr;
  }

  writes(): string[] {
    return this.calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.path}`);
  }

  private blankRequest(project: string, sourceBranch: string): FakeMergeRequest {
    const iid = this.mergeRequests.filter((mr) => mr.project === project).length + 1;
    return { project, source: project, iid, sourceBranch, targetBranch: "main", title: "", description: "", state: "opened", frozenSha: null, mergeSha: null, mergedBy: null, conflicts: false, author: this.user };
  }

  private dir(path: string): string {
    return join(this.root, `${path}.git`);
  }

  private run(cwd: string, args: string[], { env = {}, stdin, raw = false }: { env?: Record<string, string>; stdin?: string; raw?: boolean } = {}): string {
    const result = Bun.spawnSync(["git", ...identity, ...args], { cwd, stderr: "pipe", env: { ...process.env, ...env }, ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }) });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return raw ? result.stdout.toString() : result.stdout.toString().trim();
  }

  private git(path: string, args: string[], options?: Parameters<FakeGitLab["run"]>[2]): string {
    return this.run(this.dir(path), args, options);
  }

  private tree(path: string, ref: string, directory: string, recursive: boolean) {
    const args = ["ls-tree", "-z", ...(recursive ? ["-r", "-t"] : []), ref, ...(directory ? [`${directory}/`] : [])];
    let out: string;
    try {
      out = this.git(path, args, { raw: true });
    } catch {
      throw new Refusal(404, "404 Tree Not Found");
    }
    const entries = out.split("\0").filter(Boolean).map((line) => {
      const [meta, name] = line.split("\t") as [string, string];
      const [mode, type, id] = meta.split(" ") as [string, string, string];
      return { id, name: name.split("/").at(-1) as string, type, path: name, mode };
    });
    if (directory && entries.length === 0) throw new Refusal(404, "404 invalid revision or path Not Found");
    return entries;
  }

  private headOf(mr: FakeMergeRequest): string | null {
    return mr.frozenSha ?? this.shaOf(mr.source, mr.sourceBranch);
  }

  private diffsOf(mr: FakeMergeRequest) {
    const head = this.headOf(mr) as string;
    const names = this.git(mr.project, ["diff", "--name-status", "--no-renames", `${mr.targetBranch}...${head}`]);
    return names.split("\n").filter(Boolean).map((line) => {
      const [status, path] = line.split("\t") as [string, string];
      const whole = this.git(mr.project, ["diff", `${mr.targetBranch}...${head}`, "--", path], { raw: true });
      return { old_path: path, new_path: path, new_file: status === "A", deleted_file: status === "D", renamed_file: false, diff: whole.slice(Math.max(0, whole.indexOf("@@"))) };
    });
  }

  private requestJson(mr: FakeMergeRequest) {
    const target = this.projects.get(mr.project)?.id;
    return {
      iid: mr.iid,
      title: mr.title,
      state: mr.state,
      draft: mr.title.startsWith("Draft:"),
      sha: this.headOf(mr),
      source_branch: mr.sourceBranch,
      target_branch: mr.targetBranch,
      source_project_id: mr.source === mr.project ? target : 1,
      target_project_id: target,
      author: mr.author,
      merge_user: mr.mergedBy ? { username: mr.mergedBy } : null,
      merge_commit_sha: mr.mergeSha,
      squash_commit_sha: null,
      has_conflicts: mr.conflicts,
      detailed_merge_status: mr.conflicts ? "conflict" : "mergeable",
      changes_count: mr.source === mr.project && mr.state !== "merged" ? String(this.diffsOf(mr).length) : null,
      web_url: `${ORIGIN}/${mr.project}/-/merge_requests/${mr.iid}`,
    };
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.startsWith(API) ? url.pathname.slice(API.length) : url.pathname;
    this.calls.push({ method: request.method, path });
    const failing = this.failures.findIndex(({ match }) => !match || match.test(`${request.method} ${path}`));
    if (failing >= 0) {
      const [{ status, retryAfter }] = this.failures.splice(failing, 1) as [{ status: number; retryAfter?: number }];
      return Response.json({ message: `${status} from the fake` }, { status, headers: retryAfter === undefined ? {} : { "retry-after": String(retryAfter) } });
    }
    try {
      return url.pathname.startsWith(API) ? await this.api(request, url, path) : await this.gitHttp(request, url);
    } catch (error) {
      if (error instanceof Refusal) return Response.json({ message: error.message }, { status: error.status });
      throw error;
    }
  }

  private async gitHttp(request: Request, url: URL): Promise<Response> {
    const [, encoded] = /^Basic (.+)$/.exec(request.headers.get("authorization") ?? "") ?? [];
    const [username = "", password = ""] = Buffer.from(encoded ?? "", "base64").toString().split(/:(.*)/s);
    const [, project = "", service = ""] = /^\/(.+?)\.git\/(.*)$/.exec(url.pathname) ?? [];
    const writes = service === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack";
    const deploy = this.deployTokens.find((t) => t.project === project && t.username === username && t.token === password);
    const allowed = deploy ? !writes : username !== "" && password === this.token && !this.revoked;
    if (!allowed) return new Response("HTTP Basic: Access denied", { status: 401, headers: { "www-authenticate": 'Basic realm="GitLab"' } });
    if (!this.projects.has(project)) return new Response("", { status: 404 });
    writeFileSync(join(this.dir(project), "hooks", "pre-receive"), this.pushRule ? `#!/bin/sh\necho "GitLab: ${this.pushRule}" >&2\nexit 1\n` : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return gitHttpBackend(this.root, request, url.pathname);
  }

  private async api(request: Request, url: URL, path: string): Promise<Response> {
    if (request.headers.get("authorization") !== `Bearer ${this.token}` || this.revoked) throw new Refusal(401, "401 Unauthorized");
    const body = request.method === "GET" || request.method === "DELETE" ? {} : ((await request.json()) as Record<string, unknown>);
    if (path === "/personal_access_tokens/self") return Response.json({ id: 1, name: this.tokenName, scopes: this.scopes, expires_at: this.expiresAt, active: true, revoked: false, user_id: this.user.id });
    if (path === "/user") return Response.json(this.user);
    if (!this.scopes.includes("api")) throw new Refusal(403, "insufficient_scope");
    if (path === "/projects") {
      const least = Number(url.searchParams.get("min_access_level") ?? 0);
      const reachable = [...this.projects].filter(([, { role }]) => role >= least);
      return this.page(url, reachable.map(([path_with_namespace, { id }]) => ({ id, path_with_namespace })));
    }
    const [, encoded = "", rest = ""] = /^\/projects\/([^/]+)(?:\/(.*))?$/.exec(path) ?? [];
    const project = decodeURIComponent(encoded);
    const found = this.projects.get(project);
    if (!found) throw new Refusal(404, "404 Project Not Found");
    if (rest === "") return Response.json({ id: found.id, path_with_namespace: project, default_branch: this.shaOf(project, found.defaultBranch) ? found.defaultBranch : null });
    return this.projectApi(request.method, url, project, found, rest, body);
  }

  private page(url: URL, items: readonly unknown[]): Response {
    const size = Math.min(100, Number(url.searchParams.get("per_page") ?? 20));
    const page = Number(url.searchParams.get("page") ?? 1);
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    const more = items.length > page * size;
    return Response.json(items.slice((page - 1) * size, page * size), { headers: more ? { link: `<${next}>; rel="next"` } : {} });
  }

  private projectApi(method: string, url: URL, project: string, { role }: Project, rest: string, body: Record<string, unknown>): Response {
    const query = url.searchParams;
    const [area, ...tail] = rest.split("/");
    if (area === "deploy_tokens") return this.deployTokenApi(method, url, project, role, tail[0], body);
    if (area === "merge_requests") return this.mergeRequestApi(method, url, project, tail, body);
    const [kind, name = "", ...more] = tail;
    if (area !== "repository" || method !== "GET") throw new Refusal(404, "404 Not Found");
    if (kind === "tree") return this.page(url, this.tree(project, query.get("ref") ?? "main", query.get("path") ?? "", query.get("recursive") === "true"));
    if (kind === "branches") {
      const branch = decodeURIComponent(name);
      const sha = this.shaOf(project, branch);
      if (!sha) throw new Refusal(404, "404 Branch Not Found");
      return Response.json({ name: branch, commit: { id: sha, message: this.git(project, ["log", "-1", "--format=%B", sha], { raw: true }).replace(/\n$/, "") } });
    }
    if (kind === "commits") return Response.json({ id: name, parent_ids: this.parentsOf(project, name), author_name: this.git(project, ["log", "-1", "--format=%an", name]) });
    if (kind === "blobs" && more[0] === "raw") return new Response(this.git(project, ["cat-file", "blob", name], { raw: true }));
    if (kind === "files" && more[0] === "raw") {
      const file = this.filesAt(project, query.get("ref") ?? "main")[decodeURIComponent(name)];
      if (!file) throw new Refusal(404, "404 File Not Found");
      return new Response(file.content);
    }
    throw new Refusal(404, "404 Not Found");
  }

  private deployTokenApi(method: string, url: URL, project: string, role: number, id: string | undefined, body: Record<string, unknown>): Response {
    if (role < 40) throw new Refusal(403, "403 Forbidden");
    if (method === "GET") return this.page(url, this.deployTokens.filter((t) => t.project === project).map(({ id, username }) => ({ id, username })));
    if (method === "DELETE") {
      const at = this.deployTokens.findIndex((t) => t.project === project && String(t.id) === id);
      if (at < 0) throw new Refusal(404, "404 Deploy Token Not Found");
      this.deployTokens.splice(at, 1);
      return new Response(null, { status: 204 });
    }
    const token = { id: this.nextId++, project, username: `gitlab+deploy-token-${this.nextId}`, token: `gldt-${randomBytes(15).toString("base64url")}`, scopes: body.scopes as string[], expiresAt: (body.expires_at as string) ?? null };
    this.deployTokens.push(token);
    return Response.json({ id: token.id, name: body.name, username: token.username, token: token.token, expires_at: token.expiresAt, scopes: token.scopes }, { status: 201 });
  }

  private mergeRequestApi(method: string, url: URL, project: string, [iid, sub, noteId]: string[], body: Record<string, unknown>): Response {
    const query = url.searchParams;
    if (iid === undefined && method === "GET") {
      const wanted = this.mergeRequests.filter((mr) => mr.project === project && [query.get("state"), "all"].includes(mr.state) && mr.sourceBranch === query.get("source_branch") && [null, mr.targetBranch].includes(query.get("target_branch")));
      return this.page(url, wanted.map((mr) => this.requestJson(mr)));
    }
    if (iid === undefined) {
      const branch = String(body.source_branch);
      if (!this.shaOf(project, branch)) throw new Refusal(422, "Source branch does not exist");
      if (this.mergeRequests.some((mr) => mr.project === project && mr.source === project && mr.state === "opened" && mr.sourceBranch === branch)) throw new Refusal(409, `Another open merge request already exists for this source branch: ${branch}`);
      const mr = { ...this.blankRequest(project, branch), targetBranch: String(body.target_branch), title: String(body.title), description: String(body.description ?? "") };
      this.mergeRequests.push(mr);
      if (/^\/merge\b/m.test(mr.description)) this.mergeByHand(project, mr.iid, this.user.username);
      return Response.json(this.requestJson(mr), { status: 201 });
    }
    const mr = this.mergeRequest(project, Number(iid));
    if (sub === "diffs") return this.page(url, this.diffsOf(mr));
    if (sub === "notes") return this.noteApi(method, url, mr, noteId, body);
    if (method === "PUT" && body.state_event === "close" && mr.state === "opened") this.closeByHand(project, mr.iid);
    return Response.json(this.requestJson(mr));
  }

  private noteApi(method: string, url: URL, { project, iid }: FakeMergeRequest, id: string | undefined, body: Record<string, unknown>): Response {
    const notes = this.notes.filter((note) => note.project === project && note.iid === iid);
    if (method === "GET") return this.page(url, notes);
    if (method === "POST") {
      const note = { id: this.nextId++, project, iid, body: String(body.body), author: this.user };
      this.notes.push(note);
      return Response.json(note, { status: 201 });
    }
    const note = notes.find((n) => String(n.id) === id);
    if (!note) throw new Refusal(404, "404 Not found");
    note.body = String(body.body);
    return Response.json(note);
  }
}
