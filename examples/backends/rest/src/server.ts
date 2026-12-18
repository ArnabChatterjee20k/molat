// A small REST backend for Molat documents: one SQLite file, bearer tokens, and a version check on every save.
//
//   GET  /documents/:id   -> 200 { doc, version, isReadOnly } | 404
//   PUT  /documents/:id   with If-Match: "<version>" (replace) or If-None-Match: * (create) -> 200 { version } | 412
//   POST /documents       -> 201 { documentId, version }
//
// Every request needs `Authorization: Bearer <token>`. Refusals: 401 (no or unknown token), 403 (no access, or
// read-only), 413 (document over the cap), 400 (malformed, a request target that isn't a URL, or not valid UTF-8).
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { isDocShaped, parseJson } from "./json.ts";

/** What one user may do with one document. */
export type Access = "edit" | "read" | "none";

export interface RestServerOptions {
  /** The SQLite file the documents live in. Created when missing. */
  readonly databasePath: string;
  /** The user a bearer token belongs to, or undefined when the token is unknown, expired or revoked. */
  userFor(token: string): string | undefined;
  /** What `userId` may do with `documentId`. Called for documents that don't exist yet too. */
  accessFor(userId: string, documentId: string): Access;
  /** Largest document accepted, as UTF-8 JSON. Default 1 MiB. */
  readonly maxDocumentBytes?: number;
}

export const defaultMaxDocumentBytes = 1024 * 1024;

const documentIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

// Strict: a lenient decoder turns each invalid byte into U+FFFD (3 bytes), so a body at the cap could be stored at
// about 3x the cap, larger than any client would then load.
const utf8 = new TextDecoder("utf-8", { fatal: true });

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Opens the database and returns the request handler; `listen` it with `node:http`. */
export function createRestServer(options: RestServerOptions): Server {
  const maxDocumentBytes = options.maxDocumentBytes ?? defaultMaxDocumentBytes;
  const database = new DatabaseSync(options.databasePath);
  // WAL with synchronous=FULL: a write is on disk when its statement returns, so a crash right after loses nothing.
  database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
  database.exec("CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, doc TEXT NOT NULL, version TEXT NOT NULL)");
  const select = database.prepare("SELECT doc, version FROM documents WHERE id = ?");
  const insert = database.prepare("INSERT INTO documents (id, doc, version) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING");
  // The version check and the write are one statement, so two saves on the same version never both succeed.
  const replace = database.prepare("UPDATE documents SET doc = ?, version = ? WHERE id = ? AND version = ?");

  function userOf(request: IncomingMessage): string {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    const userId = token === "" ? undefined : options.userFor(token);
    if (userId === undefined) throw new Refusal(401, "sign in first");
    return userId;
  }

  function accessTo(userId: string, documentId: string, needed: "read" | "edit"): Access {
    const access = options.accessFor(userId, documentId);
    if (access === "none") throw new Refusal(403, "no access to this document");
    if (needed === "edit" && access !== "edit") throw new Refusal(403, "read-only access");
    return access;
  }

  async function docFrom(request: IncomingMessage): Promise<string> {
    const declared = Number(request.headers["content-length"]);
    if (declared > maxDocumentBytes) throw new Refusal(413, "document too large");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxDocumentBytes) throw new Refusal(413, "document too large");
      chunks.push(chunk);
    }
    let text: string;
    try {
      text = utf8.decode(Buffer.concat(chunks));
    } catch {
      throw new Refusal(400, "the body is not valid UTF-8");
    }
    if (!isDocShaped(parseJson(text))) throw new Refusal(400, "the body is not a Molat document");
    return text;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      throw new Refusal(400, "malformed request target");
    }
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts[0] !== "documents" || parts.length > 2) throw new Refusal(404, "no such route");
    const userId = userOf(request);

    if (parts.length === 1) {
      if (request.method !== "POST") throw new Refusal(405, "use POST");
      const documentId = randomUUID();
      accessTo(userId, documentId, "edit");
      const doc = await docFrom(request);
      const version = randomUUID();
      insert.run(documentId, doc, version);
      return send(response, 201, { documentId, version }, version);
    }

    const documentId = parts[1]!;
    if (!documentIdPattern.test(documentId)) throw new Refusal(400, "malformed document id");

    if (request.method === "GET") {
      const access = accessTo(userId, documentId, "read");
      const row = select.get(documentId) as { doc: string; version: string } | undefined;
      if (row === undefined) throw new Refusal(404, "no such document");
      // The stored text is already JSON; splice it in rather than parsing it again.
      const body = `{"doc":${row.doc},"version":${JSON.stringify(row.version)},"isReadOnly":${access !== "edit"}}`;
      return sendText(response, 200, body, row.version);
    }

    if (request.method === "PUT") {
      accessTo(userId, documentId, "edit");
      const doc = await docFrom(request);
      const version = randomUUID();
      if (request.headers["if-none-match"] === "*") {
        if (insert.run(documentId, doc, version).changes !== 1) throw new Refusal(412, "the document already exists");
      } else {
        const baseVersion = /^"([^"]{1,128})"$/.exec(request.headers["if-match"] ?? "")?.[1];
        if (baseVersion === undefined) throw new Refusal(428, 'send If-Match: "<version>" or If-None-Match: *');
        if (replace.run(doc, version, documentId, baseVersion).changes !== 1) throw new Refusal(412, "the document has changed, or doesn't exist");
      }
      return send(response, 200, { version }, version);
    }

    throw new Refusal(405, "use GET or PUT");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof Refusal ? error.status : 500;
      if (status === 500) console.error(error);
      // Drain nothing more: the connection closes after a refusal, so an oversize body isn't read to its end.
      response.setHeader("Connection", "close");
      send(response, status, { error: error instanceof Refusal ? error.message : "internal error" });
    });
  });
  server.on("close", () => database.close());
  return server;
}

function send(response: ServerResponse, status: number, body: unknown, version?: string): void {
  sendText(response, status, JSON.stringify(body), version);
}

function sendText(response: ServerResponse, status: number, body: string, version?: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");
  if (version !== undefined) response.setHeader("ETag", `"${version}"`);
  response.end(body);
}
