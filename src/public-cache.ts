/** 边缘缓存 30 秒。发给浏览器的那份不许再缓存：域名的浏览器缓存时间会把短 max-age 抬到几小时，页面轮询就一直读到旧数据。 */
export async function cachedPublic(request: Request, render: () => Promise<Response>) {
  const key = new URL(request.url);
  key.search = "";
  const cache = await caches.open("hub-public-v3");
  let response = await cache.match(key.href);
  if (!response) {
    response = await render();
    if (!response.ok) return response;
    const stored = new Response(response.clone().body, response);
    stored.headers.set("cache-control", "public, max-age=30");
    await cache.put(key.href, stored);
  }
  const fresh = new Response(response.body, response);
  fresh.headers.set("cache-control", "no-store");
  return fresh;
}

export async function invalidateRatings(origin: string, runId: string) {
  const cache=await caches.open("hub-public-v3");
  await Promise.all(["/api/v1/dashboard/overview", `/api/v1/runs/${runId}`, `/api/v1/runs/${runId}/games`].map((path) =>
    cache.delete(new URL(path,origin).href)));
}
