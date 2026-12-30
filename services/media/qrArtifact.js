import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checksumOf } from '../curriculum/chapterFrameworkSchema.js';
import QRCode from 'qrcode';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { TokenSchema, StyleSchema, fail } from './contracts.js';
export const newQrToken = () => `qr_${crypto.randomBytes(32).toString('base64url')}`;
const COLORS = { graphite: '#202027', burgundy: '#651F34', blue: '#254A68', violet: '#483853' };
let brandImage;
async function officialBrandImage() {
    // This asset is copied unchanged from SuperAdmin/assets/logo.png. Embedding
    // its bounded PNG makes exports self-contained and freezes brand identity.
    brandImage ??= sharp(fileURLToPath(new URL('./assets/nexsyrus-logo.png', import.meta.url)))
        .trim({threshold:10}).resize(256,256,{fit:'contain',background:'#FFFFFF'}).png().toBuffer()
        .then(bytes=>`data:image/png;base64,${bytes.toString('base64')}`)
        .catch(error=>{brandImage=undefined;throw error;});
    return brandImage;
}
export function learningOrigin(env = process.env) {
    let url;
    try {
        url = new URL(env.MEDIA_LEARNING_ORIGIN);
    }
    catch {
        throw fail(503, 'LINKS_UNCONFIGURED', 'Configure the HTTPS learning domain before creating QR codes.');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
        throw fail(503, 'LINKS_UNCONFIGURED', 'Configure an HTTPS origin without a path.');
    return url.origin;
}
export function artifactChecksum(a) { return checksumOf(a); }
export function qrSvg(a) {
    const size = a.modules + 8, margin = a.variant === 'minimal' ? 0 : a.variant === 'square' ? 1 : 3, total = size + margin * 2;
    const frame = a.variant === 'premium-frame' ? `<rect x=".5" y=".5" width="${total - 1}" height="${total - 1}" rx="2" fill="none" stroke="${a.color}" stroke-width=".6"/><path d="M 3 1.5 H ${total - 3} M 3 ${total - 1.5} H ${total - 3}" stroke="${a.color}" stroke-width=".4"/>` : margin ? `<rect x=".3" y=".3" width="${total - .6}" height="${total - .6}" rx="${a.variant === 'soft-rounded' ? 3 : 0}" fill="none" stroke="${a.color}" stroke-width=".4"/>` : '';
    const rectangles = `<path d="${a.cells.map(([x, y]) => `M${x+4} ${y+4}h1v1h-1z`).join('')}"/>`;
    const { x, y, size: plate } = a.logo;
    const brand = a.plain ? '' : a.logo.imageDataUri
        ? `<image x="${x + 4.75}" y="${y + 4.75}" width="${plate-1.5}" height="${plate-1.5}" preserveAspectRatio="xMidYMid meet" href="${a.logo.imageDataUri}"/>`
        : `<path d="M ${x + 5} ${y + 5} L ${x + plate + 3} ${y + plate + 3} M ${x + plate + 3} ${y + 5} L ${x + 5} ${y + plate + 3}" stroke="${a.color}" stroke-width="0.9" fill="none"/>`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#FFFFFF"/>${frame}<g transform="translate(${margin},${margin})"><rect width="${size}" height="${size}" fill="#FFFFFF"/><g fill="${a.color}">${rectangles}</g><rect x="${x + 4}" y="${y + 4}" width="${a.plain?0:plate}" height="${a.plain?0:plate}" fill="#FFFFFF"/>${brand}</g></svg>`;
}
function rasterizeQrSvg(svg, width) {
    const units = Number(/viewBox="0 0 ([\d.]+) /.exec(svg)?.[1]);
    if (!units || !Number.isInteger(width) || width < 1 || width > 4096) throw new Error('Invalid QR raster dimensions.');
    // Rasterize the vector at its final pixel density. Upscaling a tiny default
    // SVG bitmap softens modules and causes false decoder failures and blurry PNGs.
    // Explicit physical SVG dimensions already define a density. Use the viewBox
    // for decoder rasterization to avoid applying millimetre scaling twice.
    const vector = svg.replace(/^(<svg[^>]*?) width="44mm" height="44mm"/, '$1');
    return sharp(Buffer.from(vector), { density: Math.max(72, 72*width/units) }).resize(width, width, { kernel: 'nearest' });
}
export async function qrPng(artifact, width = 2048) { return rasterizeQrSvg(qrSvg(artifact), width).png().toBuffer(); }
export async function decodeArtifact(svg, width, blur = 0) { let pipeline = rasterizeQrSvg(svg, width); if (blur)
    pipeline = pipeline.blur(blur); const { data, info } = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true }); return jsQR(new Uint8ClampedArray(data), info.width, info.height, { inversionAttempts: 'dontInvert' })?.data; }
