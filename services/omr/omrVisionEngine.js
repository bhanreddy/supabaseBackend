import sharp from 'sharp';
import { calculateTemplateGeometry } from './omrTemplateEngine.js';
import { readOmrPixels } from './omrPixels.js';
export * from './omrPixels.js';

export async function processOmrImage(buffer, options = {}) {
  const templateCode = options.templateCode ?? 'A4_50Q_4OPT_V1';
  const geom = calculateTemplateGeometry({ code: templateCode });
  const { data, info } = await sharp(buffer, { limitInputPixels: 32000000 })
    .rotate()
    .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const result = readOmrPixels(data, width, height, geom, { ...options, templateCode });
  for (const answer of result.answers) {
    const { points } = answer;
    delete answer.points;
    if (!answer.isMultiple && !answer.isAmbiguous && answer.confidence >= (options.confidenceThreshold ?? 70))
      continue;
    const left = Math.max(0, Math.floor(Math.min(...points.map((p) => p.x - p.rad * 1.6))));
    const top = Math.max(0, Math.floor(Math.min(...points.map((p) => p.y - p.rad * 1.3))));
    const right = Math.min(width, Math.ceil(Math.max(...points.map((p) => p.x + p.rad * 1.6))));
    const bottom = Math.min(height, Math.ceil(Math.max(...points.map((p) => p.y + p.rad * 1.3))));
    const crop = await sharp(data, { raw: { width, height, channels: 1 } })
      .extract({ left, top, width: right - left, height: bottom - top })
      .resize({ width: 480, withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    answer.crop = 'data:image/jpeg;base64,' + crop.toString('base64');
  }
  return result;
}
