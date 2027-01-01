import "server-only";

/**
 * SSRF-pinned GitHub REST client (docs/security.md §3).
 * - baseURL is a module constant, never derived from DB/user input.
 * - Path segments are the only variable parts; owner/repo are validated.
 * - fetchImpl is injectable so tests run fully offline.
 */

export const GITHUB_API_BASE = "https://api.github.com" as const;

export const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GithubApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GithubApiError";
  }
}

export function assertOwnerRepo(owner: string, repo: string): void {
  if (!OWNER_REPO_RE.test(owner) || !OWNER_REPO_RE.test(repo)) {
    throw new GithubApiError(400, "invalid_input", "invalid owner/repo");
  }
}

export type GithubClient = ReturnType<typeof createGithubClient>;

export type GitRef = { ref: string; node_id?: string; url?: string; object: { sha: string; type: string } };

export type ContentItem = {
  name?: string;
  path?: string;
  sha?: string;
  size?: number;
  type?: string;
  encoding?: string;
  content?: string;
};

export type PullRequestLite = { number: number; html_url: string; title?: string; state?: string; head?: { ref?: string } };

export function createGithubClient(opts: { token: string; fetchImpl?: FetchLike }) {
  const fetchImpl: FetchLike = opts.fetchImpl ?? fetch;

  async function request<T>(
    method: string,
    path: string,
    init?: { body?: unknown; accept?: string; raw?: boolean },
  ): Promise<{ status: number; data: T; headers: Headers }> {
    assertOwnerRepoPath(path);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${opts.token}`,
      Accept: init?.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (init?.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetchImpl(`${GITHUB_API_BASE}${path}`, {
      method,
      headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: "follow",
      // Every call must be bounded — a hung GitHub call would otherwise keep
      // the scan function alive past its deadline (production fixer round).
      signal: AbortSignal.timeout(10_000),
    });
    if (init?.raw) return { status: res.status, data: res as unknown as T, headers: res.headers };
    const text = await res.text();
    let data: unknown = undefined;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: res.status, data: data as T, headers: res.headers };
  }

  async function json<T>(method: string, path: string, init?: { body?: unknown; accept?: string }): Promise<{ status: number; data: T }> {
    const r = await request<T>(method, path, init);
    return { status: r.status, data: r.data };
  }

  return {
    /** GET /user — validates a PAT and returns the login (docs/api.md signin). */
    async getUser(): Promise<{ login: string }> {
      const { status, data } = await json<{ login?: string }>("GET", "/user");
      if (status === 401) throw new GithubApiError(401, "token_insufficient", "token rejected by GitHub");
      if (status !== 200 || !data?.login) throw new GithubApiError(status, "token_insufficient", "could not resolve token identity");
      return { login: data.login };
    },

    /** GET /repos/{o}/{r} — existence check + default branch (docs/api.md addRepo). */
    async getRepo(owner: string, name: string): Promise<{ default_branch?: string; private?: boolean }> {
      assertOwnerRepo(owner, name);
      const { status, data } = await json<{ default_branch?: string }>("GET", `/repos/${owner}/${name}`);
      if (status === 404) throw new GithubApiError(404, "repo_not_found", "repository not found");
      if (status === 403) throw new GithubApiError(403, "token_insufficient", "token lacks access to this repository");
      if (status !== 200) throw new GithubApiError(status, "internal", "github repo lookup failed");
      return data;
    },

    /**
     * GET /repos/{o}/{r}/tarball/{ref} — returns the raw Response (gzip tar).
     * Size enforcement happens in tarball.ts while reading the stream.
     */
    async getTarball(owner: string, name: string, ref: string): Promise<Response> {
      assertOwnerRepo(owner, name);
      const safeRef = encodeURIComponent(ref);
      return fetchImpl(`${GITHUB_API_BASE}/repos/${owner}/${name}/tarball/${safeRef}`, {
        headers: { Authorization: `Bearer ${opts.token}`, Accept: "application/vnd.github+json" },
        redirect: "follow",
        signal: AbortSignal.timeout(30_000),
      });
    },

    async getBranchRef(owner: string, name: string, branch: string): Promise<GitRef> {
      assertOwnerRepo(owner, name);
      const { status, data } = await json<GitRef>("GET", `/repos/${owner}/${name}/git/ref/heads/${encodeURIComponent(branch)}`);
      if (status !== 200) throw new GithubApiError(status, "internal", `branch ref lookup failed (${status})`);
      return data;
    },

    async createBranchRef(owner: string, name: string, ref: string, sha: string): Promise<{ status: number }> {
      assertOwnerRepo(owner, name);
      const { status } = await json("POST", `/repos/${owner}/${name}/git/refs`, {
        body: { ref, sha },
      });
      return { status };
    },

    async getContents(owner: string, name: string, path: string, ref?: string): Promise<{ status: number; data: ContentItem }> {
      assertOwnerRepo(owner, name);
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      return json<ContentItem>("GET", `/repos/${owner}/${name}/contents/${encodePath(path)}${q}`);
    },

    async putContents(
      owner: string,
      name: string,
      path: string,
      body: { message: string; content: string; sha?: string; branch: string },
    ): Promise<{ status: number; data: { commit?: { sha?: string }; content?: { sha?: string } } }> {
      assertOwnerRepo(owner, name);
      return json("PUT", `/repos/${owner}/${name}/contents/${encodePath(path)}`, { body });
    },

    async createPull(
      owner: string,
      name: string,
      body: { title: string; head: string; base: string; body: string },
    ): Promise<{ status: number; data: PullRequestLite }> {
      assertOwnerRepo(owner, name);
      return json("POST", `/repos/${owner}/${name}/pulls`, { body });
    },

    async listPulls(owner: string, name: string, params: { head?: string; state?: string }): Promise<PullRequestLite[]> {
      assertOwnerRepo(owner, name);
      const q = new URLSearchParams();
      if (params.head) q.set("head", params.head);
      if (params.state) q.set("state", params.state);
      const suffix = q.toString() ? `?${q.toString()}` : "";
      const { status, data } = await json<PullRequestLite[]>("GET", `/repos/${owner}/${name}/pulls${suffix}`);
      if (status !== 200) throw new GithubApiError(status, "internal", "pulls listing failed");
      return Array.isArray(data) ? data : [];
    },

    async createLabel(owner: string, name: string, label: { name: string; color: string }): Promise<{ status: number }> {
      assertOwnerRepo(owner, name);
      const { status } = await json("POST", `/repos/${owner}/${name}/labels`, { body: label });
      // 404/422 tolerated (docs/pr-engine.md §4) — races on existing labels.
      return { status };
    },

    async addLabels(owner: string, name: string, issueNumber: number, labels: string[]): Promise<{ status: number }> {
      assertOwnerRepo(owner, name);
      const { status } = await json("POST", `/repos/${owner}/${name}/issues/${issueNumber}/labels`, { body: { labels } });
      return { status };
    },
  };
}

/** Owner/repo appear only as validated segments at the start of repo paths. */
function assertOwnerRepoPath(path: string): void {
  const m = path.match(/^\/(repos|user)\b/);
  if (!m) throw new GithubApiError(400, "invalid_input", "path outside allowed namespaces");
}

/**
 * Repo-relative path → URL segment: percent-encode each component, keep '/'.
 * Traversal is rejected by the caller (sanitize.ts) before this is reached.
 */
export function encodePath(path: string): string {
  return path.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}
