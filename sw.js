const CACHE_VERSION = "bsn-2a-local-pc-v1";
const APP_CACHE = CACHE_VERSION + "-app";
const RUNTIME_CACHE = CACHE_VERSION + "-runtime";

self.addEventListener("install", event=>{
  event.waitUntil((async()=>{
    const cache = await caches.open(APP_CACHE);
    await cache.addAll(["./", "./index.html", "./backup.html"]);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event=>{
  event.waitUntil((async()=>{
    const keys = await caches.keys();
    await Promise.all(keys.filter(key=>key!==APP_CACHE && key!==RUNTIME_CACHE).map(key=>caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event=>{
  const request = event.request;
  const url = new URL(request.url);
  if(url.origin === self.location.origin && (url.pathname.startsWith("/api/") || url.pathname.startsWith("/uploads/"))){
    event.respondWith(fetch(request));
    return;
  }
  if(request.method !== "GET") return;

  event.respondWith((async()=>{
    try{
      const response = await fetch(request, {cache:"no-store"});
      if(response.ok && url.origin === self.location.origin){
        const cache = await caches.open(RUNTIME_CACHE);
        await cache.put(request, response.clone());
      }
      return response;
    }catch(error){
      const runtime = await caches.open(RUNTIME_CACHE);
      const app = await caches.open(APP_CACHE);
      return (await runtime.match(request)) || (await app.match(request)) || Response.error();
    }
  })());
});

