// OpenID Connect sign-in: authorization code flow with PKCE, built on openid-client.
import * as client from "openid-client";
import { readCookie, redirect, signInFailed, withCookieCleared, type RequestHandler, type SignInHooks, type SignInIdentity } from "./sign-in.ts";

export interface OidcSettings {
  /** The provider's issuer URL. Its `/.well-known/openid-configuration` is read on first use. */
  readonly issuer: string;
  readonly clientId: string;
  /** Leave out for a public client: PKCE alone then protects the code exchange. */
  readonly clientSecret?: string;
  /** This server's callback URL, exactly as registered with the provider. */
  readonly redirectUri: string;
  /** Defaults to `openid email profile`. */
  readonly scopes?: readonly string[];
}

/** What the callback needs to finish a sign-in the start handler began. */
export interface PendingOidcSignIn {
  readonly codeVerifier: string;
  readonly nonce: string;
}

/** Where sign-ins wait between the redirect to the provider and its callback, keyed by `state`. */
export interface PendingSignInStore {
  save(state: string, pending: PendingOidcSignIn, expiresAt: number): Promise<void>;
  /** Returns and removes the pending sign-in, so each one can finish only once. Expired ones are not returned. */
  take(state: string, now: number): Promise<PendingOidcSignIn | undefined>;
}

/** Pending sign-ins held in memory, for tests and a single server process. */
export class InMemoryPendingSignInStore implements PendingSignInStore {
  readonly #pending = new Map<string, { pending: PendingOidcSignIn; expiresAt: number }>();

  async save(state: string, pending: PendingOidcSignIn, expiresAt: number): Promise<void> {
    this.#clearExpired(Date.now());
    this.#pending.set(state, { pending, expiresAt });
  }

  async take(state: string, now: number): Promise<PendingOidcSignIn | undefined> {
    const entry = this.#pending.get(state);
    this.#pending.delete(state);
    this.#clearExpired(now);
    return entry && entry.expiresAt > now ? entry.pending : undefined;
  }

  #clearExpired(now: number): void {
    for (const [key, { expiresAt }] of this.#pending) if (expiresAt <= now) this.#pending.delete(key);
  }
}

export interface OidcSignInOptions extends SignInHooks {
  /** Defaults to an in-memory store. Use a shared store when several server processes take callbacks. */
  readonly pendingSignIns?: PendingSignInStore;
  /** The fetch used to reach the provider. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

export interface OidcSignIn {
  /** Redirects the browser to the provider. */
  readonly start: RequestHandler;
  /** Receives the provider's redirect, checks the ID token and calls `onSignIn`. */
  readonly callback: RequestHandler;
}

const STATE_COOKIE = "__Host-molat-oidc-state";
const STATE_COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";
const PENDING_TTL_SECONDS = 600;

/**
 * OIDC sign-in handlers. The ID token's signature is checked against the provider's JWKS (fetched again
 * when a token names an unknown key), along with `iss`, `aud`, `exp`, `iat` and `nonce`.
 */
export function createOidcSignIn(settings: OidcSettings, options: OidcSignInOptions): OidcSignIn {
  const pendingSignIns = options.pendingSignIns ?? new InMemoryPendingSignInStore();
  let configuration: Promise<client.Configuration> | undefined;

  function provider(): Promise<client.Configuration> {
    configuration ??= discover(settings, options.fetch).catch((error: unknown) => {
      configuration = undefined;
      throw error;
    });
    return configuration;
  }

  const start: RequestHandler = async (request) => {
    try {
      const config = await provider();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const codeVerifier = client.randomPKCECodeVerifier();
      await pendingSignIns.save(state, { codeVerifier, nonce }, Date.now() + PENDING_TTL_SECONDS * 1000);
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: settings.redirectUri,
        scope: (settings.scopes ?? ["openid", "email", "profile"]).join(" "),
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: "S256",
      });
      return redirect(url.href, `${STATE_COOKIE}=${state}; ${STATE_COOKIE_ATTRIBUTES}; Max-Age=${PENDING_TTL_SECONDS}`);
    } catch (error) {
      options.onError?.(error, request);
      return signInFailed();
    }
  };

  const callback: RequestHandler = async (request) => {
    let identity: SignInIdentity;
    try {
      const received = new URL(request.url);
      const state = received.searchParams.get("state");
      if (!state || readCookie(request, STATE_COOKIE) !== state) throw new Error("state does not match this browser's sign-in");
      const pending = await pendingSignIns.take(state, Date.now());
      if (!pending) throw new Error("no pending sign-in for this state, or it expired");
      // Check against the registered redirect URI, not the URL a proxy forwarded.
      const callbackUrl = new URL(settings.redirectUri);
      callbackUrl.search = received.search;
      const tokens = await client.authorizationCodeGrant(await provider(), callbackUrl, {
        pkceCodeVerifier: pending.codeVerifier,
        expectedState: state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error("the provider returned no ID token");
      identity = {
        protocol: "oidc",
        issuer: claims.iss,
        subject: claims.sub,
        // Only an address the provider has verified; the raw claims keep the rest.
        ...(typeof claims.email === "string" && isVerified(claims.email_verified) ? { email: claims.email } : {}),
        ...(typeof claims.name === "string" ? { name: claims.name } : {}),
        claims,
      };
    } catch (error) {
      options.onError?.(error, request);
      return withCookieCleared(signInFailed(), STATE_COOKIE, STATE_COOKIE_ATTRIBUTES);
    }
    return withCookieCleared(await options.onSignIn(identity, request), STATE_COOKIE, STATE_COOKIE_ATTRIBUTES);
  };

  return { start, callback };
}

/**
 * Whether an `email_verified` claim says yes. The spec makes it a boolean, but some providers (Amazon
 * Cognito user pools, some Azure AD B2C policies) send the strings "true" and "false".
 */
function isVerified(claim: unknown): boolean {
  return claim === true || (typeof claim === "string" && claim.toLowerCase() === "true");
}

async function discover(settings: OidcSettings, customFetch: typeof fetch | undefined): Promise<client.Configuration> {
  const authentication = settings.clientSecret ? client.ClientSecretBasic(settings.clientSecret) : client.None();
  const config = await client.discovery(
    new URL(settings.issuer),
    settings.clientId,
    undefined,
    authentication,
    // openid-client passes a fetch-compatible init; its body type is narrower than RequestInit's in the DOM typings.
    customFetch ? { [client.customFetch]: (url, init) => customFetch(url, init as RequestInit) } : undefined,
  );
  client.enableNonRepudiationChecks(config);
  return config;
}
