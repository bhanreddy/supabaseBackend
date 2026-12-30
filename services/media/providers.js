import crypto from 'node:crypto';
import { z } from 'zod';
import { smartVideoLink } from './sourceLinks.js';
import { SourceSchema, fail } from './contracts.js';
import { createR2ObjectStore } from '../content/r2ObjectStore.js';
// Direct links are permitted only in the SmartQR proposal API. The ordinary
// catalogue still accepts exactly SourceSchema through its own input boundary.
const storedSource = z.union([SourceSchema, z.strictObject({
    provider:z.literal('direct_url'), url:z.string().max(8192), playbackMode:z.enum(['mp4','hls','dash'])
}).transform(s=>smartVideoLink(s.url,s.playbackMode))]);
function encryptionKey(env) {
    if (!/^[a-f0-9]{64}$/i.test(env.MEDIA_SOURCE_ENCRYPTION_KEY || ''))
        throw fail(503, 'MEDIA_UNCONFIGURED', 'Media source encryption is not configured.');
    return Buffer.from(env.MEDIA_SOURCE_ENCRYPTION_KEY, 'hex');
}
export function encryptSource(source, env = process.env) {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(env), iv);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(storedSource.parse(source)), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), bytes.toString('base64url')].join('.');
}
export function decryptSource(reference, env = process.env) {
    try {
        const [version, iv, tag, bytes, ...rest] = reference.split('.');
        if (version !== 'v1' || rest.length)
            throw Error();
        const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(env), Buffer.from(iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(tag, 'base64url'));
        return storedSource.parse(JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, 'base64url')), decipher.final()]).toString('utf8')));
    }
    catch (e) {
        if (e.code === 'MEDIA_UNCONFIGURED')
            throw e;
        throw fail(503, 'SOURCE_UNAVAILABLE', 'The video source is unavailable. Try again later.');
    }
}
export const sourceIdentity = source => {
    const parsed=storedSource.parse(source);
    // Both names use the same configured authorization service; do not let
    // provider aliases create duplicate catalogue identities for one HLS asset.
    const canonical=parsed.provider==='hls'?{...parsed,provider:'external_secure'}:parsed;
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
};
export function createMediaProviders({ env = process.env, objectStoreFactory = () => createR2ObjectStore(), fetcher = fetch } = {}) {
    async function youtubeMetadata(s) {
        const id=SourceSchema.parse(s).videoId;
        let response;
        try { response=await fetcher(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`,{signal:AbortSignal.timeout(10000),redirect:'error'}); }
        catch { throw fail(503,'SOURCE_UNAVAILABLE','YouTube could not be reached. Retry source validation.'); }
        if (response.status===401 || response.status===404)
            throw fail(422,'SOURCE_UNAVAILABLE','This YouTube video is private, missing or removed.');
        if (response.status===403)
            throw fail(422,'SOURCE_UNAVAILABLE','YouTube blocked this embed. Check the video’s embedding settings.');
        if (!response.ok) throw fail(503,'SOURCE_UNAVAILABLE','YouTube is temporarily unavailable. Retry the preview.');
        const raw=await response.text();
        if(raw.length>16384)throw fail(503,'SOURCE_UNAVAILABLE','YouTube returned invalid video metadata.');
        let data;try{data=JSON.parse(raw);}catch{throw fail(503,'SOURCE_UNAVAILABLE','YouTube returned invalid video metadata.');}
        if(typeof data.title!=='string'||data.type!=='video')throw fail(422,'SOURCE_UNAVAILABLE','Choose an available YouTube video.');
        return {title:data.title.slice(0,250),provider:'youtube',playbackMode:'youtube'};
    }
    const youtube = { async validateSource(s) { await youtubeMetadata(s);return SourceSchema.parse(s); }, async resolvePlayback(s) { return { provider: 'youtube', playbackMode: 'youtube', videoId: s.videoId, expiresAt: null }; } };
    const privateMp4 = { async validateSource(s) { const store = objectStoreFactory(); if (!s.storageKey.endsWith('.mp4'))
            throw fail(422, 'SOURCE_FORMAT_UNSUPPORTED', 'Use a private MP4 object or a configured adaptive CDN.'); const head = await store.head(s.storageKey); if (!['video/mp4', 'application/mp4'].includes(head.ContentType))
            throw fail(422, 'SOURCE_FORMAT_UNSUPPORTED', 'The stored object must be an MP4 video.'); return s; }, async resolvePlayback(s) { return { provider: 'nexsyrus_cdn', playbackMode: 'mp4', url: await objectStoreFactory().downloadUrl(s.storageKey, 'video/mp4', 600), expiresAt: new Date(Date.now() + 600000).toISOString() }; } };
    const external = { async validateSource(s) { if (!env.MEDIA_AUTH_SERVICE_URL || !env.MEDIA_AUTH_SERVICE_SECRET)
            throw fail(503, 'CDN_UNCONFIGURED', 'Configure the secure CDN authorization adapter first.'); const url = new URL(env.MEDIA_AUTH_SERVICE_URL); if (url.protocol !== 'https:' || url.username || url.password)
            throw fail(503, 'CDN_UNCONFIGURED', 'Use an HTTPS CDN authorization service.'); return s; }, async resolvePlayback(s, context) {
            await this.validateSource(s);
            const response = await fetcher(env.MEDIA_AUTH_SERVICE_URL, { method: 'POST', headers: { authorization: `Bearer ${env.MEDIA_AUTH_SERVICE_SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ assetId: s.assetId, userId: context.userId, resourceId: context.resourceId, sessionId: context.sessionId, expiresIn: 600, playbackMode: s.playbackMode }), signal: AbortSignal.timeout(10000), redirect: 'error' });
            if (!response.ok)
                throw fail(503, 'SOURCE_UNAVAILABLE', 'Connection interrupted. Try opening the video again.');
            const raw = await response.text();
            if (raw.length > 16384)
                throw fail(503, 'SOURCE_UNAVAILABLE', 'The CDN returned invalid authorization.');
            const data = JSON.parse(raw), url = new URL(data.url), allowed = (env.MEDIA_PLAYBACK_HOSTS || '').split(',').filter(Boolean), expires = Date.parse(data.expiresAt);
            if (url.protocol !== 'https:' || url.username || url.password || !allowed.includes(url.hostname) || !Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + 900000 || s.playbackMode === 'hls' && data.segmentAuthorization !== true)
                throw fail(503, 'SOURCE_UNAVAILABLE', 'The CDN returned invalid authorization.');
            return { provider: s.provider, playbackMode: s.playbackMode, url: url.toString(), expiresAt: new Date(expires).toISOString() };
        } };
    const registry = { youtube, nexsyrus_cdn: privateMp4, external_secure: external, hls: external };
    return { async validateSource(source) { const parsed = SourceSchema.parse(source); return registry[parsed.provider].validateSource(parsed); }, async resolvePlayback(source, context) { const s = SourceSchema.parse(source); return registry[s.provider].resolvePlayback(s, context); }, async getMetadata(source) { const s = SourceSchema.parse(source); return s.provider==='youtube'?youtubeMetadata(s):{ provider: s.provider, playbackMode:s.playbackMode }; }, async refreshAuthorization(source, context) { return this.resolvePlayback(source, context); } };
}
