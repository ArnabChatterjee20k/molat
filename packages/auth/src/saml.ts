// SAML 2.0 sign-in as a service provider, built on @node-saml/node-saml.
import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { redirect, signInFailed, type RequestHandler, type SignInHooks, type SignInIdentity } from "./sign-in.ts";

export interface SamlSettings {
  /** The identity provider's single sign-on URL (HTTP-Redirect binding). */
  readonly entryPoint: string;
  /** The identity provider's signing certificate(s), PEM or base64. Give two during a rotation. */
  readonly idpCert: string | readonly string[];
  /** The identity provider's entity id. When set, assertions from any other issuer are refused. */
  readonly idpIssuer?: string;
  /** This service provider's entity id. */
  readonly spEntityId: string;
  /** This server's assertion consumer service URL (HTTP-POST binding). */
  readonly callbackUrl: string;
  /** The audience assertions must name. Defaults to `spEntityId`. */
  readonly audience?: string;
}

export interface SamlSignInOptions extends SignInHooks {
  /**
   * Where request ids and seen assertion ids are kept, to tie each response to a request and accept it
   * once. Defaults to memory; use a shared store when several server processes take callbacks. Its
   * atomic methods are required so that of two concurrent copies of a response only one is accepted.
   */
  readonly requestIds?: CacheProvider & Required<Pick<CacheProvider, "consumeAsync" | "saveIfAbsentAsync">>;
  /** Allowed clock difference with the identity provider. Defaults to 0. */
  readonly clockSkewMs?: number;
}

export interface SamlSignIn {
  /** Redirects the browser to the identity provider with a new AuthnRequest. */
  readonly start: RequestHandler;
  /** Receives the identity provider's POST, checks the assertion and calls `onSignIn`. */
  readonly callback: RequestHandler;
}

/**
 * SAML sign-in handlers. Every assertion must be signed by a configured certificate, name this service
 * provider as audience, be within its NotBefore / NotOnOrAfter window, answer a request this service
 * provider sent (InResponseTo) and not have been accepted before.
 */
export function createSamlSignIn(settings: SamlSettings, options: SamlSignInOptions): SamlSignIn {
  const saml = new SAML({
    entryPoint: settings.entryPoint,
    idpCert: typeof settings.idpCert === "string" ? settings.idpCert : [...settings.idpCert],
    ...(settings.idpIssuer ? { idpIssuer: settings.idpIssuer } : {}),
    issuer: settings.spEntityId,
    callbackUrl: settings.callbackUrl,
    audience: settings.audience ?? settings.spEntityId,
    wantAssertionsSigned: true,
    // Many providers sign only the assertion; the assertion signature above is always required.
    wantAuthnResponseSigned: false,
    validateInResponseTo: ValidateInResponseTo.always,
    rejectReplayedAssertions: true,
    // Requesting a password authentication context makes some providers refuse MFA or passkey sign-ins.
    disableRequestedAuthnContext: true,
    ...(options.requestIds ? { cacheProvider: options.requestIds } : {}),
    ...(options.clockSkewMs !== undefined ? { acceptedClockSkewMs: options.clockSkewMs } : {}),
  });

  const start: RequestHandler = async (request) => {
    try {
      return redirect(await saml.getAuthorizeUrlAsync("", {}));
    } catch (error) {
      options.onError?.(error, request);
      return signInFailed();
    }
  };

  const callback: RequestHandler = async (request) => {
    let identity: SignInIdentity;
    try {
      if (request.method !== "POST") throw new Error("the SAML response must be POSTed");
      const samlResponse = new URLSearchParams(await request.text()).get("SAMLResponse");
      if (!samlResponse) throw new Error("no SAMLResponse in the request body");
      const { profile } = await saml.validatePostResponseAsync({ SAMLResponse: samlResponse });
      if (!profile) throw new Error("the SAML response carries no assertion");
      identity = identityOf(profile);
    } catch (error) {
      options.onError?.(error, request);
      return signInFailed();
    }
    return options.onSignIn(identity, request);
  };

  return { start, callback };
}

function identityOf(profile: Profile): SignInIdentity {
  const claims: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(profile)) if (typeof value !== "function") claims[key] = value;
  const email = [profile.email, profile.mail, profile["urn:oid:0.9.2342.19200300.100.1.3"]].find((v) => typeof v === "string");
  const name = profile["displayName"] ?? profile["name"];
  return {
    protocol: "saml",
    issuer: profile.issuer,
    subject: profile.nameID,
    ...(email ? { email } : {}),
    ...(typeof name === "string" ? { name } : {}),
    claims,
  };
}
