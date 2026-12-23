// A stand-in for an Appwrite project, at the HTTP and WebSocket level, so the adapters run unchanged through the real
// `appwrite` web SDK. It covers only what the adapters use, with Appwrite's paths, response shapes, error types and
// permission rules:
//   GET /v1/account                                   the session's user, or 401
//   GET|POST /v1/tablesdb/:db/tables/:table/rows      queries: equal, greaterThan, orderAsc, orderDesc, limit
//   GET /v1/presences, PUT|DELETE /v1/presences/:id   expired logs are left out
//   POST /v1/storage/buckets/:bucket/files            multipart
//   OPTIONS                                           a browser's preflight, from any origin
//   WS  /v1/realtime                                  connected, authentication, subscribe, ping; events
// Tables have table-level permissions only (row security off), unique indexes, and string column sizes.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface MockUser {
  readonly id: string;
  readonly name: string;
  readonly labels: readonly string[];
}

interface TableRules {
  readonly read: readonly string[];
  readonly create: readonly string[];
  readonly unique: readonly (readonly string[])[];
  /** Largest string per column, in characters. */
  readonly sizes: Readonly<Record<string, number>>;
}

type Row = Record<string, unknown> & { $id: string; $sequence: string; $createdAt: string; $updatedAt: string };

interface Presence {
  $id: string;
  $createdAt: string;
  $updatedAt: string;
  $permissions: string[];
  userId: string;
  status: string;
  source: string;
  expiresAt: string;
  metadata: unknown;
}

interface Socket {
  readonly ws: WebSocket;
  user: MockUser | undefined;
  readonly subscriptions: Map<string, readonly string[]>;
}

export interface MockAppwrite {
  /** `http://127.0.0.1:<port>/v1` */
  readonly endpoint: string;
  readonly project: string;
  /** A session secret for a new user with these labels. */
  signIn(user: MockUser): string;
  /** While true, every request gets a 503, as during an outage. */
  setUnavailable(isUnavailable: boolean): void;
  /** Ends a session, as an expiry or a sign-out elsewhere would. */
  signOut(secret: string): void;
  /** Rows of a table, for tests that look behind the adapter. */
  rows(table: string): readonly Row[];
  close(): Promise<void>;
}

export interface MockAppwriteOptions {
  readonly databaseId: string;
  readonly tables: Readonly<Record<string, TableRules>>;
  readonly bucket: { readonly id: string; readonly maxFileBytes: number };
  /** Time as the project sees it, for presence expiry. */
  readonly now?: () => number;
}

class AppwriteError extends Error {
  readonly code: number;
  readonly type: string;
  constructor(code: number, type: string, message: string) {
    super(message);
    this.code = code;
    this.type = type;
  }
}

