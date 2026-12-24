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

interface FakePullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
  state: "open" | "closed";
}

interface FakeBranch {
  readonly files: Map<string, Uint8Array>;
  /** Newest first. */
  readonly commits: FakeCommit[];
}

export interface FakeGitHub {
  readonly fetch: typeof fetch;
  readonly token: string;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  /** Every request the store made, in order. */
  readonly requests: FakeRequest[];
  /** Every branch by name; `files` and `commits` are those of `branch`. */
  readonly branches: Map<string, FakeBranch>;
  readonly pullRequests: FakePullRequest[];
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
  const branches = new Map<string, FakeBranch>([[branch, { files, commits }]]);
  const pullRequests: FakePullRequest[] = [];
  const requests: FakeRequest[] = [];
  let counter = 0;

  const commitNamed = (sha: string): FakeCommit | undefined => [...branches.values()].flatMap((each) => each.commits).find((entry) => entry.sha === sha);
  const shownPullRequest = (pull: FakePullRequest) => ({
    number: pull.number,
    state: pull.state,
    title: pull.title,
    html_url: `https://github.com/${owner}/${repo}/pull/${pull.number}`,
    head: { ref: pull.head, repo: { id: 1 } },
    base: { ref: pull.base, repo: { id: 1 } },
  });

  function commit(path: string, content: Uint8Array, message: string, authorName: string, authorEmail: string, on: FakeBranch = { files, commits }): string {
    const { files, commits } = on;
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
      const name = decodeURIComponent(branchMatch[1]!);
      return branches.has(name) ? jsonResponse(200, { name }) : jsonResponse(404, { message: "Branch not found" });
    }

    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
    if (refMatch && request.method === "GET") {
      const name = decodeURIComponent(refMatch[1]!);
      const at = branches.get(name)?.commits[0];
      return at ? jsonResponse(200, { ref: `refs/heads/${name}`, object: { type: "commit", sha: at.sha } }) : jsonResponse(404, { message: "Not Found" });
    }
    if (rest === "/git/refs" && request.method === "POST") {
      const name = /^refs\/heads\/(.+)$/.exec(String(request.body?.ref))?.[1];
      if (name === undefined) return jsonResponse(422, { message: "Reference name is not valid" });
      if (branches.has(name)) return jsonResponse(422, { message: "Reference already exists" });
      const source = [...branches.values()].find((each) => each.commits.some((entry) => entry.sha === request.body?.sha));
      if (source === undefined) return jsonResponse(422, { message: "Object does not exist" });
      const from = source.commits.findIndex((entry) => entry.sha === request.body?.sha);
      branches.set(name, { files: new Map(source.commits[from]!.files), commits: source.commits.slice(from) });
      return jsonResponse(201, { ref: `refs/heads/${name}`, object: { type: "commit", sha: request.body?.sha } });
    }

