const latestTtl = "public, max-age=60";
const versionTtl = "public, max-age=31536000, immutable";
const maxCacheBytes = 512_000_000;
const legacyVersionRe = /^[1-9][0-9]*$/;
const semverRe = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

function parseReleaseVersion(raw: string): string | null {
  if (legacyVersionRe.test(raw)) return raw;
  if (semverRe.test(raw) && raw !== "0.0.0") return raw;
  return null;
}

async function latestVersion(bucket: R2Bucket, cache: Cache, origin: string) {
  const key = new URL("/releases/latest", origin).href;
  const cached = await cache.match(key);
  if (cached) return cached.text();
  const pointer = await bucket.get("latest");
  if (!pointer) return null;
  if (pointer.size > 1024) {
    await pointer.body.cancel();
    return null;
  }
  const raw = (await pointer.text()).trim();
  const version = parseReleaseVersion(raw.startsWith("v") ? raw.slice(1) : raw);
  if (!version) return null;
  await cache.put(key, new Response(version, { headers: { "Cache-Control": latestTtl } }));
  return version;
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { offset: start, length: end - start + 1 } : null;
}

const enginePackRe = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export async function downloadRelease(request: Request, bucket: R2Bucket, ctx: Pick<ExecutionContext, "waitUntil">) {
  if (request.method !== "HEAD" && request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const url = new URL(request.url);
  const path = url.pathname === "/install.sh" ? "/releases/latest/download/install.sh" : url.pathname;
  const cache = await caches.open("hub-releases");

  let objectKey: string;
  let cacheKey: string;
  let filename: string;
  let responseTtl: string;
  let edgeCacheTtl: string;

  const engineMatch = /^\/releases\/engines\/([^/]+)\/([^/]+)$/.exec(path);
  if (engineMatch) {
    const pack = engineMatch[1];
    if (!enginePackRe.test(pack)) return notFound();
    try { filename = decodeURIComponent(engineMatch[2]); } catch { return notFound(); }
    if (/[^A-Za-z0-9._+-]/.test(filename) || filename === "." || filename === "..") return notFound();
    objectKey = `engines/${pack}/${filename}`;
    if (objectKey.length > 1024) return notFound();
    cacheKey = new URL(`/releases/${objectKey}`, url.origin).href;
    const mutableMeta = filename === "manifest.json" || filename === "SHA256SUMS";
    responseTtl = mutableMeta ? latestTtl : versionTtl;
    edgeCacheTtl = responseTtl;
  } else {
    const match = /^\/releases\/(?:download\/v([^/]+)|latest\/download)\/([^/]+)$/.exec(path);
    if (!match) return notFound();
    const fixedVersion = match[1] === undefined ? null : parseReleaseVersion(match[1]);
    if (match[1] !== undefined && !fixedVersion) return notFound();
    try { filename = decodeURIComponent(match[2]); } catch { return notFound(); }
    if (/[^A-Za-z0-9._+-]/.test(filename) || filename === "." || filename === "..") return notFound();
    const version = fixedVersion ?? await latestVersion(bucket, cache, url.origin);
    if (!version) return notFound();
    objectKey = `v${version}/${filename}`;
    if (objectKey.length > 1024) return notFound();
    cacheKey = new URL(`/releases/download/${objectKey}`, url.origin).href;
    responseTtl = fixedVersion !== null ? versionTtl : latestTtl;
    // cacheKey 始终包含具体版本，因此边缘缓存本身可保留 immutable TTL 供固定版本请求复用。
    edgeCacheTtl = versionTtl;
  }

  const cached = await cache.match(cacheKey);
  const range = request.method === "GET" && request.headers.get("Range");
  const condition = request.headers.get("If-None-Match");
  const needsMetadata = request.method === "HEAD" || range || condition;
  const full = !cached && !needsMetadata ? await bucket.get(objectKey) : null;
  const object = !cached && needsMetadata ? await bucket.head(objectKey) : full;
  if (!cached && !object) return notFound();
  const size = cached ? Number(cached.headers.get("Content-Length")) : object!.size;
  const etag = cached ? cached.headers.get("ETag")! : object!.httpEtag;
  const contentType = filename === "install.sh"
    ? "text/plain; charset=utf-8"
    : filename.endsWith(".json")
      ? "application/json; charset=utf-8"
      : filename === "SHA256SUMS"
        ? "text/plain; charset=utf-8"
        : "application/octet-stream";
  const headers = new Headers({
    "Cache-Control": responseTtl,
    "Accept-Ranges": "bytes",
    "Content-Type": contentType,
    "ETag": etag,
  });
  if (condition?.split(",").some(tag => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === etag)) {
    void cached?.body?.cancel();
    return new Response(null, { status: 304, headers });
  }
  if (range && (!request.headers.has("If-Range") || request.headers.get("If-Range") === etag)) {
    void cached?.body?.cancel();
    const part = byteRange(range, size);
    if (!part) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    const end = part.offset + part.length - 1;
    headers.set("Content-Range", `bytes ${part.offset}-${end}/${size}`);
    headers.set("Content-Length", String(part.length));
    if (cached) {
      const slice = await cache.match(new Request(cacheKey, { headers: { Range: `bytes=${part.offset}-${end}` } }));
      if (slice?.status === 206) return new Response(slice.body, { status: 206, headers });
      void slice?.body?.cancel();
    }
    const slice = await bucket.get(objectKey, { range: part });
    return slice ? new Response(slice.body, { status: 206, headers }) : notFound();
  }
  headers.set("Content-Length", String(size));
  if (request.method === "HEAD") {
    void cached?.body?.cancel();
    return new Response(null, { headers });
  }
  if (cached) return new Response(cached.body, { headers });
  const file = full ?? await bucket.get(objectKey);
  if (!file) return notFound();
  // 条件 GET 走 head -> get 时若期间对象被更新，以实际流出的 file 元数据为准，防止新正文配旧 ETag/长度。
  headers.set("ETag", file.httpEtag);
  headers.set("Content-Length", String(file.size));
  if (file.size <= maxCacheBytes) {
    // Independent streams keep a slow client from buffering a large cache fill in Worker memory.
    // Guard with etagMatches so a concurrent update to a mutable manifest never caches new bytes under an old ETag.
    const cacheHeaders = new Headers(headers);
    cacheHeaders.set("Cache-Control", edgeCacheTtl);
    ctx.waitUntil(bucket.get(objectKey, { onlyIf: { etagMatches: file.etag } }).then(copy => {
      if (copy && "body" in copy && copy.etag === file.etag) {
        return cache.put(cacheKey, new Response(copy.body, { headers: cacheHeaders }));
      }
    }));
  }
  return new Response(file.body, { headers });
}
