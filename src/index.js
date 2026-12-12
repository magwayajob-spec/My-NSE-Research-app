/* The Counter Desk: first-party GoatCounter proxy on Cloudflare Workers.
   The app loads /gc/count.js and sends its hits to /gc/count on this same site. This Worker
   forwards them to GoatCounter, so a blocker that lists goatcounter.com or gc.zgo.at does not
   drop them. Everything else is served from the static files in ./public.
   It can only reach the two fixed addresses below, so it cannot be used as an open proxy.
   /api/* is the optional account system (see auth.js). */

import { handleApi } from './auth.js';

const GC_SITE   = 'https://maigwajob.goatcounter.com';   // your GoatCounter address, spelled exactly as in your dashboard URL
const GC_SCRIPT = 'https://gc.zgo.at/count.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    if (url.pathname === '/gc/count.js') return serveScript(request);
    if (url.pathname === '/gc/count') return forwardHit(request, url);
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};

async function serveScript(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: CORS });
  }
  const upstream = await fetch(GC_SCRIPT, { cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!upstream.ok) {
    return new Response('/* counting unavailable */', {
      status: 502, headers: { ...CORS, 'Content-Type': 'application/javascript; charset=utf-8' } });
  }
  return new Response(upstream.body, {
    status: 200,
    headers: { ...CORS, 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

async function forwardHit(request, url) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: CORS });
  }
  const headers = new Headers();
  for (const h of ['user-agent', 'content-type', 'accept-language', 'referer']) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }
  // Pass the visitor's address on, so GoatCounter can work out the country instead of seeing Cloudflare.
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) { headers.set('X-Forwarded-For', ip); headers.set('X-Real-IP', ip); }

  const init = { method: request.method, headers };
  if (request.method === 'POST') {
    const body = await request.arrayBuffer();
    if (body.byteLength > 4096) return new Response('Too large', { status: 413, headers: CORS });
    init.body = body;
  }
  const upstream = await fetch(GC_SITE + '/count' + url.search, init);
  const out = new Headers(CORS);
  const ct = upstream.headers.get('content-type');
  if (ct) out.set('Content-Type', ct);
  out.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
