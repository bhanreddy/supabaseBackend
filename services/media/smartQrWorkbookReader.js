// Spreadsheet decoding runs off the request thread. Return literal cell values
// only. Never evaluate formulas, follow hyperlink targets or open external data.
import { parentPort, workerData } from 'node:worker_threads';
import XLSX from 'xlsx';

function readRows() {
  const buffer = Buffer.from(workerData, 'base64');
  if (buffer.length > 1048576 || buffer.readUInt32LE(0) !== 0x04034b50)
    return { error: 'Choose a SmartQR .xlsx file up to 1 MB.' };
  const book = XLSX.read(buffer, {
    type: 'buffer',
    sheets: ['QR values'],
    sheetRows: 5002,
    cellFormula: true,
    cellHTML: false,
    cellText: false,
    cellDates: true,
    bookVBA: true,
  });
  const sheet = book.Sheets['QR values'];
  if (book.vbaraw || !sheet?.['!ref'])
    return { error: 'Use a macro-free SmartQR workbook with the QR values sheet.' };
  const bounds = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  if (bounds.e.r > 5000 || bounds.e.c >= 32)
    return { error: 'Keep the QR values sheet within 5,000 data rows and 32 columns.' };
  const columns = new Map();
  for (let c = 0; c <= bounds.e.c; c++) {
    const header = sheet[XLSX.utils.encode_cell({ r: 0, c })];
    if (!header?.v) continue;
    const label = String(header.v).trim().toLowerCase();
    if (columns.has(label) || header.f) return { error: 'Use the original, unique column headers.' };
    columns.set(label, c);
  }
  for (const label of ['Slot', 'QR value', 'Topic', 'Page', 'Video URL'])
    if (!columns.has(label.toLowerCase()))
      return { error: `Missing column “${label}” on the QR values sheet.` };
  const rows = [];
  let skipped = 0;
  for (let r = 1; r <= bounds.e.r; r++) {
    const value = (label) => {
      if (!columns.has(label)) return '';
      const cell = sheet[XLSX.utils.encode_cell({ r, c: columns.get(label) })];
      if (!cell) return '';
      if (cell.f || cell.F || !['n', 's', 'z', 'str'].includes(cell.t)) return null;
      return String(cell.v ?? '');
    };
    const url = value('video url');
    if (url !== null && !url.trim()) {
      if (value('slot') || value('qr value')) skipped++;
      continue;
    }
    const row = {
      row: r + 1,
      slot: value('slot'),
      payload: value('qr value'),
      title: value('topic'),
      page: value('page'),
      book_id: value('book id'),
      chapter_id: value('chapter id'),
      url,
    };
    if (Object.values(row).includes(null))
      return {
        error: `Row ${r + 1} needs plain values. Replace formulas, errors or dates before uploading.`,
      };
    rows.push(row);
    if (rows.length > 500) return { error: 'Upload at most 500 video links at a time.' };
  }
  if (!rows.length) return { error: 'Fill in at least one Video URL on the QR values sheet.' };
  return { rows, skipped };
}

try {
  parentPort.postMessage(readRows());
} catch {
  parentPort.postMessage({ error: 'Cannot read this workbook. Save a new copy as .xlsx and retry.' });
}