export async function createQrArtifact(token, style = {}, env = process.env) {
    TokenSchema.parse(token);
    style = StyleSchema.parse(style);
    const payload = `${learningOrigin(env)}/q/${token}`;
    return brandedArtifact(payload,style);
}
export async function brandedArtifact(payload,style,plain=false,print=false) {
    let qr = QRCode.create(payload, { errorCorrectionLevel: 'H' }), n = qr.modules.size, plate = print ? 7 : 11, center = Math.floor(n / 2);
    // Some QR versions place an alignment pattern at the exact center. Select a
    // version with an unreserved center instead of erasing that protected pattern.
    const half = Math.floor(plate/2);
    const clearCenter = () => { for (let y = center - half; y <= center + half; y++)
        for (let x = center - half; x <= center + half; x++)
            if (qr.modules.isReserved(y, x))
                return false; return true; };
    while (!clearCenter() && qr.version < 20) {
        qr = QRCode.create(payload, { errorCorrectionLevel: 'H', version: qr.version + 1 });
        n = qr.modules.size;
        center = Math.floor(n / 2);
    }
    if (!clearCenter())
        throw fail(422, 'QR_VALIDATION_FAILED', 'The center contains protected modules. Publishing is blocked.');
    const imageDataUri = plain?null:await officialBrandImage();
    // A dense matrix can alias at preview sizes even when it decodes at print
    // resolution. Try alternate standard masks without moving protected modules.
    const masks = [qr.maskPattern, ...Array.from({length:8}, (_, i) => i).filter(i => i !== qr.maskPattern)];
    const version = qr.version;
    for (const maskPattern of masks) {
        qr = QRCode.create(payload, { errorCorrectionLevel: 'H', version, maskPattern });
        const cells = [];
        for (let y = 0; y < n; y++)
            for (let x = 0; x < n; x++)
                if (qr.modules.get(y, x)) cells.push([x, y]);
        const artifact = { schemaVersion: 2, payload, modules: n, cells, color: COLORS[style.accent], quietZone: 4, errorCorrection: 'H', logo: { x: center-half, y: center-half, size: plate, brand: 'nexsyrus-superadmin', imageDataUri }, variant: style.variant, maskPattern };
        if(plain) artifact.plain=true;
        const svg = qrSvg(artifact);
        let valid = true;
        for (const [width, blur] of print ? [[260,0],[520,.5]] : [[260,0], [360,0], [360,.4], [420,.5], [1024,0], [2048,0]]) {
            if (await decodeArtifact(svg, width, blur) !== payload) { valid = false; break; }
        }
        if (valid) return { artifact, checksum: artifactChecksum(artifact), svg, validation: 'VALID' };
    }
    throw fail(422, 'QR_VALIDATION_FAILED', 'QR verification failed. Publishing is blocked.');
}
export async function brandLegacyArtifact(artifact) {
    if (artifact.logo?.imageDataUri) return {artifact,checksum:artifactChecksum(artifact)};
    // Re-render the same opaque identity; source bindings and printed tokens stay valid.
    const url=new URL(artifact.payload);
    const token=url.pathname.split('/').at(-1);
    const accent=Object.keys(COLORS).find(key=>COLORS[key]===artifact.color)||'burgundy';
    return createQrArtifact(token,{variant:artifact.variant,accent},{MEDIA_LEARNING_ORIGIN:url.origin});
}
