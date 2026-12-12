// What OIDC and SAML sign-in have in common: the identity they produce and how handlers report failure.

/** A person the identity provider vouched for. The server maps it to a user and starts a session. */
export interface SignInIdentity {
  readonly protocol: "oidc" | "saml";
  /** The identity provider (OIDC `iss`, SAML assertion Issuer). */
  readonly issuer: string;
  /** Stable id of the person at that provider (OIDC `sub`, SAML NameID). */
  readonly subject: string;
  readonly email?: string;
  readonly name?: string;
  /** Every claim or attribute the provider sent, for group or role mapping. */
  readonly claims: Readonly<Record<string, unknown>>;
}

export interface SignInHooks {
  /** Called once the identity is verified. Its response (e.g. a redirect with a session cookie) is returned. */
  onSignIn(identity: SignInIdentity, request: Request): Promise<Response>;
  /** Called when sign-in fails, before the handler answers 400. Use it to log the cause. */
  onError?(error: unknown, request: Request): void;
}

/** A fetch API request handler the server mounts on a route. */
export type RequestHandler = (request: Request) => Promise<Response>;

export function signInFailed(): Response {
  return Response.json({ error: "sign_in_failed" }, { status: 400, headers: { "cache-control": "no-store" } });
}

export function redirect(location: string, cookie?: string): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  if (cookie) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}
