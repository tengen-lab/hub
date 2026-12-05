import { expect, it } from "vitest";
import { createTestEnv, ORIGIN } from "./helpers";

const fixed = "/releases/download/v1/client+gpu.tar";
const floating = "/releases/latest/download/client+gpu.tar";
const immutable = "public, max-age=31536000, immutable";
const latest = "public, max-age=60";
const content = async (r: Response) => new TextDecoder().decode(await r.arrayBuffer());

it("serves a published installer and switches all latest aliases after the pointer cache expires", async () => {
  const { env, request } = createTestEnv();
  const installer = "/releases/latest/download/install.sh";
  for (const version of [1, 2]) {
    await env.RELEASES.put(`v${version}/install.sh`, `installer ${version}`);
    await env.RELEASES.put(`v${version}/client+gpu.tar`, `client ${version}`);
  }
  expect((await request("/install.sh", { method: "HEAD" })).status).toBe(404);
  expect((await request(installer)).status).toBe(404);
  await env.RELEASES.put("latest", "1\n");
  const first = await request("/install.sh");
  expect(first.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(first.headers.get("Cache-Control")).toBe(latest);
  expect(await first.text()).toBe("installer 1");
  expect(await (await request(installer)).text()).toBe("installer 1");
  expect(await content(await request(floating))).toBe("client 1");
  await env.RELEASES.put("latest", "2\n");
  expect(await content(await request(floating))).toBe("client 1");
  const cache = await caches.open("hub-releases");
  const pointer = new URL("/releases/latest", ORIGIN).href;
  expect((await cache.match(pointer))?.headers.get("Cache-Control")).toBe(latest);
  await cache.delete(pointer);
  expect(await (await request("/install.sh")).text()).toBe("installer 2");
  expect(await content(await request(floating, {headers: {Range: "bytes=7-"}}))).toBe("2");
  const old = await request(fixed);
  expect(old.headers.get("Cache-Control")).toBe(immutable);
  expect(await content(old)).toBe("client 1");
});

it.each(["cold", "cached"])("serves ranges, validators and HEAD from a %s release", async source => {
  const { env, request } = createTestEnv();
  const key = "v1/client+gpu.tar";
  const object = (await env.RELEASES.put(key, "0123456789"))!;
  if (source === "cached") {
    expect(await content(await request(fixed))).toBe("0123456789");
    await env.RELEASES.delete(key); // subsequent responses must come from the edge cache
  }
  const head = await request(fixed, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Length")).toBe("10");
  expect(head.headers.get("ETag")).toBe(object.httpEtag);
  expect(head.headers.get("Accept-Ranges")).toBe("bytes");
  expect(await content(head)).toBe("");
  for (const method of ["GET", "HEAD"]) {
    for (const tag of [object.httpEtag, '*', `"other", W/${object.httpEtag}`]) {
      const same = await request(fixed, { method, headers: { "If-None-Match": tag, Range: "bytes=3-" } });
      expect(same.status).toBe(304);
      expect(same.headers.get("ETag")).toBe(object.httpEtag);
      expect(await content(same)).toBe("");
    }
  }
  for (const [range, bytes, actual] of [
    ["1-4", "1234", "1-4"], ["7-", "789", "7-9"], ["-2", "89", "8-9"], ["8-99", "89", "8-9"], ["-99", "0123456789", "0-9"],
  ]) {
    const part = await request(fixed, { headers: { Range: `bytes=${range}`, "If-Range": object.httpEtag } });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe(`bytes ${actual}/10`);
    expect(part.headers.get("Content-Length")).toBe(String(bytes.length));
    expect(await content(part)).toBe(bytes);
  }
  for (const bad of ["10-", "4-1", "-0", "-"]) {
    const part = await request(fixed, { headers: { Range: `bytes=${bad}` } });
    expect(part.status).toBe(416);
    expect(part.headers.get("Content-Range")).toBe("bytes */10");
  }
  const changed = await request(fixed, { headers: { Range: "bytes=6-", "If-Range": '"previous"' } });
  expect(changed.status).toBe(200);
  expect(await content(changed)).toBe("0123456789");
});

it("only serves safe versioned filenames from the releases bucket", async () => {
  const { env, request } = createTestEnv();
  await env.ARTIFACT_BUCKET.put("v1/artifact-only", "private");
  await env.RELEASES.put("v1/client+gpu.tar", "ok");
  expect(await content(await request(fixed.replace("+", "%2B")))).toBe("ok");
  for (const path of ["v1/artifact-only", "v1/missing", "v1/nested/file", "v1/a%2Fb", "v1/%2E%2E%2Flatest",
    "v1/a%5Cb", "v1/a%20b", "v1/%00", "v1/%zz", "v1/", "v0/client", "v01/client", "v1.1/client",
    "v0.0.0/client", "v0.01.0/client", "v1.2.3-rc1/client", "v1.2.3.4/client"]) {
    expect((await request(`/releases/download/${path}`)).status, path).toBe(404);
  }
  for (const pointer of ["", "0", "v0", "0.0.0", "v0.0.0", "0.1", "v0.01.0", "v1/install.sh", "1\n2", "../v1"]) {
    await env.RELEASES.put("latest", pointer);
    expect((await request(floating)).status).toBe(404);
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    expect((await request(fixed, { method })).status).toBe(405);
  }
  expect(await (await env.RELEASES.get("v1/client+gpu.tar"))!.text()).toBe("ok");
});

it("serves SemVer releases alongside legacy numeric versions", async () => {
  const { env, request } = createTestEnv();
  const cache = await caches.open("hub-releases");
  const pointer = new URL("/releases/latest", ORIGIN).href;
  await env.RELEASES.put("v16/install.sh", "installer 16");
  await env.RELEASES.put("v0.17.0/install.sh", "installer 0.17.0");
  await env.RELEASES.put("v0.17.0/engine-0.17.0.tar.zst", "engine 0.17.0");
  await env.RELEASES.put("v1.0.0/install.sh", "installer 1.0.0");

  await env.RELEASES.put("latest", "16\n");
  expect(await (await request("/install.sh")).text()).toBe("installer 16");

  await env.RELEASES.put("latest", "0.17.0\n");
  await cache.delete(pointer);
  expect(await (await request("/install.sh")).text()).toBe("installer 0.17.0");

  const fixedSemver = await request("/releases/download/v0.17.0/engine-0.17.0.tar.zst");
  expect(fixedSemver.status).toBe(200);
  expect(fixedSemver.headers.get("Cache-Control")).toBe(immutable);
  expect(await content(fixedSemver)).toBe("engine 0.17.0");

  await env.RELEASES.put("latest", "v1.0.0\n");
  await cache.delete(pointer);
  expect(await (await request("/install.sh")).text()).toBe("installer 1.0.0");
});

it("serves immutable third-party engine packs from the releases bucket with path validation", async () => {
  const { env, request } = createTestEnv();
  await env.RELEASES.put("engines/xiangqi-v1/pikafish-20260906-linux-x86_64.tar.gz", "tar-bytes");
  await env.RELEASES.put("engines/xiangqi-v1/manifest.json", '{"ok":true}');

  const tar = await request("/releases/engines/xiangqi-v1/pikafish-20260906-linux-x86_64.tar.gz");
  expect(tar.status).toBe(200);
  expect(tar.headers.get("Cache-Control")).toBe(immutable);
  expect(tar.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(await content(tar)).toBe("tar-bytes");

  const manifest = await request("/releases/engines/xiangqi-v1/manifest.json");
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get("Cache-Control")).toBe(latest);
  expect(manifest.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  expect(await manifest.text()).toBe('{"ok":true}');

  for (const badPath of [
    "/releases/engines/..%2Fv1/file",
    "/releases/engines/BadUpper/file",
    "/releases/engines/xiangqi-v1/a%2Fb",
    "/releases/engines/xiangqi-v1/missing.tar.gz",
  ]) {
    expect((await request(badPath)).status, badPath).toBe(404);
  }
});
