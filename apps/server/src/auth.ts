import { createHmac, timingSafeEqual } from "node:crypto";

/** What a connection may do with a document. Over a WebSocket only `edit` may change the document today; over MCP, `comment` and `suggest` may use the tools that comment and suggest. */
export type Access = "read" | "comment" | "suggest" | "edit";

export const accessLevels: readonly Access[] = ["read", "comment", "suggest", "edit"];

/** What kind of actor is connecting; the same values as `Actor.kind` in @molat/engine. */
export type ActorKind = "user" | "agent" | "system";

export const actorKinds: readonly ActorKind[] = ["user", "agent", "system"];

/** The outcome of a successful authorization: who is connecting and what they may do. */
export interface Authorization {
  actor: string;
  /** Shown to other clients in presence. Absent means "user": a client can't make itself an agent. */
  kind?: ActorKind;
  access: Access;
  /** Epoch milliseconds after which the connection must stop being served. */
  expiresAt?: number;
}

/**
 * Decides whether `token` grants access to `documentId`. Resolve `null` to refuse.
 * Plug in your own (session lookup, OIDC, an API call) by passing it to `createCollabServer`.
 */
export type Authorize = (token: string, documentId: string) => Promise<Authorization | null>;

/** Claims carried by a dev token. `doc` is a document id or "*" for every document. */
export interface TokenClaims {
  sub: string;
  doc: string;
  access: Access;
  /** Expiry in epoch seconds, as in JWT. Required. */
  exp: number;
  /** Optional; "user" when absent. */
  kind?: ActorKind;
}

/** Whether `access` includes all that `needed` allows: each level allows what the ones before it do. */
export function allows(access: Access, needed: Access): boolean {
  return accessLevels.indexOf(access) >= accessLevels.indexOf(needed);
}

export function canEdit(access: Access): boolean {
  return access === "edit";
}

/** Signs an HS256 JWT. For development, tests and backends that share the secret. */
export function signToken(secret: string, claims: TokenClaims): string {
  const header = encodeSegment({ alg: "HS256", typ: "JWT" });
  const payload = encodeSegment(claims);
  return `${header}.${payload}.${sign(secret, `${header}.${payload}`).toString("base64url")}`;
}

/** The dev authorizer: verifies HS256 JWTs signed with a shared secret. */
export function createTokenAuthorizer(secret: string, now: () => number = Date.now): Authorize {
  return async (token, documentId) => {
    const claims = verifyToken(secret, token, now());
    if (!claims) return null;
    if (claims.doc !== "*" && claims.doc !== documentId) return null;
    return { actor: claims.sub, access: claims.access, expiresAt: claims.exp * 1000, ...(claims.kind ? { kind: claims.kind } : {}) };
  };
}

function verifyToken(secret: string, token: string, nowMs: number): TokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  const expected = sign(secret, `${header}.${payload}`);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const headerJson = decodeSegment(header);
  if (!isRecord(headerJson) || headerJson.alg !== "HS256") return null;
  const claims = decodeSegment(payload);
  if (!isRecord(claims)) return null;
  const { sub, doc, access, exp, kind } = claims;
  if (typeof sub !== "string" || sub === "") return null;
  if (typeof doc !== "string" || doc === "") return null;
  if (typeof access !== "string" || !accessLevels.includes(access as Access)) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp) || exp * 1000 <= nowMs) return null;
  if (kind !== undefined && (typeof kind !== "string" || !actorKinds.includes(kind as ActorKind))) return null;
  return { sub, doc, access: access as Access, exp, ...(kind ? { kind: kind as ActorKind } : {}) };
}

function sign(secret: string, input: string): Buffer {
  return createHmac("sha256", secret).update(input).digest();
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
