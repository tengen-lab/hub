import type { Env } from "./types";

const PRESIGN_TTL_SEC = 3600;

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256Raw(
  keyBytes: Uint8Array | ArrayBuffer,
  msg: string,
): Promise<ArrayBuffer> {
  const keySource: ArrayBuffer =
    keyBytes instanceof ArrayBuffer ? keyBytes : Uint8Array.from(keyBytes).buffer;
  const key = await crypto.subtle.importKey(
    "raw",
    keySource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
}

async function sha256Hex(msg: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(msg),
  );
  return toHex(digest);
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

async function presignR2S3Url(
  env: Env,
  method: "GET" | "PUT",
  objectKey: string,
  expiresSec = PRESIGN_TTL_SEC,
): Promise<string> {
  const endpoint = new URL(env.R2_S3_ENDPOINT!);
  const bucket = env.R2_BUCKET_NAME || "tengen-hub-artifacts";
  const accessKey = env.R2_ACCESS_KEY_ID!;
  const secretKey = env.R2_SECRET_ACCESS_KEY!;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const canonicalUri = `/${encodeRfc3986(bucket)}/${encodePathSegments(objectKey)}`;
  const queryParams = new URLSearchParams([
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKey}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", "host"],
  ]);
  const sortedEntries = [...queryParams.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const canonicalQuery = sortedEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
  const canonicalHeaders = `host:${endpoint.host}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const enc = new TextEncoder();
  const kDate = await hmacSha256Raw(enc.encode(`AWS4${secretKey}`), dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, "aws4_request");
  const sig = toHex(await hmacSha256Raw(kSigning, stringToSign));
  return `${endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

export function hasDirectR2Presign(env: Env): boolean {
  return Boolean(
    env.R2_S3_ENDPOINT && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY,
  );
}

async function signBlobToken(
  env: Env,
  op: "get" | "put",
  objectKey: string,
  exp: number,
): Promise<string> {
  const msg = `${op}:${objectKey}:${exp}`;
  const sig = await hmacSha256Raw(
    new TextEncoder().encode(env.BETTER_AUTH_SECRET),
    msg,
  );
  return toHex(sig);
}

export async function issueBlobDownloadUrl(
  env: Env,
  origin: string,
  objectKey: string,
): Promise<string> {
  if (hasDirectR2Presign(env)) {
    return presignR2S3Url(env, "GET", objectKey);
  }
  const exp = Math.floor(Date.now() / 1000) + PRESIGN_TTL_SEC;
  const sig = await signBlobToken(env, "get", objectKey, exp);
  return `${origin}/api/v1/blobs/${encodePathSegments(objectKey)}?op=get&exp=${exp}&sig=${sig}`;
}

export async function issueBlobUploadUrl(
  env: Env,
  origin: string,
  objectKey: string,
): Promise<string> {
  if (hasDirectR2Presign(env)) {
    return presignR2S3Url(env, "PUT", objectKey);
  }
  const exp = Math.floor(Date.now() / 1000) + PRESIGN_TTL_SEC;
  const sig = await signBlobToken(env, "put", objectKey, exp);
  return `${origin}/api/v1/blobs/${encodePathSegments(objectKey)}?op=put&exp=${exp}&sig=${sig}`;
}

export async function verifyBlobSignature(
  env: Env,
  op: "get" | "put",
  objectKey: string,
  expRaw: string | null,
  sigRaw: string | null,
): Promise<boolean> {
  if (!expRaw || !sigRaw) return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) {
    return false;
  }
  const expected = await signBlobToken(env, op, objectKey, exp);
  if (expected.length !== sigRaw.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ sigRaw.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256OfBuffer(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return toHex(digest);
}

export async function verifyUploadedObject(
  env: Env,
  objectKey: string,
  expectedSize?: number,
): Promise<{ exists: boolean; size?: number }> {
  const head = await env.ARTIFACT_BUCKET.head(objectKey);
  if (head) {
    return { exists: true, size: head.size };
  }
  // R2 test mocks may only implement get() and put() without head().
  const obj = await env.ARTIFACT_BUCKET.get(objectKey);
  if (!obj) {
    return { exists: false };
  }
  return {
    exists: true,
    size: typeof obj.size === "number" ? obj.size : expectedSize,
  };
}
