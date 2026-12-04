import { expect, it } from "vitest";
import { cachedPublic } from "../src/public-cache";

it("keeps public data at the edge for 30 seconds and out of the browser cache", async () => {
  const request = new Request("https://hub.example/api/v1/runs/cache_test?ignored=1");
  const key = "https://hub.example/api/v1/runs/cache_test";
  const cache = await caches.open("hub-public-v3");
  await cache.delete(key);
  let rendered = 0;
  const render = async () => Response.json({ rendered: ++rendered });
  for (let i = 0; i < 2; i++) {
    const response = await cachedPublic(request, render);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ rendered: 1 });
  }
  expect((await cache.match(key))!.headers.get("cache-control")).toBe("public, max-age=30");
  await cache.delete(key);
});
