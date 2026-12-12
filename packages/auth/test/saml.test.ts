import "reflect-metadata"; // required by @peculiar/x509
import { inflateRawSync } from "node:zlib";
import * as x509 from "@peculiar/x509";
import { SignedXml } from "xml-crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createSamlSignIn, type SamlSignIn, type SignInIdentity } from "../src/index.ts";

const IDP = "https://idp.example.test/metadata";
const SP = "https://app.example.test/saml/metadata";
const ACS = "https://app.example.test/auth/saml/callback";

interface SigningIdentity {
  readonly certPem: string;
  readonly keyPem: string;
}

/** A fresh RSA key and self-signed certificate, made for each test run. */
async function signingIdentity(commonName: string): Promise<SigningIdentity> {
  x509.cryptoProvider.set(crypto);
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]), modulusLength: 2048 };
  const keys = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: `CN=${commonName}`,
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 86_400_000),
    signingAlgorithm: algorithm,
    keys,
  });
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  return { certPem: cert.toString("pem"), keyPem: `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n` };
}

interface AssertionFields {
  inResponseTo?: string;
  audience?: string;
  /** NotOnOrAfter of the subject confirmation and, unless `conditionsNotOnOrAfter` is set, the conditions. */
  notOnOrAfter?: Date;
  conditionsNotOnOrAfter?: Date;
  nameId?: string;
  issuer?: string;
}

function responseXml(fields: AssertionFields, assertionId = "_assertion-" + crypto.randomUUID()): string {
  const now = new Date();
  const later = (fields.notOnOrAfter ?? new Date(now.getTime() + 300_000)).toISOString();
  const conditionsLater = fields.conditionsNotOnOrAfter?.toISOString() ?? later;
  const issuer = fields.issuer ?? IDP;
  const inResponseTo = fields.inResponseTo ? ` InResponseTo="${fields.inResponseTo}"` : "";
  return [
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_response-${crypto.randomUUID()}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${ACS}"${inResponseTo}>`,
    `<saml:Issuer>${issuer}</saml:Issuer>`,
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
    `<saml:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${now.toISOString()}">`,
    `<saml:Issuer>${issuer}</saml:Issuer>`,
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${fields.nameId ?? "ana@example.test"}</saml:NameID>`,
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${inResponseTo} NotOnOrAfter="${later}" Recipient="${ACS}"/></saml:SubjectConfirmation></saml:Subject>`,
    `<saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${conditionsLater}"><saml:AudienceRestriction><saml:Audience>${fields.audience ?? SP}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`,
    `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="_session-1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`,
    `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>ana@example.test</saml:AttributeValue></saml:Attribute><saml:Attribute Name="displayName"><saml:AttributeValue>Ana</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`,
    `</saml:Assertion></samlp:Response>`,
  ].join("");
}

/** Signs the assertion (enveloped signature after its Issuer), as identity providers do. */
function signAssertion(xml: string, signer: SigningIdentity): string {
  const signature = new SignedXml({
    privateKey: signer.keyPem,
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  });
  signature.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  signature.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  return signature.getSignedXml();
}

function post(xml: string, cookie?: string): Request {
  return new Request(ACS, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString("base64") }).toString(),
  });
}

let idp: SigningIdentity;
let stranger: SigningIdentity;

beforeAll(async () => {
  [idp, stranger] = await Promise.all([signingIdentity("Test IdP"), signingIdentity("Someone else")]);
});

interface Harness {
  readonly signIn: SamlSignIn;
  readonly identities: SignInIdentity[];
  readonly errors: Error[];
  /** Starts a sign-in and returns the id of the AuthnRequest sent to the identity provider. */
  requestId(): Promise<string>;
  /** The request cookie the last started sign-in set, as the browser sends it back. */
  cookie: string | undefined;
  /** Posts a response from the browser that started the last sign-in. */
  post(xml: string): Promise<Response>;
  lastError(): string;
}

function harness(): Harness {
  const identities: SignInIdentity[] = [];
  const errors: Error[] = [];
  const signIn = createSamlSignIn(
    { entryPoint: "https://idp.example.test/sso", idpCert: idp.certPem, idpIssuer: IDP, spEntityId: SP, callbackUrl: ACS },
    {
      onError: (error) => errors.push(error as Error),
      onSignIn: async (identity) => {
        identities.push(identity);
        return new Response(null, { status: 303, headers: { location: "/" } });
      },
    },
  );
  const h: Harness = {
    signIn,
    identities,
    errors,
    cookie: undefined,
    post: (xml) => signIn.callback(post(xml, h.cookie)),
    async requestId() {
      const started = await signIn.start(new Request("https://app.example.test/auth/saml/start"));
      expect(started.status).toBe(302);
      h.cookie = started.headers.getSetCookie()[0]!.split(";")[0]!;
      const location = new URL(started.headers.get("location")!);
      expect(location.origin + location.pathname).toBe("https://idp.example.test/sso");
      const authnRequest = inflateRawSync(Buffer.from(location.searchParams.get("SAMLRequest")!, "base64")).toString("utf8");
      return /\sID="([^"]+)"/.exec(authnRequest)![1]!;
    },
    lastError: () => String(errors.at(-1)?.message),
  };
  return h;
}

