import type { Env } from "./types";

const DOWNLOAD_TTL_SEC = 3600;
const UPLOAD_TTL_SEC = 900;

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
  expiresSec: number,
  /** 一起签名的请求头：客户端发的不一样，R2 直接拒收 */
  signed: Record<string, string> = {},
  now = new Date(),
): Promise<string> {
  const endpoint = new URL(env.R2_S3_ENDPOINT!);
  const bucket = env.R2_BUCKET_NAME || "tengen-hub-artifacts";
  const accessKey = env.R2_ACCESS_KEY_ID!;
  const secretKey = env.R2_SECRET_ACCESS_KEY!;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const canonicalUri = `/${encodeRfc3986(bucket)}/${encodePathSegments(objectKey)}`;
  const headers = Object.entries({ ...signed, host: endpoint.host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = headers.map(([k]) => k).join(";");
  const queryParams = new URLSearchParams([
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKey}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ]);
  const sortedEntries = [...queryParams.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const canonicalQuery = sortedEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
  const canonicalHeaders = headers.map(([k, v]) => `${k}:${v}\n`).join("");
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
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

interface BlobUpload {
  key: string;
  size: number;
  sha256: string;
}

/** op 之后依次是 key、到期时间；上传还要带上大小和指纹，改任何一项签名都对不上。 */
async function signBlob(env: Env, parts: (string | number)[]): Promise<string> {
  return toHex(await hmacSha256Raw(new TextEncoder().encode(env.BETTER_AUTH_SECRET), parts.join(":")));
}

export async function issueBlobDownloadUrl(env: Env, origin: string, objectKey: string, issued = new Date()): Promise<string> {
  const now = Date.now() - issued.getTime() >= DOWNLOAD_TTL_SEC * 1000 ? new Date() : issued;
  if (hasDirectR2Presign(env)) return presignR2S3Url(env, "GET", objectKey, DOWNLOAD_TTL_SEC, {}, now);
  const exp = Math.floor(now.getTime() / 1000) + DOWNLOAD_TTL_SEC;
  const sig = await signBlob(env, ["get", objectKey, exp]);
  return `${origin}/api/v1/blobs/${encodePathSegments(objectKey)}?op=get&exp=${exp}&sig=${sig}`;
}

function checksumHeader(hex: string) {
  return btoa(String.fromCharCode(...(hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16))));
}

/** 上传链接。客户端要原样带上 headers；已经有这个文件时返回 412，说明上一次其实传成了。 */
export async function issueBlobUpload(env: Env, origin: string, { key, size, sha256 }: BlobUpload) {
  const headers = { "content-length": String(size), "if-none-match": "*", "x-amz-checksum-sha256": checksumHeader(sha256) };
  if (hasDirectR2Presign(env)) {
    return { url: await presignR2S3Url(env, "PUT", key, UPLOAD_TTL_SEC, headers), headers, expires_in: UPLOAD_TTL_SEC };
  }
  const exp = Math.floor(Date.now() / 1000) + UPLOAD_TTL_SEC;
  const sig = await signBlob(env, ["put", key, exp, size, sha256]);
  const query = `op=put&exp=${exp}&size=${size}&sha256=${sha256}&sig=${sig}`;
  return { url: `${origin}/api/v1/blobs/${encodePathSegments(key)}?${query}`, headers, expires_in: UPLOAD_TTL_SEC };
}

/** 没配 R2 直传时由 Worker 中转，规则和直传一致。 */
export async function handleBlob(env: Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const key = decodeURIComponent(url.pathname.slice("/api/v1/blobs/".length));
  const q = (name: string) => url.searchParams.get(name) ?? "";
  const valid = async (parts: string[]) => {
    const exp = Number(q("exp"));
    if (!Number.isFinite(exp) || Date.now() / 1000 > exp) return false;
    const want = await signBlob(env, [parts[0], key, ...parts.slice(1)]);
    const got = q("sig");
    let diff = want.length ^ got.length;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  };

  if (request.method === "PUT" && q("op") === "put") {
    if (!(await valid(["put", q("exp"), q("size"), q("sha256")]))) {
      return Response.json({ error: "Invalid or expired upload signature" }, { status: 403 });
    }
    if (request.headers.get("x-amz-checksum-sha256") !== checksumHeader(q("sha256")) || request.headers.get("if-none-match") !== "*") {
      return Response.json({ error: "Upload headers do not match the signature" }, { status: 403 });
    }
    if (request.headers.get("content-length") !== q("size") || !request.body) {
      return Response.json({ error: "Content-Length does not match the signed size" }, { status: 403 });
    }
    let stored: R2Object | null;
    try {
      stored = await env.ARTIFACT_BUCKET.put(key, request.body, {
        onlyIf: new Headers({ "if-none-match": "*" }),
        sha256: q("sha256"),
      });
    } catch (err) {
      console.error("blob upload rejected", key, err);
      return Response.json({ error: "Upload does not match the signed sha256" }, { status: 400 });
    }
    return stored
      ? Response.json({ ok: true, size_bytes: stored.size })
      : Response.json({ error: "Object already exists" }, { status: 412 });
  }
  if (request.method === "GET" && q("op") === "get") {
    if (!(await valid(["get", q("exp")]))) {
      return Response.json({ error: "Invalid or expired download signature" }, { status: 403 });
    }
    const obj = await env.ARTIFACT_BUCKET.get(key);
    if (!obj) return new Response("Not Found", { status: 404 });
    return new Response(obj.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(obj.size),
        "cache-control": "private, max-age=300",
      },
    });
  }
  return Response.json({ error: "Method not allowed" }, { status: 405 });
}
