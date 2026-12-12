// Reads sign-in and provisioning settings from environment variables. Secrets come only from here.
import type { OidcSettings } from "./oidc.ts";
import type { SamlSettings } from "./saml.ts";

type Env = Readonly<Record<string, string | undefined>>;

function processEnv(): Env {
  return (globalThis as { process?: { env: Env } }).process?.env ?? {};
}

/** OIDC settings, or undefined when `MOLAT_OIDC_ISSUER` is unset (OIDC sign-in off). Throws when it is half set. */
export function oidcSettingsFromEnv(env: Env = processEnv()): OidcSettings | undefined {
  const issuer = value(env, "MOLAT_OIDC_ISSUER");
  if (!issuer) return undefined;
  const clientSecret = value(env, "MOLAT_OIDC_CLIENT_SECRET");
  const scopes = value(env, "MOLAT_OIDC_SCOPES");
  return {
    issuer,
    clientId: required(env, "MOLAT_OIDC_CLIENT_ID", "MOLAT_OIDC_ISSUER"),
    redirectUri: required(env, "MOLAT_OIDC_REDIRECT_URI", "MOLAT_OIDC_ISSUER"),
    ...(clientSecret ? { clientSecret } : {}),
    ...(scopes ? { scopes: scopes.split(/\s+/) } : {}),
  };
}

/** SAML settings, or undefined when `MOLAT_SAML_ENTRY_POINT` is unset (SAML sign-in off). Throws when it is half set. */
export function samlSettingsFromEnv(env: Env = processEnv()): SamlSettings | undefined {
  const entryPoint = value(env, "MOLAT_SAML_ENTRY_POINT");
  if (!entryPoint) return undefined;
  const idpIssuer = value(env, "MOLAT_SAML_IDP_ISSUER");
  const audience = value(env, "MOLAT_SAML_AUDIENCE");
  return {
    entryPoint,
    // Several certificates, e.g. during a rotation, are separated by commas.
    idpCert: required(env, "MOLAT_SAML_IDP_CERT", "MOLAT_SAML_ENTRY_POINT")
      .split(",")
      .map((cert) => cert.trim().replace(/\\n/g, "\n"))
      .filter(Boolean),
    spEntityId: required(env, "MOLAT_SAML_SP_ENTITY_ID", "MOLAT_SAML_ENTRY_POINT"),
    callbackUrl: required(env, "MOLAT_SAML_CALLBACK_URL", "MOLAT_SAML_ENTRY_POINT"),
    ...(idpIssuer ? { idpIssuer } : {}),
    ...(audience ? { audience } : {}),
  };
}

/** The SCIM bearer token, or undefined when `MOLAT_SCIM_TOKEN` is unset (SCIM off). */
export function scimTokenFromEnv(env: Env = processEnv()): string | undefined {
  const token = value(env, "MOLAT_SCIM_TOKEN");
  if (token !== undefined && token.length < 32) throw new Error("MOLAT_SCIM_TOKEN must be at least 32 characters");
  return token;
}

function value(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw ? raw : undefined;
}

function required(env: Env, name: string, enabledBy: string): string {
  const found = value(env, name);
  if (!found) throw new Error(`${name} is required when ${enabledBy} is set`);
  return found;
}
