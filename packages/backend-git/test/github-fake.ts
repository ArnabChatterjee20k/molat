// A small in-memory GitHub for tests: the endpoints the store uses, answered at the HTTP level through a `fetch` function.
import { createHash } from "node:crypto";

export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | undefined;
}

interface FakeCommit {
  readonly sha: string;
  readonly message: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly date: string;
  readonly path: string;
  /** Every file after this commit. */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export interface FakeGitHub {
  readonly fetch: typeof fetch;
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  /** Every request the store made, in order. */
  readonly requests: FakeRequest[];
  /** The files on the branch now. */
  readonly files: Map<string, Uint8Array>;
  readonly commits: FakeCommit[];
  /** Makes a commit by someone else, as an outside edit does. */
  commitFile(path: string, content: string | Uint8Array, message?: string): string;
  /** What the repository's own endpoint says about the token's user and the repository. */
  access: { permissions?: Readonly<Record<string, boolean>>; archived?: boolean };
  /** When true, the next write sees the branch move (a commit to another file) and is answered 409 though its file is unchanged. */
  movesBranchDuringNextWrite: boolean;
  /** Answers the matching requests with this instead of the normal answer, until `answer` returns undefined or it is cleared. */
  override: ((request: FakeRequest) => Response | Promise<Response> | undefined) | undefined;
}

export function blobId(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

function wrap60(base64: string): string {
  return (base64.match(/.{1,60}/g) ?? []).join("\n");
}

export function createFakeGitHub(options: { readonly owner?: string; readonly repo?: string; readonly branch?: string; readonly token?: string } = {}): FakeGitHub {
  const owner = options.owner ?? "acme";
  const repo = options.repo ?? "vault";
  const branch = options.branch ?? "main";
  const token = options.token ?? "ghp_fake_token_for_tests_0123456789";
  const files = new Map<string, Uint8Array>();
  const commits: FakeCommit[] = [];
  const requests: FakeRequest[] = [];
  let counter = 0;

  function commit(path: string, content: Uint8Array, message: string, authorName: string, authorEmail: string): string {
    files.set(path, content);
    counter++;
    const sha = createHash("sha1").update(`commit ${counter} ${path} ${message}`).digest("hex");
    commits.unshift({ sha, message, authorName, authorEmail, date: new Date(Date.UTC(2026, 0, 1, 0, 0, counter)).toISOString(), path, files: new Map(files) });
    return sha;
  }
  commit("README.md", new TextEncoder().encode("Notes\n"), "Start the vault", "Test Setup", "setup@example.invalid");

  const prefix = `/repos/${owner}/${repo}`;

  function handle(request: FakeRequest): Response {
    if (request.headers.authorization !== `Bearer ${token}`) return jsonResponse(401, { message: "Bad credentials" });
    const path = request.url.pathname;
    if (path === prefix && request.method === "GET") return jsonResponse(200, { full_name: `${owner}/${repo}`, archived: false, ...fake.access });
    if (!path.startsWith(`${prefix}/`)) return jsonResponse(404, { message: "Not Found" });
    const rest = path.slice(prefix.length);
    const query = request.url.searchParams;

    const branchMatch = /^\/branches\/(.+)$/.exec(rest);
    if (branchMatch && request.method === "GET") {
      return decodeURIComponent(branchMatch[1]!) === branch ? jsonResponse(200, { name: branch }) : jsonResponse(404, { message: "Branch not found" });
    }

    const contents = /^\/contents\/(.+)$/.exec(rest);
    if (contents) {
      const filePath = contents[1]!.split("/").map(decodeURIComponent).join("/");
      if (request.method === "GET") {
        const ref = query.get("ref") ?? branch;
        const snapshot = ref === branch ? files : commits.find((entry) => entry.sha === ref)?.files;
        if (snapshot === undefined) return jsonResponse(404, { message: `No commit found for the ref ${ref}` });
        const bytes = snapshot.get(filePath);
        if (bytes === undefined) return jsonResponse(404, { message: "Not Found" });
        return jsonResponse(200, {
          type: "file",
          name: filePath.split("/").pop(),
          path: filePath,
          sha: blobId(bytes),
          size: bytes.length,
          encoding: "base64",
          content: wrap60(Buffer.from(bytes).toString("base64")) + "\n",
        });
      }
      if (request.method === "PUT") {
        const body = request.body ?? {};
        if (body.branch !== branch) return jsonResponse(404, { message: "Branch not found" });
        const current = files.get(filePath);
        if (fake.movesBranchDuringNextWrite) {
          fake.movesBranchDuringNextWrite = false;
          commit("elsewhere.md", new TextEncoder().encode(`moved ${counter}\n`), "Move the branch", "Outside Editor", "outside@example.invalid");
          return jsonResponse(409, { message: `${filePath} does not match ${String(body.sha)}` });
        }
        const given = body.sha;
        if (current !== undefined && given === undefined) return jsonResponse(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
        if (current !== undefined && given !== blobId(current)) return jsonResponse(409, { message: `${filePath} does not match ${String(given)}` });
        if (current === undefined && given !== undefined) return jsonResponse(409, { message: `${filePath} does not match ${String(given)}` });
        const content = Buffer.from(String(body.content), "base64");
        const author = body.author as { name?: string; email?: string } | undefined;
        const sha = commit(filePath, new Uint8Array(content), String(body.message), author?.name ?? "token-owner", author?.email ?? "owner@example.invalid");
        return jsonResponse(current === undefined ? 201 : 200, { content: { path: filePath, sha: blobId(new Uint8Array(content)) }, commit: { sha } });
      }
    }

    if (rest === "/commits" && request.method === "GET") {
      const wanted = query.get("path");
      const limit = Number(query.get("per_page") ?? "30");
      const touched = commits.filter((entry) => wanted === null || entry.path === wanted).slice(0, limit);
      return jsonResponse(
        200,
        touched.map((entry) => ({ sha: entry.sha, commit: { message: entry.message, author: { name: entry.authorName, email: entry.authorEmail, date: entry.date } } })),
      );
    }

    const blob = /^\/git\/blobs\/(.+)$/.exec(rest);
    if (blob && request.method === "GET") {
      const wanted = decodeURIComponent(blob[1]!);
      if (!/^[0-9a-f]{40}$/.test(wanted)) return jsonResponse(422, { message: "The sha parameter must be exactly 40 characters and contain only [0-9a-f]." });
      for (const snapshot of [files, ...commits.map((entry) => entry.files)]) {
        for (const bytes of snapshot.values()) {
          if (blobId(bytes) !== wanted) continue;
          return jsonResponse(200, { sha: wanted, size: bytes.length, encoding: "base64", content: wrap60(Buffer.from(bytes).toString("base64")) + "\n" });
        }
      }
      return jsonResponse(404, { message: "Not Found" });
    }

    const tree = /^\/git\/trees\/(.+)$/.exec(rest);
    if (tree && request.method === "GET") {
      if (decodeURIComponent(tree[1]!) !== branch) return jsonResponse(404, { message: "Not Found" });
      return jsonResponse(200, {
        sha: "0".repeat(40),
        truncated: false,
        tree: [...files].map(([filePath, bytes]) => ({ path: filePath, mode: "100644", type: "blob", sha: blobId(bytes), size: bytes.length })),
      });
    }

    return jsonResponse(404, { message: "Not Found" });
  }

  const fake: FakeGitHub = {
    token,
    owner,
    repo,
    branch,
    requests,
    files,
    commits,
    override: undefined,
    access: { permissions: { pull: true, push: true, admin: false } },
    movesBranchDuringNextWrite: false,
    commitFile(path, content, message = `Edit ${path}`) {
      return commit(path, typeof content === "string" ? new TextEncoder().encode(content) : content, message, "Outside Editor", "outside@example.invalid");
    },
    fetch: async (input, init) => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[name.toLowerCase()] = value;
      const request: FakeRequest = {
        method: init?.method ?? "GET",
        url: new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url),
        headers,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
      };
      requests.push(request);
      const overridden = fake.override?.(request);
      if (overridden !== undefined) return overridden;
      return handle(request);
    },
  };
  return fake;
}
