import { afterEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK, type JWTPayload } from "jose";
import { createOidcSignIn, InMemoryPendingSignInStore, type OidcSignIn, type SignInIdentity } from "../src/index.ts";

interface SigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
  readonly publicJwk: JWK;
}

async function signingKey(kid: string): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  return { kid, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

/** A local OpenID provider: discovery, JWKS and token endpoints, answered in-process through `fetch`. */
class MockIssuer {
  readonly issuer = "https://id.example.test";
  readonly clientId = "molat-app";
  readonly clientSecret = "test-client-secret";
  jwksFetches = 0;
  /** Changes the next ID token's claims, or signs it with another key. */
  next: { claims?: JWTPayload; key?: SigningKey } = {};
  #published: SigningKey[] = [];
  #codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>();

  static async create(): Promise<MockIssuer> {
    const issuer = new MockIssuer();
    issuer.#published = [await signingKey("key-1")];
    return issuer;
  }

  /** Publishes only a new key, as a provider does after rotating out the old one. */
  async rotate(kid: string): Promise<void> {
    this.#published = [await signingKey(kid)];
  }

  /** The person signs in at the provider; returns the URL it redirects the browser back to. */
  authorize(authorizationUrl: URL): URL {
    const params = authorizationUrl.searchParams;
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("client_id")).toBe(this.clientId);
    const code = crypto.randomUUID();
    this.#codes.set(code, { challenge: params.get("code_challenge")!, nonce: params.get("nonce")!, redirectUri: params.get("redirect_uri")! });
    const back = new URL(params.get("redirect_uri")!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", params.get("state")!);
    return back;
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/jwks") {
      this.jwksFetches++;
      return Response.json({ keys: this.#published.map((key) => key.publicJwk) });
    }
    if (url.pathname === "/token") return this.#token(init);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  async #token(init: RequestInit | undefined): Promise<Response> {
    // client_secret_basic: each part is form-encoded before base64 (RFC 6749 section 2.3.1).
    const basic = atob(new Headers(init?.headers).get("authorization")?.replace(/^Basic /, "") ?? "");
    const [id, secret] = basic.split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " ")));
    if (id !== this.clientId || secret !== this.clientSecret) return Response.json({ error: "invalid_client" }, { status: 401 });
    const body = new URLSearchParams(String(init?.body));
    const grant = this.#codes.get(body.get("code") ?? "");
    this.#codes.delete(body.get("code") ?? "");
    const verifier = body.get("code_verifier") ?? "";
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    if (!grant || grant.challenge !== challenge || grant.redirectUri !== body.get("redirect_uri")) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const now = Math.floor(Date.now() / 1000);
    const key = this.next.key ?? this.#published[0]!;
    const idToken = await new SignJWT({
      iss: this.issuer,
      sub: "user-42",
      aud: this.clientId,
      iat: now,
      exp: now + 300,
      nonce: grant.nonce,
      email: "ana@example.test",
      email_verified: true,
      name: "Ana",
      ...this.next.claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .sign(key.privateKey);
    this.next = {};
    return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken });
  }
}

interface Harness {
  readonly issuer: MockIssuer;
  readonly signIn: OidcSignIn;
  readonly identities: SignInIdentity[];
  readonly errors: unknown[];
}

async function harness(issuer?: MockIssuer): Promise<Harness> {
  const provider = issuer ?? (await MockIssuer.create());
  const identities: SignInIdentity[] = [];
  const errors: unknown[] = [];
  const signIn = createOidcSignIn(
    { issuer: provider.issuer, clientId: provider.clientId, clientSecret: provider.clientSecret, redirectUri: "https://app.example.test/auth/oidc/callback" },
    {
      fetch: provider.fetch,
      onError: (error) => errors.push(error),
      onSignIn: async (identity) => {
        identities.push(identity);
        return new Response(null, { status: 303, headers: { location: "/" } });
      },
    },
  );
  return { issuer: provider, signIn, identities, errors };
}

