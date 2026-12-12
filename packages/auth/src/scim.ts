// SCIM 2.0 provisioning (RFC 7643, RFC 7644): /Users and /Groups over a storage interface.
import { createHash, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@molat/engine";
import { contentHash, type AuditEntry, type AuditLog } from "./audit.ts";
import type { RequestHandler } from "./sign-in.ts";

export interface ScimMeta {
  readonly resourceType: "User" | "Group";
  readonly created: string;
  readonly lastModified: string;
}

export interface ScimUser {
  readonly id: string;
  readonly externalId?: string;
  readonly userName: string;
  readonly name?: { readonly givenName?: string; readonly familyName?: string; readonly formatted?: string };
  readonly displayName?: string;
  readonly emails?: readonly { readonly value: string; readonly type?: string; readonly primary?: boolean }[];
  readonly active: boolean;
  readonly meta: ScimMeta;
}

export interface ScimGroup {
  readonly id: string;
  readonly externalId?: string;
  readonly displayName: string;
  readonly members: readonly { readonly value: string; readonly display?: string }[];
  readonly meta: ScimMeta;
}

/** An `attribute eq "value"` filter; the attribute is one the collection can be searched by. */
export interface ScimEquals {
  readonly attribute: string;
  readonly value: string;
}

/**
 * Stored users or groups. Implementations compare `userName` and `displayName` case-insensitively.
 * Each change comes with the audit entry that records it: a store writes both or neither (e.g. in one
 * database transaction), so no change goes unaudited and no audit event describes a change that failed.
 */
export interface ScimCollection<T extends { readonly id: string }> {
  get(id: string): Promise<T | undefined>;
  /** Matching resources in a stable order, `startIndex` counted from 1. */
  list(filter: ScimEquals | undefined, page: { readonly startIndex: number; readonly count: number }): Promise<{ readonly total: number; readonly resources: readonly T[] }>;
  /** Stores a new resource. Returns false, storing nothing, when its unique name is taken. */
  insert(resource: T, audit: AuditEntry): Promise<boolean>;
  /** Replaces a stored resource. Returns false, storing nothing, when the id is unknown or the new unique name is taken. */
  replace(resource: T, audit: AuditEntry): Promise<boolean>;
  /** Returns false, storing nothing, when the id is unknown. */
  remove(id: string, audit: AuditEntry): Promise<boolean>;
}

export interface ScimStore {
  readonly users: ScimCollection<ScimUser>;
  readonly groups: ScimCollection<ScimGroup>;
}

/** Users and groups held in memory, for tests and development. Changes are recorded in `audit` when given. */
export class InMemoryScimStore implements ScimStore {
  readonly users: ScimCollection<ScimUser>;
  readonly groups: ScimCollection<ScimGroup>;

  constructor(audit?: AuditLog) {
    this.users = new InMemoryCollection<ScimUser>((user) => user.userName, audit);
    this.groups = new InMemoryCollection<ScimGroup>((group) => group.displayName, audit);
  }
}

class InMemoryCollection<T extends { readonly id: string }> implements ScimCollection<T> {
  readonly #items = new Map<string, T>();
  readonly #uniqueName: (item: T) => string;
  readonly #audit: AuditLog | undefined;

  constructor(uniqueName: (item: T) => string, audit: AuditLog | undefined) {
    this.#uniqueName = uniqueName;
    this.#audit = audit;
  }

  async get(id: string): Promise<T | undefined> {
    return this.#items.get(id);
  }

  async list(filter: ScimEquals | undefined, page: { startIndex: number; count: number }) {
    const matches = [...this.#items.values()].filter((item) => !filter || matchesFilter(item, filter));
    return { total: matches.length, resources: matches.slice(page.startIndex - 1, page.startIndex - 1 + page.count) };
  }

  async insert(item: T, audit: AuditEntry): Promise<boolean> {
    if (this.#items.has(item.id) || this.#isNameTaken(item)) return false;
    return this.#write(item.id, item, audit);
  }

  async replace(item: T, audit: AuditEntry): Promise<boolean> {
    if (!this.#items.has(item.id) || this.#isNameTaken(item)) return false;
    return this.#write(item.id, item, audit);
  }

  async remove(id: string, audit: AuditEntry): Promise<boolean> {
    if (!this.#items.has(id)) return false;
    return this.#write(id, undefined, audit);
  }

  /** Applies the change, then records it; undoes the change if recording fails. */
  async #write(id: string, item: T | undefined, audit: AuditEntry): Promise<boolean> {
    const previous = this.#items.get(id);
    if (item) this.#items.set(id, item);
    else this.#items.delete(id);
    try {
      await this.#audit?.append(audit);
    } catch (error) {
      if (previous) this.#items.set(id, previous);
      else this.#items.delete(id);
      throw error;
    }
    return true;
  }

  #isNameTaken(item: T): boolean {
    const name = this.#uniqueName(item).toLowerCase();
    for (const other of this.#items.values()) if (other.id !== item.id && this.#uniqueName(other).toLowerCase() === name) return true;
    return false;
  }
}

function matchesFilter(item: object, { attribute, value }: ScimEquals): boolean {
  const actual = (item as Record<string, unknown>)[attribute];
  if (typeof actual !== "string") return false;
  return attribute === "externalId" ? actual === value : actual.toLowerCase() === value.toLowerCase();
}

export interface ScimHandlerOptions {
  readonly store: ScimStore;
  /** The bearer token the identity provider sends. At least 32 characters. */
  readonly bearerToken: string;
  /** Where the handler is mounted, e.g. `https://molat.example.com/scim/v2`. Used for paths and `meta.location`. */
  readonly baseUrl: string;
  readonly clock?: () => Date;
}

const SCHEMA = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  group: "urn:ietf:params:scim:schemas:core:2.0:Group",
  list: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  patch: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
} as const;

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

/** A SCIM 2.0 request handler for `/Users` and `/Groups`: create, get, list (with an `eq` filter), patch, delete. */
export function createScimHandler(options: ScimHandlerOptions): RequestHandler {
  if (options.bearerToken.length < 32) throw new Error("the SCIM bearer token must be at least 32 characters");
  const expectedToken = digest(options.bearerToken);
  const base = new URL(options.baseUrl.replace(/\/$/, ""));
  const clock = options.clock ?? (() => new Date());

  return async (request) => {
    try {
      if (!isAuthorized(request, expectedToken)) throw new ScimError(401, "a valid bearer token is required");
      const url = new URL(request.url);
      if (!url.pathname.startsWith(base.pathname + "/")) throw new ScimError(404, "not found");
      const [collectionName, id, ...rest] = url.pathname.slice(base.pathname.length + 1).split("/");
      if (rest.length > 0 || (collectionName !== "Users" && collectionName !== "Groups")) throw new ScimError(404, "not found");
      const context: Context = { options, base, clock, requestId: request.headers.get("x-request-id") ?? crypto.randomUUID() };
      const resourceId = id ? decodedId(id) : undefined;
      return collectionName === "Users" ? await route(users, resourceId, request, context) : await route(groups, resourceId, request, context);
    } catch (error) {
      if (error instanceof ScimError) return scimError(error);
      throw error;
    }
  };
}

async function route<T extends { readonly id: string; readonly meta: ScimMeta }>(kind: ResourceKind<T>, id: string | undefined, request: Request, context: Context): Promise<Response> {
  if (id === undefined) {
    if (request.method === "GET") return list(kind, new URL(request.url).searchParams, context);
    if (request.method === "POST") return create(kind, await readJson(request), context);
  } else {
    if (request.method === "GET") return scimJson(200, kind.present(await found(kind.collection(context.options.store), id), context.base));
    if (request.method === "PATCH") return patch(kind, id, await readJson(request), context);
    if (request.method === "DELETE") return remove(kind, id, context);
  }
  throw new ScimError(405, `${request.method} is not supported here`);
}

interface Context {
  readonly options: ScimHandlerOptions;
  readonly base: URL;
  readonly clock: () => Date;
  readonly requestId: string;
}

/** What differs between users and groups. */
interface ResourceKind<T extends { readonly id: string; readonly meta: ScimMeta }> {
  readonly resourceType: ScimMeta["resourceType"];
  readonly filterable: readonly string[];
  collection(store: ScimStore): ScimCollection<T>;
  /** Builds a resource from a request body, keeping `id` and `meta`. */
  fromBody(body: Record<string, unknown>, id: string, meta: ScimMeta): T;
  /** Applies one PATCH operation to the resource's attributes. */
  applyPatch(attributes: Record<string, unknown>, op: PatchOperation): void;
  present(resource: T, base: URL): Record<string, unknown>;
}

interface PatchOperation {
  readonly op: "add" | "replace" | "remove";
  readonly path?: string;
  readonly value?: unknown;
}

const USER_PATHS = ["userName", "externalId", "displayName", "active", "name", "emails"];
const NAME_PARTS = ["givenName", "familyName", "formatted"];

const users: ResourceKind<ScimUser> = {
  resourceType: "User",
  filterable: ["userName", "externalId"],
  collection: (store) => store.users,
  fromBody(body, id, meta) {
    const userName = body["userName"];
    if (typeof userName !== "string" || userName.trim() === "") throw invalidValue("userName is required");
    return {
      id,
      userName,
      ...optionalString(body, "externalId"),
      ...optionalString(body, "displayName"),
      ...(body["name"] !== undefined ? { name: nameOf(body["name"]) } : {}),
      ...(body["emails"] !== undefined ? { emails: emailsOf(body["emails"]) } : {}),
      active: body["active"] === undefined ? true : booleanOf(body["active"], "active"),
      meta,
    };
  },
  applyPatch(attributes, { op, path, value }) {
    if (path === undefined) {
      if (op === "remove") throw new ScimError(400, "remove needs a path", "noTarget");
      // Keys may be paths such as "name.givenName", as Microsoft Entra sends them.
      for (const [key, change] of Object.entries(objectOf(value, "value"))) users.applyPatch(attributes, { op, path: key, value: change });
      return;
    }
    path = path.startsWith(SCHEMA.user + ":") ? path.slice(SCHEMA.user.length + 1) : path;
    if (op === "remove" && path === "active") throw invalidValue("active cannot be removed; set it to false");
    const emailOfType = /^emails\[type eq "([^"]*)"\](\.value)?$/.exec(path);
    if (emailOfType || path === "emails") {
      attributes["emails"] = patchedEmails(emailsOf(attributes["emails"] ?? []), op, value, emailOfType?.[1], Boolean(emailOfType?.[2]));
      return;
    }
    const [head, sub, ...more] = path.split(".");
    // Attributes Molat does not keep (title, phoneNumbers, the enterprise extension...) are ignored, so a
    // batch that also changes `active` still applies.
    if (!head || more.length > 0 || !USER_PATHS.includes(head) || (sub && (head !== "name" || !NAME_PARTS.includes(sub)))) return;
    if (sub) {
      const name = { ...(attributes["name"] as Record<string, unknown> | undefined) };
      if (op === "remove") delete name[sub];
      else name[sub] = value;
      attributes["name"] = name;
    } else if (op === "remove") {
      delete attributes[head];
    } else {
      attributes[head] = value;
    }
  },
  present(user, base) {
    return { schemas: [SCHEMA.user], ...user, meta: { ...user.meta, location: `${base.href}/Users/${encodeURIComponent(user.id)}` } };
  },
};

const groups: ResourceKind<ScimGroup> = {
  resourceType: "Group",
  filterable: ["displayName", "externalId"],
  collection: (store) => store.groups,
  fromBody(body, id, meta) {
    const displayName = body["displayName"];
    if (typeof displayName !== "string" || displayName.trim() === "") throw invalidValue("displayName is required");
    return { id, displayName, ...optionalString(body, "externalId"), members: membersOf(body["members"] ?? []), meta };
  },
  applyPatch(attributes, { op, path, value }) {
    const members = membersOf(attributes["members"] ?? []);
    if (path === undefined) {
      if (op === "remove") throw new ScimError(400, "remove needs a path", "noTarget");
      const changes = objectOf(value, "value");
      for (const [key, change] of Object.entries(changes)) {
        if (key === "members") attributes["members"] = op === "add" ? union(members, membersOf(change)) : membersOf(change);
        else attributes[key] = change;
      }
      return;
    }
    const memberFilter = /^members\[value eq "([^"]*)"\]$/.exec(path);
    if (memberFilter && op === "remove") {
      attributes["members"] = members.filter((member) => member.value !== memberFilter[1]);
    } else if (path === "members") {
      if (op === "add") attributes["members"] = union(members, membersOf(value));
      else if (op === "replace") attributes["members"] = membersOf(value);
      else {
        // Without a value every member goes; with one (as Microsoft Entra sends), only those listed.
        const leaving = value === undefined ? undefined : new Set(membersOf(value).map((member) => member.value));
        attributes["members"] = leaving ? members.filter((member) => !leaving.has(member.value)) : [];
      }
    } else if ((path === "displayName" || path === "externalId") && op !== "remove") {
      attributes[path] = value;
    } else if (path === "externalId") {
      delete attributes[path];
    }
    // Other attributes are not kept, and are ignored like the user attributes above.
  },
  present(group, base) {
    return { schemas: [SCHEMA.group], ...group, meta: { ...group.meta, location: `${base.href}/Groups/${encodeURIComponent(group.id)}` } };
  },
};

async function list<T extends { readonly id: string; readonly meta: ScimMeta }>(kind: ResourceKind<T>, params: URLSearchParams, { options, base }: Context): Promise<Response> {
  const filter = parseFilter(params.get("filter"), kind.filterable);
  const startIndex = Math.max(1, integerParam(params, "startIndex") ?? 1);
  const count = Math.min(MAX_PAGE_SIZE, Math.max(0, integerParam(params, "count") ?? DEFAULT_PAGE_SIZE));
  const page = await kind.collection(options.store).list(filter, { startIndex, count });
  return scimJson(200, {
    schemas: [SCHEMA.list],
    totalResults: page.total,
    startIndex,
    itemsPerPage: page.resources.length,
    Resources: page.resources.map((resource) => kind.present(resource, base)),
  });
}

async function create<T extends { readonly id: string; readonly meta: ScimMeta }>(kind: ResourceKind<T>, body: Record<string, unknown>, context: Context): Promise<Response> {
  const now = context.clock().toISOString();
  const resource = kind.fromBody(body, crypto.randomUUID(), { resourceType: kind.resourceType, created: now, lastModified: now });
  const audit = await auditEntry(context, `scim.${kind.resourceType.toLowerCase()}.create`, resource.id, undefined, resource);
  if (!(await kind.collection(context.options.store).insert(resource, audit))) throw new ScimError(409, `a ${kind.resourceType} with that name exists`, "uniqueness");
  const presented = kind.present(resource, context.base);
  const response = scimJson(201, presented);
  response.headers.set("location", (presented["meta"] as { location: string }).location);
  return response;
}

async function patch<T extends { readonly id: string; readonly meta: ScimMeta }>(kind: ResourceKind<T>, id: string, body: Record<string, unknown>, context: Context): Promise<Response> {
  const collection = kind.collection(context.options.store);
  const before = await found(collection, id);
  const schemas = body["schemas"];
  if (!Array.isArray(schemas) || !schemas.includes(SCHEMA.patch)) throw invalidValue(`a PATCH body must use the ${SCHEMA.patch} schema`);
  const operations = body["Operations"];
  if (!Array.isArray(operations) || operations.length === 0) throw invalidValue("Operations must be a non-empty list");
  const { id: _id, meta: _meta, ...attributes } = structuredClone(before) as Record<string, unknown>;
  for (const raw of operations) kind.applyPatch(attributes, patchOperationOf(raw));
  const after = kind.fromBody(attributes, before.id, { ...before.meta, lastModified: context.clock().toISOString() });
  const audit = await auditEntry(context, `scim.${kind.resourceType.toLowerCase()}.update`, id, before, after);
  if (!(await collection.replace(after, audit))) throw new ScimError(409, `a ${kind.resourceType} with that name exists`, "uniqueness");
  return scimJson(200, kind.present(after, context.base));
}

async function remove<T extends { readonly id: string; readonly meta: ScimMeta }>(kind: ResourceKind<T>, id: string, context: Context): Promise<Response> {
  const collection = kind.collection(context.options.store);
  const before = await found(collection, id);
  const audit = await auditEntry(context, `scim.${kind.resourceType.toLowerCase()}.delete`, id, before, undefined);
  if (!(await collection.remove(id, audit))) throw new ScimError(404, `${kind.resourceType} ${id} not found`);
  return new Response(null, { status: 204 });
}

/** The audit entry for a SCIM change, made by the actor `{ kind: "system", id: "scim" }`. */
async function auditEntry(context: Context, action: string, id: string, before: object | undefined, after: object | undefined): Promise<AuditEntry> {
  return {
    actor: { kind: "system", id: "scim" },
    action,
    resource: { kind: action.split(".")[1]!, id },
    ...(before ? { beforeHash: await contentHash(before as JsonValue) } : {}),
    ...(after ? { afterHash: await contentHash(after as JsonValue) } : {}),
    requestId: context.requestId,
  };
}

function decodedId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ScimError(404, "not found");
  }
}