describe("SAML sign-in", () => {
  it("signs in with a signed assertion that answers our request", async () => {
    const h = harness();
    const response = await h.post((signAssertion(responseXml({ inResponseTo: await h.requestId() }), idp)));
    expect(h.errors).toEqual([]);
    expect(response.status).toBe(303);
    expect(h.identities).toEqual([
      expect.objectContaining({ protocol: "saml", issuer: IDP, subject: "ana@example.test", email: "ana@example.test", name: "Ana" }),
    ]);
  });

  it("refuses a signed assertion changed after signing", async () => {
    const h = harness();
    const signed = signAssertion(responseXml({ inResponseTo: await h.requestId() }), idp);
    const tampered = signed.replace(">ana@example.test</saml:NameID>", ">ben@example.test</saml:NameID>");
    expect(tampered).not.toBe(signed);
    expect((await h.post((tampered))).status).toBe(400);
    expect(h.lastError()).toMatch(/signature/i);
    expect(h.identities).toEqual([]);
  });

  it("refuses an unsigned assertion", async () => {
    const h = harness();
    expect((await h.post((responseXml({ inResponseTo: await h.requestId() })))).status).toBe(400);
    expect(h.lastError()).toMatch(/signature/i);
  });

  it("refuses an assertion signed by another key", async () => {
    const h = harness();
    expect((await h.post((signAssertion(responseXml({ inResponseTo: await h.requestId() }), stranger)))).status).toBe(400);
    expect(h.lastError()).toMatch(/signature/i);
  });

  it("refuses a response with a second, unsigned assertion next to the signed one", async () => {
    const h = harness();
    const id = await h.requestId();
    const signed = signAssertion(responseXml({ inResponseTo: id }), idp);
    const injected = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(responseXml({ inResponseTo: id, nameId: "ben@example.test" }))![0];
    const wrapped = signed.replace("</samlp:Response>", injected + "</samlp:Response>");
    expect((await h.post((wrapped))).status).toBe(400);
    expect(h.identities).toEqual([]);
  });

  it("refuses an assertion for another audience", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId(), audience: "https://other.example.test" }), idp);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/audience/i);
  });

  it("refuses an assertion whose subject confirmation is past its NotOnOrAfter", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId(), notOnOrAfter: new Date(Date.now() - 1000) }), idp);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/No valid subject confirmation/);
  });

  it("refuses an assertion whose conditions are past their NotOnOrAfter", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId(), conditionsNotOnOrAfter: new Date(Date.now() - 1000) }), idp);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/SAML assertion expired/);
  });

  it("refuses an assertion from another issuer, even signed with the right key", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId(), issuer: "https://other-idp.example.test" }), idp);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/issuer/i);
  });

  it("refuses a response to a request we did not send, even with a matching cookie", async () => {
    const h = harness();
    h.cookie = "__Host-molat-saml-request=_never-sent";
    const xml = signAssertion(responseXml({ inResponseTo: "_never-sent" }), idp);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/InResponseTo/);
  });

  it("refuses a response with no InResponseTo", async () => {
    const h = harness();
    await h.requestId();
    expect((await h.post((signAssertion(responseXml({}), idp)))).status).toBe(400);
    expect(h.lastError()).toMatch(/request this browser started/);
  });

  it("accepts each response once", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId() }), idp);
    expect((await h.post((xml))).status).toBe(303);
    expect((await h.post((xml))).status).toBe(400);
    expect(h.identities).toHaveLength(1);
  });

  it("sets a request cookie the cross-site POST can carry, and clears it after sign-in", async () => {
    const h = harness();
    const id = await h.requestId();
    expect(h.cookie).toBe(`__Host-molat-saml-request=${encodeURIComponent(id)}`);
    const started = await h.signIn.start(new Request("https://app.example.test/auth/saml/start"));
    expect(started.headers.getSetCookie()[0]).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=None; Max-Age=600$/);
    const response = await h.post(signAssertion(responseXml({ inResponseTo: id }), idp));
    expect(response.headers.getSetCookie()).toContain("__Host-molat-saml-request=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0");
  });

  it("refuses a valid response posted from a browser without the request cookie", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId() }), idp);
    expect((await h.signIn.callback(post(xml))).status).toBe(400);
    expect(h.lastError()).toMatch(/request this browser started/);
    expect(h.identities).toEqual([]);
    // Nothing was used up: the browser that started the sign-in can still finish it.
    expect((await h.post(xml)).status).toBe(303);
  });

  it("refuses a valid response posted with another sign-in's request cookie", async () => {
    const h = harness();
    const xml = signAssertion(responseXml({ inResponseTo: await h.requestId() }), idp);
    await h.requestId(); // this browser started a different sign-in
    expect((await h.post(xml)).status).toBe(400);
    expect(h.lastError()).toMatch(/request this browser started/);
  });

  it("refuses a callback without a SAMLResponse", async () => {
    const h = harness();
    expect((await h.signIn.callback(new Request(ACS, { method: "POST", body: "RelayState=x" }))).status).toBe(400);
    expect((await h.signIn.callback(new Request(ACS))).status).toBe(400);
  });
});
