export async function cachedPublic(request: Request, render: () => Promise<Response>) {
  const key = new URL(request.url);
  key.search = "";
  const cache = await caches.open("hub-public-v3");
  const hit = await cache.match(key.href);
  if (hit) return hit;
  const response = await render();
  if (response.ok) {
    response.headers.set("cache-control","public, max-age=30");
    await cache.put(key.href, response.clone());
  }
  return response;
}

export async function invalidateRatings(origin: string, runId: string) {
  const cache=await caches.open("hub-public-v3");
  await Promise.all(["/api/v1/dashboard/overview", `/api/v1/runs/${runId}`].map((path) =>
    cache.delete(new URL(path,origin).href)));
}