async function found<T extends { readonly id: string }>(collection: ScimCollection<T>, id: string): Promise<T> {
  const resource = await collection.get(id);
  if (!resource) throw new ScimError(404, `${id} not found`);
  return resource;
}

function parseFilter(filter: string | null, filterable: readonly string[]): ScimEquals | undefined {
  if (filter === null) return undefined;
  const match = /^\s*(\w+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match || !filterable.includes(match[1]!)) {
    throw new ScimError(400, `only ${filterable.map((a) => `${a} eq "..."`).join(" or ")} filters are supported`, "invalidFilter");
  }
  try {
    return { attribute: match[1]!, value: JSON.parse(`"${match[2]}"`) as string };
  } catch {
    throw new ScimError(400, "the filter value is not a valid string", "invalidFilter");
  }
}

function patchOperationOf(raw: unknown): PatchOperation {
  const operation = objectOf(raw, "operation");
  const op = typeof operation["op"] === "string" ? operation["op"].toLowerCase() : "";
  if (op !== "add" && op !== "replace" && op !== "remove") throw invalidValue(`unknown PATCH op ${String(operation["op"])}`);
  const path = operation["path"];
  if (path !== undefined && typeof path !== "string") throw new ScimError(400, "path must be a string", "invalidPath");
  return { op, ...(path !== undefined ? { path } : {}), ...("value" in operation ? { value: operation["value"] } : {}) };
}

