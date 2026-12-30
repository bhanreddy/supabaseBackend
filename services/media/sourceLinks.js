// Normalize links before encryption and deduplication. Provider requests use the
// extracted ID on a fixed endpoint; never fetch a user-supplied URL directly.
export function youtubeVideoId(value) {
    const message = 'Paste a valid HTTPS YouTube watch, share, Shorts, live or embed link.';
    if (typeof value !== 'string' || value.trim().length > 2048) throw new Error(message);
    if (!/^https:\/\/[a-z0-9.-]+\//i.test(value.trim()) || /[\\<>\s]/.test(value.trim()) ||
        /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value.trim())) throw new Error(message);
    let url;
    try { url = new URL(value.trim()); } catch { throw new Error(message); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new Error(message);
    const host = url.hostname.toLowerCase();
    let id;
    if (host === 'youtu.be') {
        id = /^\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
    } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
        if (/^\/watch\/?$/.test(url.pathname) && url.searchParams.getAll('v').length === 1) id = url.searchParams.get('v');
        else id = /^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
    } else if (['youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(host)) {
        id = /^\/embed\/([A-Za-z0-9_-]{11})\/?$/.exec(url.pathname)?.[1];
    }
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error(message);
    return id;
}

// Never fetch a submitted CDN URL from the API. The in-app reviewer verifies
// actual playback before publication. Preserve signed path and query bytes.
export function smartVideoLink(value, format = 'auto') {
    const invalid = () => { throw new Error('Paste a YouTube video or a direct HTTPS video or playlist URL.'); };
    if (typeof value !== 'string' || !['auto','mp4','hls','dash'].includes(format)) invalid();
    const raw = value.trim();
    if (raw.length > 8192 || !/^https:\/\/[^/?#]+[/?]/i.test(raw) || /[\x00-\x20\x7f\\<>]/.test(raw)) invalid();
    let u;
    try { u = new URL(raw); } catch { invalid(); }
    const h = u.hostname.toLowerCase();
    if (u.username || u.password || !h.includes('.') || h.endsWith('.') ||
        /(^|\.)(localhost|internal|local|home|lan|arpa)$/.test(h) ||
        !/^[a-z0-9.-]+$/.test(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) ||
        h.split('.').some(part=>!part || part.startsWith('-') || part.endsWith('-'))) invalid();
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(h)) {
        if (format !== 'auto') invalid();
        return {provider:'youtube',videoId:youtubeVideoId(raw)};
    }
    if (/(?:^|\.)(?:youtu\.be|youtube(?:-nocookie)?\.com)\./.test(h) ||
        (u.pathname === '/' && !u.search) ||
        /\.(?:html?|js|css|pdf|jpg|png|svg|zip|exe|apk)$/i.test(u.pathname)) invalid();
    const mode = format === 'auto'
        ? /\.m3u8$/i.test(u.pathname) ? 'hls' : /\.mpd$/i.test(u.pathname) ? 'dash' : 'mp4'
        : format;
    return {provider:'direct_url',url:raw,playbackMode:mode};
}
