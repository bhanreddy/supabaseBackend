import { subjectLabel, gradeCode } from '../curriculum/primaryCatalog.js';
import XLSX from 'xlsx';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { visible, LESSON } from './lessonSchema.js';

const pad = (slot) => String(slot).padStart(3, '0');
const xml = (s) =>
  s
    .replace(/[\x00-\x1F]/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
const colors = { ink: '#14335B', pine: '#006556', wine: '#902649', violet: '#5A3DA2' };
const styles = ['illustrated', 'compact', 'standalone', 'workbook'];
const defaults = { caption: 'Learning activities', cue: 'Open Scan Book in SchoolIMS', style: 'standalone' };

// All text and decorative marks stay outside the symbol's white square.
export function surround(svg, lesson, style, test) {
  const { caption, cue } = lesson?.print || defaults;
  const art = style === 'illustrated',
    solo = style === 'standalone',
    mono = style === 'workbook';
  const [w, h] = art ? [150, 38] : solo ? [29, 29] : [73, 33];
  const x = solo ? 0 : w - 29 - (art ? 4 : 2),
    y = (h - 29) / 2;
  const symbol = svg.replace('width="44mm" height="44mm"', `x="${x}" y="${y}" width="29" height="29"`);
  if (solo) return symbol.replace('width="29" height="29"', 'width="29mm" height="29mm"');
  const ink = mono ? '#111111' : colors[lesson?.accent || 'ink'];
  const label = (s, top, size, bold) => {
    const left = art ? 34 : 4;
    const width = x - left - 2;
    const shortened =
      s.length > width / (size * 0.6)
        ? s.slice(0, Math.max(2, Math.floor(width / (size * 0.6)) - 2)) + '…'
        : s;
    const length = Math.min(width, shortened.length * size * 0.55);
    return `<text x="${left}" y="${top}" font-family="Arial,sans-serif" font-size="${size}" font-weight="${bold ? 700 : 400}" fill="${ink}" textLength="${length}" lengthAdjust="spacingAndGlyphs">${xml(shortened)}</text>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">
 <rect x=".3" y=".3" width="${w - 0.6}" height="${h - 0.6}" rx="${mono ? 0 : 4}" fill="${mono ? '#FFFFFF' : '#EFF8F7'}" stroke="${ink}" stroke-width=".45"/>
 ${art ? `<circle cx="17" cy="19" r="13" fill="${ink}"/><path d="M7 13Q12 11 17 15Q22 11 27 13V26Q22 24 17 28Q12 24 7 26Z" fill="white"/><path d="M17 15V28M9 16L15 17M9 19L15 20M19 17L25 16M19 20L25 19" stroke="${ink}" stroke-width=".7"/><path d="M25 5L26 8L29 9L26 10L25 13L24 10L21 9L24 8Z" fill="#F3AF28"/>` : ''}
 ${label(test ? 'TEST ONLY' : 'NEXMAXX', art ? 11 : 9, 2.6, true)}
 ${label(caption, art ? 21 : 17, art ? 5 : 3.2, true)}
 ${label(cue, art ? 29 : 24, art ? 3.5 : 2.2, false)}${symbol}</svg>`;
}

function subjectName(rows) {
  return (
    subjectLabel(rows[0].subject)
      .replace(/[^a-z0-9 &_.-]/gi, '')
      .slice(0, 31) || 'Lessons'
  );
}
function poolName(rows) {
  const grade = gradeCode(rows[0].class_code);
  return (/^\d+$/.test(grade) ? 'Class ' + grade : grade) + ' ' + subjectName(rows);
}
function management(m, rows) {
  const wb = XLSX.utils.book_new();
  const add = (name, data, widths) => {
    const sheet = XLSX.utils.aoa_to_sheet(data);
    sheet['!cols'] = widths.map((wch) => ({ wch }));
    sheet['!autofilter'] = { ref: sheet['!ref'] };
    XLSX.utils.book_append_sheet(wb, sheet, name);
  };
  const records = m.assignments.map((a, i) => {
    const r = rows[i],
      l = r.lesson;
    return [
      pad(a.slot),
      l?.title || a.title,
      a.media_state,
      r.published_version ?? '',
      l
        ? visible(l)
            .map((e) => e.type)
            .join(' + ')
        : '',
      l?.layout || '',
      l?.print.style || '',
      a.page ?? '',
      a.chapter_id,
      a.book_id,
      a.placement_id,
      r.destination,
      r.access_policy,
      a.payload,
      m.environment === 'production' ? 'Pending print approval' : 'TEST ONLY',
      '',
      '',
    ];
  });
  add(
    subjectName(rows),
    [
      [
        'QR',
        'Lesson',
        'State',
        'Version',
        'Activities',
        'Layout',
        'Print style',
        'Page',
        'Chapter',
        'Book',
        'Placement',
        'Destination',
        'Access policy',
        'Fixed payload',
        'Release',
        'Owner',
        'Editorial notes',
      ],
      ...records,
    ],
    [8, 30, 14, 10, 38, 16, 16, 10, 22, 28, 46, 25, 32, 46, 24, 20, 48],
  );
  add(
    'Guide',
    [
      ['NexMaxx SmartQR', poolName(rows)],
      ['Environment', m.environment.toUpperCase()],
      ['Manifest', m.manifest_id],
      ['Revision', m.registry_revision],
      ['Editing', 'Change lesson content and publish from SuperAdmin. This workbook is a snapshot.'],
      ['Ownership', 'Use Owner and Editorial notes to plan work. Keep placement and payload unchanged.'],
      ['Access', 'Only published activities are visible to authorised learners.'],
      [
        'Printing',
        m.environment === 'production'
          ? 'Coordinator sign-off and device checks required.'
          : 'Test inventory only. Never place these codes in a book.',
      ],
    ],
    [24, 110],
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
}
async function contact(m, rows, png) {
  const pdf = await PDFDocument.create(),
    bold = await pdf.embedFont(StandardFonts.HelveticaBold),
    regular = await pdf.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0.08, 0.2, 0.35),
    pine = rgb(0.0, 0.38, 0.34),
    slate = rgb(0.28, 0.36, 0.48);
  let page;
  for (const [i, a] of m.assignments.entries()) {
    const k = i % 20;
    if (!k) {
      page = pdf.addPage([595.28, 841.89]);
      page.drawText('NEXMAXX    /    SMARTQR', { x: 32, y: 803, size: 10, font: bold, color: pine });
      page.drawText(
        m.environment === 'production' ? 'CHECK BEFORE PRINT' : 'TEST ONLY    /    DO NOT PRINT IN BOOKS',
        { x: 350, y: 803, size: 9, font: bold, color: rgb(0.62, 0.15, 0.25) },
      );
      page.drawText(poolName(rows), {
        x: 32,
        y: 770,
        size: 24,
        font: bold,
        color: ink,
      });
      page.drawText('Scan Book in SchoolIMS    /    ' + m.environment.toUpperCase(), {
        x: 32,
        y: 750,
        size: 10,
        font: regular,
        color: slate,
      });
      page.drawText('Sheet ' + (1 + i / 20) + ' of ' + Math.ceil(rows.length / 20), {
        x: 498,
        y: 751,
        size: 10,
        font: bold,
        color: ink,
      });
      page.drawText('Registry revision ' + m.registry_revision + '     /     ' + m.manifest_id, {
        x: 32,
        y: 23,
        size: 8,
        font: regular,
        color: slate,
      });
    }
    const x = 32 + (k % 4) * 134,
      y = 604 - Math.floor(k / 4) * 139;
    page.drawRectangle({
      x,
      y,
      width: 128,
      height: 132,
      borderColor: rgb(0.81, 0.87, 0.9),
      borderWidth: 0.7,
    });
    page.drawImage(await pdf.embedPng(png[i]), { x: x + 16, y: y + 30, width: 96, height: 96 });
    const label = 'QR ' + pad(a.slot);
    page.drawText(label, { x: x + 10, y: y + 12, size: 10, font: bold, color: ink });
    const state =
      a.media_state === 'published' ? 'Ready' : a.media_state === 'disabled' ? 'Disabled' : 'Pending';
    page.drawText(state, {
      x: x + 77,
      y: y + 12,
      size: 9,
      font: regular,
      color: state === 'Ready' ? pine : slate,
    });
  }
  return Buffer.from(await pdf.save());
}
export async function addLearningFiles(zip, m, rows, svg, png) {
  const stem = subjectName(rows).replace(/\W+/g, '-');
  zip.append(management(m, rows), { name: stem + '-management.xlsx' });
  zip.append(await contact(m, rows, png), { name: stem + '-contact-sheet.pdf' });
  for (const [i, r] of rows.entries()) {
    const name = 'QR-' + pad(r.slot);
    zip.append(png[i], { name: 'PNG/' + name + '.png' });
    if (r.destination !== LESSON) continue;
    const style = r.lesson?.print.style || defaults.style;
    zip.append(surround(svg[i], r.lesson, style, m.environment !== 'production'), {
      name: 'Selected/' + name + '.svg',
    });
    if (m.environment === 'proof')
      for (const treatment of styles)
        zip.append(surround(svg[i], r.lesson, treatment, true), {
          name: 'Designs/' + treatment + '/' + name + '.svg',
        });
  }
}
