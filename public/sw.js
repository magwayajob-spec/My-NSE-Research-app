/* The Counter Desk service worker: makes the app installable and lets it open offline.
   Bump VERSION when you publish a new index.html so phones drop the old copy. */
const VERSION='1.3.0-r1', CACHE='counterdesk-'+VERSION;
const CORE=['./','index.html','manifest.webmanifest','account.js','icon-192.png','icon-512.png','icon-maskable-512.png','apple-touch-icon.png'];
self.addEventListener('install',e=>{ e.waitUntil(caches.open(CACHE).then(c=>c.addAll(CORE)).then(()=>self.skipWaiting())); });
self.addEventListener('activate',e=>{ e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('counterdesk-')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())); });
self.addEventListener('fetch',e=>{
  const r=e.request, u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==location.origin||u.pathname.indexOf('/gc/')===0||u.pathname.indexOf('/api/')===0||r.cache==='no-store'||u.search.indexOf('check=')>-1) return;   // never cache the counting script or its hits   // AI calls, other sites and the update check go straight to the network
  if(r.mode==='navigate'){      // the page itself: newest copy when online, saved copy when not
    e.respondWith(fetch(r).then(res=>{ const k=res.clone(); caches.open(CACHE).then(c=>c.put('index.html',k)); return res; })
      .catch(()=>caches.match('index.html').then(m=>m||caches.match('./'))));
    return; }
  e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{ if(res.ok){ const k=res.clone(); caches.open(CACHE).then(c=>c.put(r,k)); } return res; })));
});