function isAuthorized(request: Request, expected: Buffer): boolean {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer (.+)$/i.exec(header);
  return match !== null && timingSafeEqual(digest(match[1]!), expected);
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    return objectOf(await request.json(), "body");
  } catch (error) {
    if (error instanceof ScimError) throw error;
    throw invalidValue("the body is not JSON");
  }
}

function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidValue(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string): Record<string, string> {
  const value = body[key];
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") throw invalidValue(`${key} must be a string`);
  return { [key]: value };
}

function booleanOf(value: unknown, what: string): boolean {
  if (typeof value === "boolean") return value;
  // Some identity providers send booleans as strings.
  if (value === "true" || value === "True") return true;
  if (value === "false" || value === "False") return false;
  throw invalidValue(`${what} must be a boolean`);
}

function nameOf(value: unknown): NonNullable<ScimUser["name"]> {
  const name = objectOf(value, "name");
  const parts: Record<string, string> = {};
  for (const key of NAME_PARTS) {
    if (name[key] === undefined || name[key] === null) continue;
    if (typeof name[key] !== "string") throw invalidValue(`name.${key} must be a string`);
    parts[key] = name[key];
  }
  return parts;
}

function emailsOf(value: unknown): NonNullable<ScimUser["emails"]> {
  if (!Array.isArray(value)) throw invalidValue("emails must be a list");
  return value.map((entry) => {
    const email = objectOf(entry, "email");
    if (typeof email["value"] !== "string") throw invalidValue("each email needs a value");
    return {
      value: email["value"],
      ...(typeof email["type"] === "string" ? { type: email["type"] } : {}),
      ...(email["primary"] !== undefined ? { primary: booleanOf(email["primary"], "primary") } : {}),
    };
  });
}

