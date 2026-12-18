import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signRequest, signingKey, toHex } from "../src/sigv4.ts";

// AWS's published test suite credentials and scope (the sigv4 "get-vanilla" and "post-vanilla" vectors).
const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const now = new Date("2015-08-30T12:36:00Z");
const scope = "AKIDEXAMPLE/20150830/us-east-1/service/aws4_request";

describe("SigV4", () => {
  it("derives the signing key from AWS's documentation example", async () => {
    const key = await signingKey(credentials.secretAccessKey, "20150830", "us-east-1", "iam");
    expect(toHex(key)).toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
  });

  it("signs the get-vanilla vector", async () => {
    const headers = await signRequest({ method: "GET", url: "https://example.amazonaws.com/", headers: {}, body: "", region: "us-east-1", service: "service", credentials, now });
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${scope}, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31`,
    );
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
  });

  it("signs the post-vanilla vector", async () => {
    const headers = await signRequest({ method: "POST", url: "https://example.amazonaws.com/", headers: {}, body: "", region: "us-east-1", service: "service", credentials, now });
    expect(headers.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${scope}, SignedHeaders=host;x-amz-date, Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b`,
    );
  });

  it("encodes the path a second time and signs the body, headers and session token", async () => {
    const body = '{"messages":[]}';
    const url = "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-v1%3A0/converse-stream";
    const signed = await signRequest({
      method: "POST",
      url,
      headers: { "Content-Type": "application/json", accept: "  application/vnd.amazon.eventstream " },
      body,
      region: "us-east-1",
      service: "bedrock",
      credentials: { ...credentials, sessionToken: "token/with+chars" },
      now,
    });

    // The same signature, built by hand from the documented canonical request.
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const canonical = [
      "POST",
      "/model/anthropic.claude-v1%253A0/converse-stream",
      "",
      "accept:application/vnd.amazon.eventstream\ncontent-type:application/json\nhost:bedrock-runtime.us-east-1.amazonaws.com\nx-amz-date:20150830T123600Z\nx-amz-security-token:token/with+chars\n",
      "accept;content-type;host;x-amz-date;x-amz-security-token",
      sha(body),
    ].join("\n");
    const stringToSign = ["AWS4-HMAC-SHA256", "20150830T123600Z", "20150830/us-east-1/bedrock/aws4_request", sha(canonical)].join("\n");
    const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
    const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, "20150830"), "us-east-1"), "bedrock"), "aws4_request");
    const expected = createHmac("sha256", key).update(stringToSign).digest("hex");

    expect(signed.authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/bedrock/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token, Signature=${expected}`,
    );
    expect(signed["x-amz-security-token"]).toBe("token/with+chars");
    expect(signed).not.toHaveProperty("host");
  });
});
