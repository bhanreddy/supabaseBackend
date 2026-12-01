/** Public delivery of the existing public-read avatars; the R2 bucket stays private. */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'If-None-Match, Range',
      'Access-Control-Expose-Headers': 'ETag, Content-Length', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { ...cors, Allow: 'GET, HEAD, OPTIONS' } });
    // Separate public image namespace. Private objects, backups and curriculum
    // keys never match either route, even with the bucket-wide binding.
    const publicImage = /^\/images\/public\/[1-9]\d*\/[a-zA-Z0-9_-]+\/[a-f0-9]{64}\/[a-f0-9]{64}\.(?:jpg|png|webp|gif|avif|svg|bmp|tif|ico|heic|heif)$/.test(url.pathname);
    const avatar = /^\/[1-9]\d*\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/(?:[a-f0-9]{64}|[a-f0-9-]{36})\.jpg$/.test(url.pathname);
    if (!publicImage && !avatar) {
      return new Response('Not found', { status: 404, headers: cors });
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Max-Age': '86400' } });
    const prefix = publicImage ? env.IMAGE_PREFIX : env.AVATAR_PREFIX;
    if (!env.AVATARS || !/^(production|staging)\/[-a-zA-Z0-9_/]+\/(?:avatars|images)$/.test(prefix || '')
      || prefix.split('/').some(part => part === '.' || part === '..' || !part)) {
      return new Response('Delivery unavailable', { status: 503, headers: { ...cors, 'Cache-Control': 'no-store' } });
    }
    try {
      const object = await env.AVATARS.get(publicImage ? `${prefix}${url.pathname.slice('/images'.length)}` : `${prefix}${url.pathname}`);
      if (!object) return new Response('Not found', { status: 404, headers: { ...cors, 'Cache-Control': 'no-store' } });
      const headers = new Headers(cors);
      const types = { jpg:'image/jpeg', png:'image/png', webp:'image/webp', gif:'image/gif', avif:'image/avif', svg:'image/svg+xml',
        bmp:'image/bmp', tif:'image/tiff', ico:'image/x-icon', heic:'image/heic', heif:'image/heif' };
      headers.set('Content-Type', publicImage ? types[url.pathname.split('.').at(-1)] : 'image/jpeg');
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
      headers.set('Content-Length', String(object.size)); headers.set('ETag', object.httpEtag);
      // Short cache lifetime bounds how long a removed photo remains cached.
      headers.set('Cache-Control', 'public, max-age=300');
      if (request.headers.get('If-None-Match') === object.httpEtag) { await object.body?.cancel(); return new Response(null, { status: 304, headers }); }
      if (request.method === 'HEAD') { await object.body?.cancel(); return new Response(null, { headers }); }
      return new Response(object.body, { headers });
    } catch { return new Response('Delivery unavailable', { status: 503, headers: { ...cors, 'Cache-Control': 'no-store' } }); }
  },
};