/** Runs the browser's side of a sign-in: start, the provider's login, then the callback. */
async function signInOnce({ issuer, signIn }: Harness): Promise<{ response: Response; callback: Request }> {
  const started = await signIn.start(new Request("https://app.example.test/auth/oidc/start"));
  expect(started.status).toBe(302);
  const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
  const callback = new Request(issuer.authorize(new URL(started.headers.get("location")!)), { headers: { cookie } });
  return { response: await signIn.callback(callback.clone()), callback };
}

/** The last failure's message and its cause's details, which name the claim or check that failed. */
function lastError(h: Harness): string {
  const error = h.errors.at(-1) as (Error & { code?: string; cause?: unknown }) | undefined;
  const cause = error?.cause;
  const causeText = cause instanceof Error ? `${cause.message} ${(cause as { code?: string }).code ?? ""}` : JSON.stringify(cause ?? null);
  return `${error?.message} ${error?.code ?? ""} ${causeText}`;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OIDC sign-in", () => {
  it("signs in with a valid, signed ID token", async () => {
    const h = await harness();
    const { response } = await signInOnce(h);
    expect(h.errors.map(String)).toEqual([]);
    expect(response.status).toBe(303);
    expect(h.identities).toEqual([expect.objectContaining({ protocol: "oidc", issuer: h.issuer.issuer, subject: "user-42", email: "ana@example.test", name: "Ana" })]);
    expect(response.headers.getSetCookie().some((c) => c.startsWith("__Host-molat-oidc-state=;") && c.includes("Max-Age=0"))).toBe(true);
  });

  it("reads email_verified sent as a string, as some providers send it", async () => {
    const h = await harness();
    h.issuer.next = { claims: { email_verified: "true" } };
    expect((await signInOnce(h)).response.status).toBe(303);
    h.issuer.next = { claims: { email_verified: "false" } };
    expect((await signInOnce(h)).response.status).toBe(303);
    expect(h.identities.map((identity) => identity.email)).toEqual(["ana@example.test", undefined]);
  });

  it("leaves out an email the provider has not verified, keeping it in the raw claims", async () => {
    const h = await harness();
    h.issuer.next = { claims: { email_verified: false } };
    expect((await signInOnce(h)).response.status).toBe(303);
    h.issuer.next = { claims: { email_verified: undefined } };
    expect((await signInOnce(h)).response.status).toBe(303);
    for (const identity of h.identities) {
      expect(identity.email).toBeUndefined();
      expect(identity.claims["email"]).toBe("ana@example.test");
    }
  });

  it("sends a state cookie bound to the browser, HttpOnly, Secure and SameSite=Lax", async () => {
    const h = await harness();
    const started = await h.signIn.start(new Request("https://app.example.test/auth/oidc/start"));
    const cookie = started.headers.getSetCookie()[0]!;
    const state = new URL(started.headers.get("location")!).searchParams.get("state");
    expect(cookie).toBe(`__Host-molat-oidc-state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
  });

  it("refuses an expired ID token", async () => {
    const h = await harness();
    const past = Math.floor(Date.now() / 1000) - 3600;
    h.issuer.next = { claims: { iat: past - 300, exp: past } };
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(lastError(h)).toMatch(/"exp"/);
    expect(h.identities).toEqual([]);
  });

  it("refuses an ID token for another audience", async () => {
    const h = await harness();
    h.issuer.next = { claims: { aud: "someone-else" } };
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(lastError(h)).toMatch(/"aud"/);
  });

  it("refuses an ID token with the wrong nonce", async () => {
    const h = await harness();
    h.issuer.next = { claims: { nonce: "not-the-one-we-sent" } };
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(lastError(h)).toMatch(/"nonce"/);
  });

  it("refuses an ID token from another issuer", async () => {
    const h = await harness();
    h.issuer.next = { claims: { iss: "https://other.example.test" } };
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(lastError(h)).toMatch(/"iss"/);
  });

  it("refuses an ID token signed by a key the provider does not publish", async () => {
    const h = await harness();
    h.issuer.next = { key: await signingKey("key-1") }; // same kid, different key pair
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(lastError(h)).toMatch(/signature/i);
    expect(h.identities).toEqual([]);
  });

  it("accepts tokens signed with a rotated key once the cached key set is a minute old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = await harness();
    expect((await signInOnce(h)).response.status).toBe(303);
    expect(h.issuer.jwksFetches).toBe(1);

    await h.issuer.rotate("key-2");
    vi.setSystemTime(Date.now() + 61_000);
    expect((await signInOnce(h)).response.status).toBe(303);
    expect(h.issuer.jwksFetches).toBe(2);
    expect(h.identities).toHaveLength(2);
  });

  it("refuses a rotated key within a minute of the last key set fetch", async () => {
    const h = await harness();
    expect((await signInOnce(h)).response.status).toBe(303);
    await h.issuer.rotate("key-2");
    expect((await signInOnce(h)).response.status).toBe(400);
    expect(h.issuer.jwksFetches).toBe(1);
  });

  it("refuses a callback without the browser's state cookie", async () => {
    const h = await harness();
    const started = await h.signIn.start(new Request("https://app.example.test/auth/oidc/start"));
    const callback = h.issuer.authorize(new URL(started.headers.get("location")!));
    expect((await h.signIn.callback(new Request(callback))).status).toBe(400);
    expect(lastError(h)).toMatch(/state/);
  });

  it("refuses the same callback twice", async () => {
    const h = await harness();
    const { response, callback } = await signInOnce(h);
    expect(response.status).toBe(303);
    expect((await h.signIn.callback(callback)).status).toBe(400);
    expect(lastError(h)).toMatch(/no pending sign-in/);
  });

  it("refuses a pending sign-in older than ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = await harness();
    const started = await h.signIn.start(new Request("https://app.example.test/auth/oidc/start"));
    const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
    const callback = h.issuer.authorize(new URL(started.headers.get("location")!));
    vi.setSystemTime(Date.now() + 600_000);
    expect((await h.signIn.callback(new Request(callback, { headers: { cookie } }))).status).toBe(400);
  });

  it("refuses a callback that reports an error from the provider", async () => {
    const h = await harness();
    const started = await h.signIn.start(new Request("https://app.example.test/auth/oidc/start"));
    const cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const callback = `https://app.example.test/auth/oidc/callback?error=access_denied&state=${state}`;
    expect((await h.signIn.callback(new Request(callback, { headers: { cookie } }))).status).toBe(400);
    expect(lastError(h)).toMatch(/access_denied|authorization response/i);
  });

  it("answers 400 and retries discovery later when the provider is unreachable", async () => {
    const issuer = await MockIssuer.create();
    const realFetch = issuer.fetch;
    let isDown = true;
    Object.defineProperty(issuer, "fetch", { value: ((...args: Parameters<typeof fetch>) => (isDown ? Promise.reject(new TypeError("fetch failed")) : realFetch(...args))) as typeof fetch });
    const h = await harness(issuer);
    expect((await h.signIn.start(new Request("https://app.example.test/auth/oidc/start"))).status).toBe(400);
    isDown = false;
    expect((await signInOnce(h)).response.status).toBe(303);
  });
});

describe("InMemoryPendingSignInStore", () => {
  it("clears expired sign-ins when a new one is saved, not only when one is taken", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = new InMemoryPendingSignInStore();
    const started = Date.now();
    await store.save("old", { codeVerifier: "v", nonce: "n" }, started + 1000);
    vi.setSystemTime(started + 2000);
    await store.save("new", { codeVerifier: "v", nonce: "n" }, Date.now() + 1000);
    // Asked as of a time before it expired, an entry still held would be returned.
    expect(await store.take("old", started)).toBeUndefined();
    expect(await store.take("new", Date.now())).toEqual({ codeVerifier: "v", nonce: "n" });
  });
});
