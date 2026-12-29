import { localWorkflowsRequested, pathOnHost, type RepoFullName } from "@factory/core";
import { type Fetch, RATE_LIMIT_RETRY, type RetryPolicy, UnexpectedBody } from "@factory/github";
import { z } from "zod";

export const GITLAB_ORIGIN = "https://gitlab.com";
const API = "/api/v4";
const TIMEOUT_MS = 30_000;
const PAGE = 100;
const DETAIL_MAX = 1_000;
const RATE_LIMIT_WAIT_MS = 60_000;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The GitLab side of `gitHubFetch`: a fake on a loopback port, reached only off Render with local workflows requested. */
export function gitLabFetch(env: Record<string, string | undefined>, fetchFn: Fetch = fetch): Fetch {
  const local = env.FACTORY_LOCAL_GITLAB_API_URL;
  if (!local || !localWorkflowsRequested(env) || !LOOPBACK.has(new URL(local).hostname)) return fetchFn;
  const base = local.replace(/\/$/, "");
  return (url, init) => fetchFn(url.startsWith(`${GITLAB_ORIGIN}/`) ? base + url.slice(GITLAB_ORIGIN.length) : url, init);
}

export class GitLabError extends Error {
  override readonly name = "GitLabError";
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly gitLabMessage: string,
  ) {
    super(`GitLab ${method} ${path} returned ${status}${gitLabMessage ? `: ${gitLabMessage}` : ""}`);
  }

  /** The token is refused, lacks the role, or cannot see the project. A missing file, branch or merge request is none of these. */
  get noAccess(): boolean {
    return this.status === 401 || this.status === 403 || (this.status === 404 && /project not found/i.test(this.gitLabMessage));
  }
}

const ErrorBody = z.object({ message: z.unknown(), error: z.unknown(), error_description: z.unknown() }).partial();

function errorDetail(text: string): string {
  const body = ErrorBody.safeParse(safeJson(text)).data;
  const said = body?.message ?? body?.error_description ?? body?.error;
  return (typeof said === "string" ? said : said === undefined ? "" : JSON.stringify(said)).slice(0, DETAIL_MAX);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

export interface GitLabOptions {
  fetch?: Fetch;
  retry?: RetryPolicy;
}

export interface GitLabClient {
  json<S extends z.ZodType>(method: Method, path: string, schema: S, body?: unknown): Promise<z.output<S>>;
  /** Every item of a paged list, up to `maxPages`; `complete` says whether that read them all. */
  list<S extends z.ZodType>(path: string, query: Record<string, string>, item: S, maxPages: number): Promise<{ items: z.output<S>[]; complete: boolean }>;
  bytes(path: string): Promise<Uint8Array>;
  /** For an answer whose body does not matter, such as a 204. */
  send(method: Method, path: string): Promise<void>;
  /** One request to the project's git HTTP endpoint, which takes the token as a password. */
  git(repo: RepoFullName, service: "git-receive-pack", body: Uint8Array): Promise<Uint8Array>;
}

export const projectPath = (repo: RepoFullName) => `/projects/${encodeURIComponent(pathOnHost(repo))}`;

/** GitLab does not check the user name that goes with a personal access token, and only needs one. */
const GIT_USER = "oauth2";
const GIT_TIMEOUT_MS = 120_000;

const nextQuery = (link: string | null): string | null => {
  const next = /<([^>]+)>;\s*rel="next"/.exec(link ?? "")?.[1];
  return next ? new URL(next).search : null;
};

export function gitLabClient(token: string, { fetch: fetchFn = fetch, retry = RATE_LIMIT_RETRY }: GitLabOptions = {}): GitLabClient {
  const send = async (method: Method, path: string, body?: unknown): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetchFn(`${GITLAB_ORIGIN}${API}${path}`, {
        method,
        headers: { accept: "application/json", "user-agent": "kirubel-factory", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A renamed project answers with a redirect. Following one could carry the token to a place nobody chose.
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) return response;
      const text = await response.text();
      const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
      const wait = response.status === 429 ? (Number.isFinite(retryAfter) ? Math.max(0, retryAfter) * 1000 : RATE_LIMIT_WAIT_MS * 2 ** (attempt - 1)) : null;
      if (wait === null || attempt >= retry.attempts || wait > retry.maxWaitMs) throw new GitLabError(response.status, method, path, errorDetail(text));
      await retry.sleep(wait);
    }
  };
  const parsed = <S extends z.ZodType>(method: Method, path: string, schema: S, text: string): z.output<S> => {
    const result = schema.safeParse(safeJson(text));
    if (!result.success) throw new UnexpectedBody(`GitLab ${method} ${path} returned an unexpected body: ${z.prettifyError(result.error)}`);
    return result.data;
  };
  return {
    json: async (method, path, schema, body) => parsed(method, path, schema, await (await send(method, path, body)).text()),
    async list(path, query, item, maxPages) {
      const items: z.output<typeof item>[] = [];
      let search: string | null = `?${new URLSearchParams({ per_page: String(PAGE), ...query })}`;
      for (let page = 0; page < maxPages && search !== null; page++) {
        const response = await send("GET", `${path}${search}`);
        items.push(...parsed("GET", path, z.array(item), await response.text()));
        search = nextQuery(response.headers.get("link"));
      }
      return { items, complete: search === null };
    },
    bytes: async (path) => new Uint8Array(await (await send("GET", path)).arrayBuffer()),
    async send(method, path) {
      await (await send(method, path)).arrayBuffer();
    },
    async git(repo, service, body) {
      const path = `/${pathOnHost(repo)}.git/${service}`;
      const response = await fetchFn(`${GITLAB_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": `application/x-${service}-request`,
          accept: `application/x-${service}-result`,
          "user-agent": "kirubel-factory",
          authorization: `Basic ${Buffer.from(`${GIT_USER}:${token}`).toString("base64")}`,
        },
        body: new Uint8Array(body),
        redirect: "manual",
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
      });
      if (!response.ok) throw new GitLabError(response.status, "POST", path, (await response.text()).slice(0, DETAIL_MAX));
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}