    if (rest === "/pulls" && request.method === "GET") {
      const [head, base] = [query.get("head"), query.get("base")];
      return jsonResponse(200, pullRequests.filter((pull) => pull.state === "open" && `${owner}:${pull.head}` === head && pull.base === base).map(shownPullRequest));
    }
    if (rest === "/pulls" && request.method === "POST") {
      const { title, body, head, base } = request.body as Record<string, string>;
      const [from, into] = [branches.get(head!), branches.get(base!)];
      const refuse = (reason: Record<string, string>): Response => jsonResponse(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", ...reason }] });
      if (!from) return refuse({ field: "head", code: "invalid" });
      if (!into) return refuse({ field: "base", code: "invalid" });
      if (pullRequests.some((pull) => pull.state === "open" && pull.head === head && pull.base === base)) return refuse({ code: "custom", message: `A pull request already exists for ${owner}:${head}.` });
      if (from.commits.every((entry) => into.commits.includes(entry))) return refuse({ code: "custom", message: `No commits between ${base} and ${head}` });
      const pull: FakePullRequest = { number: pullRequests.length + 1, title: title!, body: body!, head: head!, base: base!, state: "open" };
      pullRequests.push(pull);
      return jsonResponse(201, shownPullRequest(pull));
    }

    const contents = /^\/contents\/(.+)$/.exec(rest);
    if (contents) {
      const filePath = contents[1]!.split("/").map(decodeURIComponent).join("/");
      if (request.method === "GET") {
        const ref = query.get("ref") ?? branch;
        const snapshot = branches.get(ref)?.files ?? commitNamed(ref)?.files;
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
        const target = branches.get(String(body.branch));
        if (target === undefined) return jsonResponse(404, { message: "Branch not found" });
        const current = target.files.get(filePath);
        if (fake.movesBranchDuringNextWrite) {
          fake.movesBranchDuringNextWrite = false;
          commit("elsewhere.md", new TextEncoder().encode(`moved ${counter}\n`), "Move the branch", "Outside Editor", "outside@example.invalid", target);
          return jsonResponse(409, { message: `${filePath} does not match ${String(body.sha)}` });
        }
        const given = body.sha;
        if (current !== undefined && given === undefined) return jsonResponse(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
        if (current !== undefined && given !== blobId(current)) return jsonResponse(409, { message: `${filePath} does not match ${String(given)}` });
        if (current === undefined && given !== undefined) return jsonResponse(409, { message: `${filePath} does not match ${String(given)}` });
        const content = Buffer.from(String(body.content), "base64");
        const author = body.author as { name?: string; email?: string } | undefined;
        const sha = commit(filePath, new Uint8Array(content), String(body.message), author?.name ?? "token-owner", author?.email ?? "owner@example.invalid", target);
        return jsonResponse(current === undefined ? 201 : 200, { content: { path: filePath, sha: blobId(new Uint8Array(content)) }, commit: { sha } });
      }
    }

    if (rest === "/commits" && request.method === "GET") {
      const wanted = query.get("path");
      const limit = Number(query.get("per_page") ?? "30");
      const ref = query.get("sha") ?? branch;
      const on = [...branches.values()].find((each) => each.commits.some((entry) => entry.sha === ref))?.commits;
      const listed = branches.get(ref)?.commits ?? on?.slice(on.findIndex((entry) => entry.sha === ref));
      if (listed === undefined) return jsonResponse(404, { message: "Not Found" });
      const touched = listed.filter((entry) => wanted === null || entry.path === wanted).slice(0, limit);
      return jsonResponse(
        200,
        touched.map((entry) => ({ sha: entry.sha, commit: { message: entry.message, author: { name: entry.authorName, email: entry.authorEmail, date: entry.date } } })),
      );
    }

    const blob = /^\/git\/blobs\/(.+)$/.exec(rest);
    if (blob && request.method === "GET") {
      const wanted = decodeURIComponent(blob[1]!);
      if (!/^[0-9a-f]{40}$/.test(wanted)) return jsonResponse(422, { message: "The sha parameter must be exactly 40 characters and contain only [0-9a-f]." });
      for (const snapshot of [...branches.values()].flatMap((each) => [each.files, ...each.commits.map((entry) => entry.files)])) {
        for (const bytes of snapshot.values()) {
          if (blobId(bytes) !== wanted) continue;
          return jsonResponse(200, { sha: wanted, size: bytes.length, encoding: "base64", content: wrap60(Buffer.from(bytes).toString("base64")) + "\n" });
        }
      }
      return jsonResponse(404, { message: "Not Found" });
    }

    const tree = /^\/git\/trees\/(.+)$/.exec(rest);
    if (tree && request.method === "GET") {
      const treeFiles = branches.get(decodeURIComponent(tree[1]!))?.files;
      if (treeFiles === undefined) return jsonResponse(404, { message: "Not Found" });
      return jsonResponse(200, {
        sha: "0".repeat(40),
        truncated: false,
        tree: [...treeFiles].map(([filePath, bytes]) => ({ path: filePath, mode: "100644", type: "blob", sha: blobId(bytes), size: bytes.length })),
      });
    }

    return jsonResponse(404, { message: "Not Found" });
  }

  const fake: FakeGitHub = {
    token,
    owner,
    repo,
    branch,
    branches,
    pullRequests,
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