/** Applies a PATCH to `emails`, or to the email of one `type` (`emails[type eq "work"].value`). */
function patchedEmails(emails: NonNullable<ScimUser["emails"]>, op: PatchOperation["op"], value: unknown, type: string | undefined, isValuePath: boolean): ScimUser["emails"] {
  if (type === undefined) {
    if (op === "remove") return [];
    const given = emailsOf(value);
    if (op === "replace") return given;
    return [...emails, ...given.filter((email) => !emails.some((existing) => existing.value === email.value))];
  }
  if (op === "remove") return emails.filter((email) => email.type !== type);
  if (!isValuePath) throw new ScimError(400, `use emails[type eq "${type}"].value to set an email`, "invalidPath");
  if (typeof value !== "string") throw invalidValue("an email value must be a string");
  if (!emails.some((email) => email.type === type)) return [...emails, { value, type }];
  return emails.map((email) => (email.type === type ? { ...email, value } : email));
}

function membersOf(value: unknown): ScimGroup["members"] {
  if (!Array.isArray(value)) throw invalidValue("members must be a list");
  return value.map((entry) => {
    const member = objectOf(entry, "member");
    if (typeof member["value"] !== "string") throw invalidValue("each member needs a value");
    return { value: member["value"], ...(typeof member["display"] === "string" ? { display: member["display"] } : {}) };
  });
}

function union(members: ScimGroup["members"], added: ScimGroup["members"]): ScimGroup["members"] {
  const seen = new Set(members.map((member) => member.value));
  return [...members, ...added.filter((member) => !seen.has(member.value) && seen.add(member.value))];
}

function integerParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw invalidValue(`${name} must be an integer`);
  return value;
}

function invalidValue(message: string): ScimError {
  return new ScimError(400, message, "invalidValue");
}

function scimJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/scim+json" } });
}

function scimError(error: ScimError): Response {
  const response = scimJson(error.status, {
    schemas: [SCHEMA.error],
    status: String(error.status),
    ...(error.scimType ? { scimType: error.scimType } : {}),
    detail: error.message,
  });
  if (error.status === 401) response.headers.set("www-authenticate", 'Bearer realm="scim"');
  return response;
}
