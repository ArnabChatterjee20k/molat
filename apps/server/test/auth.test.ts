import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTokenAuthorizer, signToken } from "../src/auth.ts";

const secret = "test-secret-test-secret-test-secret";
const now = Date.UTC(2026, 11, 12);
const inOneHour = now / 1000 + 3600;
const authorize = createTokenAuthorizer(secret, () => now);

describe("createTokenAuthorizer", () => {
  it("accepts a valid token for its document", async () => {
    const token = signToken(secret, { sub: "alice", doc: "doc-1", access: "edit", exp: inOneHour });
    expect(await authorize(token, "doc-1")).toEqual({ actor: "alice", access: "edit", expiresAt: inOneHour * 1000 });
  });

  it("accepts a wildcard token for any document", async () => {
    const token = signToken(secret, { sub: "bot", doc: "*", access: "read", exp: inOneHour });
    expect(await authorize(token, "anything")).toMatchObject({ actor: "bot", access: "read" });
  });

  it("carries an agent kind from the token, and refuses an unknown kind", async () => {
    const agent = signToken(secret, { sub: "bot", doc: "*", access: "edit", exp: inOneHour, kind: "agent" });
    expect(await authorize(agent, "doc-1")).toMatchObject({ actor: "bot", kind: "agent" });
    expect(await authorize(handMadeToken({ alg: "HS256" }, { sub: "a", doc: "*", access: "edit", exp: inOneHour, kind: "admin" }), "d")).toBeNull();
  });

  it("refuses a token for another document", async () => {
    const token = signToken(secret, { sub: "alice", doc: "doc-1", access: "edit", exp: inOneHour });
    expect(await authorize(token, "doc-2")).toBeNull();
  });

  it("refuses a token signed with another secret", async () => {
    const token = signToken("another-secret-another-secret-xx", { sub: "alice", doc: "*", access: "edit", exp: inOneHour });
    expect(await authorize(token, "doc-1")).toBeNull();
  });

  it("refuses an expired token", async () => {
    const token = signToken(secret, { sub: "alice", doc: "*", access: "edit", exp: now / 1000 - 1 });
    expect(await authorize(token, "doc-1")).toBeNull();
  });

  it("refuses a token without an expiry", async () => {
    expect(await authorize(handMadeToken({ alg: "HS256" }, { sub: "alice", doc: "*", access: "edit" }), "doc-1")).toBeNull();
  });

  it("refuses alg none and other algorithms even with a valid HMAC", async () => {
    const claims = { sub: "alice", doc: "*", access: "edit", exp: inOneHour };
    expect(await authorize(handMadeToken({ alg: "none" }, claims), "doc-1")).toBeNull();
    expect(await authorize(handMadeToken({ alg: "HS512" }, claims), "doc-1")).toBeNull();
  });

  it("refuses unknown access levels and tampered payloads", async () => {
    expect(await authorize(handMadeToken({ alg: "HS256" }, { sub: "a", doc: "*", access: "admin", exp: inOneHour }), "d")).toBeNull();
    const token = signToken(secret, { sub: "alice", doc: "*", access: "read", exp: inOneHour });
    const [header, , signature] = token.split(".");
    const escalated = Buffer.from(JSON.stringify({ sub: "alice", doc: "*", access: "edit", exp: inOneHour })).toString("base64url");
    expect(await authorize(`${header}.${escalated}.${signature}`, "d")).toBeNull();
    expect(await authorize("not-a-token", "d")).toBeNull();
  });
});

function handMadeToken(header: object, claims: object): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode(header)}.${encode(claims)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
