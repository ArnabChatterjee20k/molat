// A plain REST backend for DocumentStore: one JSON file per document, a version per save, and bearer tokens.
// It answers the REST shape in docs/backend/document-store.md. Swap the files for your database and the token map
// for your own sign-in; the HTTP side stays the same.
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** Who a token belongs to. */
export interface User {
  readonly id: string;
}

export type Access = "edit" | "read" | "none";

export interface RestServerOptions {
  /** Where documents are stored, one file each. */
  readonly directory: string;
  /** Bearer token → user. Replace with your own sign-in check. */
  readonly users: ReadonlyMap<string, User>;
  /** What `user` may do with `documentId`. Default: every signed-in user may edit every document. */
  access?(user: User, documentId: string): Access;
  /** Largest document body accepted, in bytes. Default 8 MiB. */
  readonly maxDocumentBytes?: number;
  /** Deepest JSON nesting accepted in a document. Default 512. */
  readonly maxDepth?: number;
  /** Port to listen on; 0 (the default) picks a free one. */
  readonly port?: number;
}

export interface RestServer {
  readonly url: string;
  /** Stops at once, dropping open connections, the way a crash would. Everything a response confirmed is on disk. */
  crash(): Promise<void>;
}

interface StoredDocument {
  readonly version: string;
  readonly doc: unknown;
}

const documentIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function startRestServer(options: RestServerOptions): Promise<RestServer> {
  const maxDocumentBytes = options.maxDocumentBytes ?? 8 * 1024 * 1024;
  const maxDepth = options.maxDepth ?? 512;
  const accessFor = options.access ?? (() => "edit" as const);

  const fileOf = (documentId: string) => join(options.directory, `${documentId}.json`);

  function read(documentId: string): StoredDocument | undefined {
    try {
      return JSON.parse(readFileSync(fileOf(documentId), "utf8")) as StoredDocument;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  // Written to a temporary file, flushed, then renamed over the old one, so a crash leaves the old or the new file.
  function write(documentId: string, stored: StoredDocument): void {
    const temporary = `${fileOf(documentId)}.${randomUUID()}.tmp`;
    const descriptor = openSync(temporary, "w");
    try {
      writeSync(descriptor, JSON.stringify(stored));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, fileOf(documentId));
  }

  function userOf(request: IncomingMessage): User {
    const header = request.headers.authorization ?? "";
    const user = header.startsWith("Bearer ") ? options.users.get(header.slice(7)) : undefined;
    if (!user) throw new HttpError(401, "no valid credentials");
    return user;
  }

  function requireAccess(user: User, documentId: string, needs: "read" | "edit"): Access {
    const access = accessFor(user, documentId);
    if (access === "none") throw new HttpError(403, "no access to this document");
    if (needs === "edit" && access === "read") throw new HttpError(403, "read access only");
    return access;
  }

  async function readDocumentBody(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > maxDocumentBytes) throw new HttpError(413, "document over the size limit");
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!isNestedAtMost(text, maxDepth)) throw new HttpError(413, "document nested too deeply");
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new HttpError(400, "the body is not JSON");
    }
    if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { blocks?: unknown }).blocks)) {
      throw new HttpError(400, "the body is not a document");
    }
    return doc;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const user = userOf(request);
    if (url.pathname === "/documents" && request.method === "POST") {
      const doc = await readDocumentBody(request);
      const documentId = randomBytes(12).toString("base64url");
      requireAccess(user, documentId, "edit");
      const version = randomUUID();
      write(documentId, { version, doc });
      return send(response, 201, { documentId, version });
    }
    const match = /^\/documents\/([^/]+)$/.exec(url.pathname);
    const documentId = match ? decodeURIComponent(match[1]!) : "";
    if (!documentIdPattern.test(documentId)) throw new HttpError(404, "no such route");
    if (request.method === "GET") {
      const access = requireAccess(user, documentId, "read");
      const stored = read(documentId);
      if (!stored) throw new HttpError(404, "no such document");
      return send(response, 200, { doc: stored.doc, version: stored.version, ...(access === "read" ? { isReadOnly: true } : {}) });
    }
    if (request.method === "PUT") {
      requireAccess(user, documentId, "edit");
      const doc = await readDocumentBody(request);
      // Reading, comparing and writing run without an await in between, so two saves on one version can't both pass.
      const stored = read(documentId);
      const ifMatch = request.headers["if-match"];
      if (request.headers["if-none-match"] === "*") {
        if (stored) throw new HttpError(412, "the document already exists");
      } else if (typeof ifMatch === "string") {
        if (!stored) throw new HttpError(404, "no such document");
        if (stored.version !== ifMatch) throw new HttpError(412, "the document changed since that version");
      } else {
        throw new HttpError(428, "a save needs If-Match or If-None-Match");
      }
      const version = randomUUID();
      write(documentId, { version, doc });
      return send(response, 200, { version });
    }
    throw new HttpError(405, "method not allowed");
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      send(response, status, { error: error instanceof HttpError ? error.message : "internal error" });
      // A refused upload may still be streaming in: stop reading it.
      if (!request.complete) request.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    crash: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json", connection: status >= 400 ? "close" : "keep-alive" });
  response.end(JSON.stringify(body));
}

/** True when `text`'s brackets nest at most `maxDepth` deep, so JSON.parse and later readers never recurse further. */
export function isNestedAtMost(text: string, maxDepth: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (isInString) {
      if (code === 0x5c) index++; // a backslash escapes the next character
      else if (code === 0x22) isInString = false;
    } else if (code === 0x22) {
      isInString = true;
    } else if (code === 0x7b || code === 0x5b) {
      if (++depth > maxDepth) return false;
    } else if (code === 0x7d || code === 0x5d) {
      depth--;
    }
  }
  return true;
}