export async function startMockAppwrite(options: MockAppwriteOptions): Promise<MockAppwrite> {
  const project = "molat-test";
  const now = options.now ?? Date.now;
  const sessions = new Map<string, MockUser>();
  const tables = new Map<string, Row[]>(Object.keys(options.tables).map((table) => [table, []]));
  const presences = new Map<string, Presence>();
  const sockets = new Set<Socket>();
  let sequence = 0;
  let isUnavailable = false;

  const rolesOf = (user: MockUser | undefined): Set<string> =>
    new Set(user ? ["any", "users", `user:${user.id}`, ...user.labels.map((label) => `label:${label}`)] : ["any", "guests"]);
  const may = (user: MockUser | undefined, allowed: readonly string[]) => allowed.some((role) => rolesOf(user).has(role));
  const unauthorized = () => new AppwriteError(401, "user_unauthorized", "The current user is not authorized to perform the requested action.");

  function publish(channels: string[], events: string[], payload: unknown, canRead: (user: MockUser | undefined) => boolean): void {
    for (const socket of sockets) {
      if (!canRead(socket.user)) continue;
      const matched = [...socket.subscriptions].filter(([, subscribed]) => subscribed.some((channel) => channels.includes(channel))).map(([id]) => id);
      if (matched.length > 0) socket.ws.send(JSON.stringify({ type: "event", data: { events, channels, timestamp: new Date(now()).toISOString(), payload, subscriptions: matched } }));
    }
  }

  function queriesOf(url: URL): { method: string; attribute?: string; values?: unknown[] }[] {
    return [...url.searchParams].filter(([key]) => /^queries\[\d+\]$/.test(key)).map(([, value]) => JSON.parse(value) as { method: string; attribute?: string; values?: unknown[] });
  }

  function select(rows: readonly Row[], queries: ReturnType<typeof queriesOf>): Row[] {
    let found = [...rows];
    let limit = 25; // Appwrite's default page
    for (const query of queries) {
      const { method, attribute = "", values = [] } = query;
      if (method === "equal") found = found.filter((row) => values.includes(row[attribute]));
      else if (method === "greaterThan") found = found.filter((row) => (row[attribute] as number) > (values[0] as number));
      else if (method === "orderAsc") found.sort((a, b) => (a[attribute] as number) - (b[attribute] as number));
      else if (method === "orderDesc") found.sort((a, b) => (b[attribute] as number) - (a[attribute] as number));
      else if (method === "limit") limit = values[0] as number;
      else throw new AppwriteError(400, "general_query_invalid", `the mock has no ${method} query`);
    }
    return found.slice(0, limit);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter((part) => part !== "").map(decodeURIComponent);
    if (isUnavailable) throw new AppwriteError(503, "general_server_error", "Service unavailable.");
    if (parts[0] !== "v1" || request.headers["x-appwrite-project"] !== project) throw new AppwriteError(404, "project_not_found", "unknown project");
    const user = sessions.get(String(request.headers["x-appwrite-session"] ?? ""));
    const route = `${request.method} ${parts.slice(1).map((part, index) => (index % 2 === 1 ? ":" : part)).join("/")}`;

    if (route === "GET account") {
      if (!user) throw new AppwriteError(401, "general_unauthorized_scope", "User (role: guests) missing scopes ([account])");
      return send(response, 200, { $id: user.id, name: user.name, labels: user.labels, status: true });
    }

    if (route === "GET tablesdb/:/tables/:/rows" || route === "POST tablesdb/:/tables/:/rows") {
      const [, , databaseId, , tableId] = parts;
      const rules = options.tables[tableId!];
      const rows = tables.get(tableId!);
      if (databaseId !== options.databaseId || !rules || !rows) throw new AppwriteError(404, "table_not_found", "Table with the requested ID could not be found.");
      if (request.method === "GET") {
        if (!may(user, rules.read)) throw unauthorized();
        const found = select(rows, queriesOf(url));
        return send(response, 200, { total: found.length, rows: found });
      }
      if (!may(user, rules.create)) throw unauthorized();
      const { rowId, data } = (await jsonOf(request)) as { rowId: string; data: Record<string, unknown> };
      for (const [column, value] of Object.entries(data)) {
        const size = rules.sizes[column];
        if (typeof value === "string" && size !== undefined && value.length > size) throw new AppwriteError(400, "row_invalid_structure", `Invalid document structure: Attribute "${column}" has invalid format.`);
      }
      const clash = rules.unique.some((columns) => rows.some((row) => columns.every((column) => row[column] === data[column])));
      if (clash || rows.some((row) => row.$id === rowId)) throw new AppwriteError(409, "row_already_exists", "Row with the requested ID already exists.");
      const at = new Date(now()).toISOString();
      const row: Row = { ...data, $id: rowId, $sequence: String(++sequence), $tableId: tableId, $databaseId: databaseId, $createdAt: at, $updatedAt: at, $permissions: [] };
      rows.push(row);
      const base = `tablesdb.${databaseId}.tables.${tableId}.rows`;
      publish(["rows", base, `${base}.${rowId}`], [`${base}.${rowId}.create`, `${base}.*.create`], row, (reader) => may(reader, rules.read));
      return send(response, 201, row);
    }

    if (route === "GET presences") {
      if (!user) throw unauthorized();
      let visible = [...presences.values()].filter((log) => Date.parse(log.expiresAt) > now() && canRead(user, log));
      let limit = 25; // Appwrite's default page
      for (const { method, values = [] } of queriesOf(url)) {
        if (method === "limit") limit = values[0] as number;
        else if (method === "cursorAfter") visible = visible.slice(visible.findIndex((log) => log.$id === values[0]) + 1);
        else throw new AppwriteError(400, "general_query_invalid", `the mock has no ${method} query on presences`);
      }
      visible = visible.slice(0, limit);
      return send(response, 200, { total: visible.length, presences: visible });
    }

    if (route === "PUT presences/:" || route === "DELETE presences/:") {
      if (!user) throw unauthorized();
      const presenceId = parts[2]!;
      const existing = presences.get(presenceId);
      if (existing && existing.userId !== user.id) throw unauthorized();
      if (request.method === "DELETE") {
        if (!existing) throw new AppwriteError(404, "presence_not_found", "Presence with the requested ID could not be found.");
        presences.delete(presenceId);
        publishPresence(existing, "delete");
        return send(response, 204);
      }
      const body = (await jsonOf(request)) as { status: string; permissions?: string[]; expiresAt?: string; metadata?: unknown };
      const permissions = body.permissions ?? [`read("user:${user.id}")`, `update("user:${user.id}")`, `delete("user:${user.id}")`];
      // Appwrite lets a user grant permissions only to roles they have.
      const roles = rolesOf(user);
      for (const permission of permissions) {
        const role = /^\w+\("([^"]+)"\)$/.exec(permission)?.[1];
        if (role === undefined || !roles.has(role)) throw new AppwriteError(401, "user_unauthorized", `Permissions must be one of: (${[...roles].join(", ")})`);
      }
      const at = new Date(now()).toISOString();
      const log: Presence = {
        $id: presenceId,
        $createdAt: existing?.$createdAt ?? at,
        $updatedAt: at,
        $permissions: permissions,
        userId: user.id,
        status: body.status,
        source: "client",
        expiresAt: body.expiresAt ?? new Date(now() + 60_000).toISOString(),
        metadata: body.metadata ?? null,
      };
      presences.set(presenceId, log);
      publishPresence(log, "upsert");
      return send(response, 200, log);
    }

    if (request.method === "POST" && parts.length === 5 && parts[1] === "storage" && parts[2] === "buckets" && parts[4] === "files") {
      if (!user) throw unauthorized();
      if (parts[3] !== options.bucket.id) throw new AppwriteError(404, "storage_bucket_not_found", "Storage bucket with the requested ID could not be found.");
      const form = await new Request("http://localhost", { method: "POST", headers: request.headers as Record<string, string>, body: request as unknown as ReadableStream, duplex: "half" } as RequestInit).formData();
      const file = form.get("file");
      if (!(file instanceof File)) throw new AppwriteError(400, "storage_file_empty", "Empty file passed to the endpoint.");
      if (file.size > options.bucket.maxFileBytes) throw new AppwriteError(400, "storage_invalid_file_size", "File size not allowed.");
      return send(response, 201, { $id: String(form.get("fileId")), bucketId: options.bucket.id, name: file.name, sizeOriginal: file.size, mimeType: file.type });
    }

    throw new AppwriteError(404, "general_route_not_found", "The requested route was not found.");
  }

  function canRead(user: MockUser | undefined, log: Presence): boolean {
    const roles = rolesOf(user);
    return log.$permissions.some((permission) => permission.startsWith("read(") && roles.has(/^\w+\("([^"]+)"\)$/.exec(permission)?.[1] ?? ""));
  }

  function publishPresence(log: Presence, action: "upsert" | "delete"): void {
    publish(["presences", `presences.${log.$id}`], [`presences.${log.$id}.${action}`, `presences.*.${action}`], log, (reader) => canRead(reader, log));
  }

  const server: Server = createServer((request, response) => {
    // Appwrite answers a browser on an origin added to the project as a web platform with these; the mock allows any.
    const { origin } = request.headers;
    if (origin !== undefined) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Allow-Credentials", "true");
      response.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
      response.setHeader("Access-Control-Allow-Headers", String(request.headers["access-control-request-headers"] ?? ""));
    }
    if (request.method === "OPTIONS") return send(response, 204);
    handle(request, response).catch((error: unknown) => {
      if (!(error instanceof AppwriteError)) console.error(error);
      const { code, type, message } = error instanceof AppwriteError ? error : new AppwriteError(500, "general_unknown", "Server Error");
      send(response, code, { message, code, type, version: "mock" });
    });
  });

  const realtime = new WebSocketServer({ server, path: "/v1/realtime" });
  realtime.on("connection", (ws) => {
    const socket: Socket = { ws, user: undefined, subscriptions: new Map() };
    sockets.add(socket);
    ws.on("close", () => sockets.delete(socket));
    ws.send(JSON.stringify({ type: "connected", data: { channels: [], user: null } }));
    ws.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as { type: string; data: unknown };
      if (message.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
      if (message.type === "authentication") {
        socket.user = sessions.get((message.data as { session?: string }).session ?? "");
        return ws.send(JSON.stringify({ type: "response", data: { to: "authentication", success: socket.user !== undefined, user: socket.user ?? null } }));
      }
      if (message.type === "subscribe") {
        for (const { subscriptionId, channels } of message.data as { subscriptionId: string; channels: string[] }[]) socket.subscriptions.set(subscriptionId, channels);
        return ws.send(JSON.stringify({ type: "response", data: { to: "subscribe", success: true } }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    project,
    signIn(user) {
      const secret = randomUUID();
      sessions.set(secret, user);
      return secret;
    },
    setUnavailable: (value) => void (isUnavailable = value),
    signOut: (secret) => void sessions.delete(secret),
    rows: (table) => tables.get(table) ?? [],
    async close() {
      for (const socket of sockets) socket.ws.terminate();
      realtime.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function jsonOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  response.statusCode = status;
  if (body === undefined || status === 204) {
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
}
