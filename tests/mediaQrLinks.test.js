import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { youtubeVideoId } from '../services/media/sourceLinks.js';
import { SourceInputSchema, CreateMediaSchema, ReplaceSourceSchema } from '../services/media/contracts.js';
import { sourceIdentity } from '../services/media/providers.js';
import { newQrToken, createQrArtifact, brandLegacyArtifact, qrSvg, qrPng, decodeArtifact, artifactChecksum } from '../services/media/qrArtifact.js';

const id = 'AbCdEfGhI_1';
const links = [
    `https://www.youtube.com/watch?v=${id}&t=12&list=lesson`,
    ` https://youtu.be/${id}?si=tracking `,
    `https://youtube.com/shorts/${id}`,
    `https://m.youtube.com/live/${id}`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    `https://music.youtube.com/watch?v=${id}`,
];
const invalid = [
    '', id, 'not a link', `http://youtu.be/${id}`, `javascript:alert(1)`,
    `https://youtube.com.evil.test/watch?v=${id}`, `https://www.youtube.com@evil.test/watch?v=${id}`,
    `https://user:password@youtube.com/watch?v=${id}`, `https://youtube.com:444/watch?v=${id}`,
    `https://youtube.com/playlist?list=${id}`, `https://youtube.com/watch?v=${id}&v=${id}`,
    'https://youtu.be/short', `https://youtu.be/${id}/extra`, `https://example.com/${id}`,
];
test('link inputs normalize supported YouTube URLs to the existing encrypted source identity', () => {
    const canonical = { provider: 'youtube', videoId: id };
    for (const url of links) {
        assert.equal(youtubeVideoId(url), id);
        const parsed = SourceInputSchema.parse({ provider: 'youtube', url });
        assert.deepEqual(parsed, canonical);
        assert.equal(sourceIdentity(parsed), sourceIdentity(canonical));
        assert.deepEqual(CreateMediaSchema.parse({ title: 'Place value', internalName: 'place-value', source: { provider: 'youtube', url } }).source, canonical);
        assert.deepEqual(ReplaceSourceSchema.parse({ reason: 'Update video', expectedVersion: 1, source: { provider: 'youtube', url } }).source, canonical);
    }
    assert.deepEqual(SourceInputSchema.parse(canonical), canonical);
    assert.equal(SourceInputSchema.safeParse({ ...canonical, url: links[0] }).success, false);
});
test('links reject spoofed hosts, credentials, ports, raw IDs, ambiguous IDs and non-video destinations', () => {
    for (const url of invalid) {
        assert.throws(() => youtubeVideoId(url));
        assert.equal(SourceInputSchema.safeParse({ provider: 'youtube', url }).success, false, url);
    }
});
test('official embedded logo leaves protected modules intact and decodes at preview and print sizes', async () => {
    const { artifact, svg } = await createQrArtifact(newQrToken(), { variant: 'premium-frame' }, { MEDIA_LEARNING_ORIGIN: 'https://learn.nexsyrus.com' });
    assert.equal(artifact.logo.brand, 'nexsyrus-superadmin');
    assert.match(artifact.logo.imageDataUri, /^data:image\/png;base64,/);
    assert.match(svg, /<image /);
    assert(!svg.includes('https://youtube.com'));
    const qr = QRCode.create(artifact.payload, { errorCorrectionLevel: 'H', version: (artifact.modules - 17)/4 });
    for (let y = artifact.logo.y; y < artifact.logo.y + artifact.logo.size; y++)
        for (let x = artifact.logo.x; x < artifact.logo.x + artifact.logo.size; x++) assert(!qr.modules.isReserved(y, x));
    for (const size of [260, 360, 2048]) assert.equal(await decodeArtifact(svg, size), artifact.payload);
    const png = await qrPng(artifact);
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 2048); assert.equal(info.height, 2048);
    assert.equal(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data, artifact.payload);
});
test('legacy artwork gains the official logo without changing its identity or stored checksum', async () => {
    const { artifact } = await createQrArtifact(newQrToken(), {}, { MEDIA_LEARNING_ORIGIN: 'https://learn.nexsyrus.com' });
    const legacy = { ...artifact, schemaVersion: 1, logo: { x: Math.floor(artifact.modules/2)-2, y: Math.floor(artifact.modules/2)-2, size: 5 } };
    const before = JSON.stringify(legacy), checksum = artifactChecksum(legacy);
    const branded = await brandLegacyArtifact(legacy);
    assert.equal(branded.artifact.payload, legacy.payload);
    assert.equal(branded.artifact.variant, legacy.variant);
    assert.equal(branded.artifact.color, legacy.color);
    assert.equal(JSON.stringify(legacy), before);
    assert.equal(artifactChecksum(legacy), checksum);
    assert.equal(branded.checksum, artifactChecksum(branded.artifact));
    assert.equal(await decodeArtifact(qrSvg(branded.artifact), 360, .4), legacy.payload);
});
