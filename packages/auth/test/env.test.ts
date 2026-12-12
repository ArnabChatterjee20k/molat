import { describe, expect, it } from "vitest";
import { oidcSettingsFromEnv, samlSettingsFromEnv, scimTokenFromEnv } from "../src/index.ts";

describe("settings from the environment", () => {
  it("leaves each feature off when its switch variable is unset or blank", () => {
    expect(oidcSettingsFromEnv({})).toBeUndefined();
    expect(samlSettingsFromEnv({ MOLAT_SAML_ENTRY_POINT: "  " })).toBeUndefined();
    expect(scimTokenFromEnv({})).toBeUndefined();
  });

  it("reads OIDC settings, with the secret and scopes optional", () => {
    const base = { MOLAT_OIDC_ISSUER: "https://id.example.test", MOLAT_OIDC_CLIENT_ID: "molat", MOLAT_OIDC_REDIRECT_URI: "https://app.example.test/cb" };
    expect(oidcSettingsFromEnv(base)).toEqual({ issuer: "https://id.example.test", clientId: "molat", redirectUri: "https://app.example.test/cb" });
    expect(oidcSettingsFromEnv({ ...base, MOLAT_OIDC_CLIENT_SECRET: "s", MOLAT_OIDC_SCOPES: "openid email groups" })).toMatchObject({
      clientSecret: "s",
      scopes: ["openid", "email", "groups"],
    });
  });

  it("names the missing variable when OIDC is half configured", () => {
    expect(() => oidcSettingsFromEnv({ MOLAT_OIDC_ISSUER: "https://id.example.test", MOLAT_OIDC_CLIENT_ID: "molat" })).toThrow(
      "MOLAT_OIDC_REDIRECT_URI is required when MOLAT_OIDC_ISSUER is set",
    );
  });

  it("reads SAML settings, splitting several certificates and unescaping newlines", () => {
    const settings = samlSettingsFromEnv({
      MOLAT_SAML_ENTRY_POINT: "https://idp.example.test/sso",
      MOLAT_SAML_IDP_CERT: "-----BEGIN CERTIFICATE-----\\nAAA\\n-----END CERTIFICATE-----, BBB",
      MOLAT_SAML_SP_ENTITY_ID: "https://app.example.test/saml",
      MOLAT_SAML_CALLBACK_URL: "https://app.example.test/saml/cb",
      MOLAT_SAML_IDP_ISSUER: "https://idp.example.test",
    });
    expect(settings).toEqual({
      entryPoint: "https://idp.example.test/sso",
      idpCert: ["-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----", "BBB"],
      spEntityId: "https://app.example.test/saml",
      callbackUrl: "https://app.example.test/saml/cb",
      idpIssuer: "https://idp.example.test",
    });
    expect(() => samlSettingsFromEnv({ MOLAT_SAML_ENTRY_POINT: "https://idp.example.test/sso" })).toThrow(/MOLAT_SAML_IDP_CERT/);
  });

  it("refuses a short SCIM token", () => {
    expect(() => scimTokenFromEnv({ MOLAT_SCIM_TOKEN: "short" })).toThrow(/32 characters/);
    expect(scimTokenFromEnv({ MOLAT_SCIM_TOKEN: "x".repeat(32) })).toBe("x".repeat(32));
  });
});
