// AWS Signature Version 4 request signing with WebCrypto, so it runs the same in Node, Bun, Deno and workers.
// Docs: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export type SignRequestOptions = {
  method: string;
  /** The full URL, as it will be sent. */
  url: string;
  /** Headers to send and sign. `host` and `x-amz-date` are added; do not pass them. */
  headers: Record<string, string>;
  body: string;
  region: string;
  /** The service's signing name, such as `bedrock`. */
  service: string;
  credentials: AwsCredentials;
  now: Date;
};

const algorithm = "AWS4-HMAC-SHA256";

/** Returns the headers to send: the given ones, `x-amz-date`, `x-amz-security-token` if any, and `authorization`. */
export async function signRequest(options: SignRequestOptions): Promise<Record<string, string>> {
  const { method, headers, body, region, service, credentials } = options;
  const url = new URL(options.url);
  const amzDate = options.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);

  const sent: Record<string, string> = { ...headers, "x-amz-date": amzDate };
  if (credentials.sessionToken) sent["x-amz-security-token"] = credentials.sessionToken;

  // `host` is signed but left to fetch to send.
  const signed = new Map<string, string>([["host", url.host]]);
  for (const [name, value] of Object.entries(sent)) signed.set(name.toLowerCase(), value.trim().replace(/\s+/g, " "));
  const names = [...signed.keys()].sort();
  const canonicalHeaders = names.map((name) => `${name}:${signed.get(name)}\n`).join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    await sha256Hex(body),
  ].join("\n");

  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = [algorithm, amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  const signature = toHex(await hmac(await signingKey(credentials.secretAccessKey, date, region, service), stringToSign));

  return {
    ...sent,
    authorization: `${algorithm} Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** The key derived for one day, region and service. Exported for the published test vector. */
export async function signingKey(secretAccessKey: string, date: string, region: string, service: string): Promise<ArrayBuffer> {
  let key = await hmac(utf8(`AWS4${secretAccessKey}`), date);
  key = await hmac(key, region);
  key = await hmac(key, service);
  return hmac(key, "aws4_request");
}

/** Every path segment is URI-encoded once more than it is on the wire, as services other than S3 require. */
function canonicalPath(pathname: string): string {
  return pathname.split("/").map(uriEncode).join("/") || "/";
}

function canonicalQuery(params: URLSearchParams): string {
  const pairs: Array<readonly [string, string]> = [];
  params.forEach((value, name) => pairs.push([uriEncode(name), uriEncode(value)] as const));
  return pairs
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

function uriEncode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", utf8(text)));
}

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, utf8(data));
}

export function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
