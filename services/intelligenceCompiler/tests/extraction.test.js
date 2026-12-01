import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../scripts/extract_sic_event_document.py', import.meta.url));
const python = spawnSync('python3', ['--version']).status === 0;
const poppler = spawnSync('pdftotext', ['-v']).status === 0;
const extract = file => JSON.parse(execFileSync('python3', [script, file], { encoding: 'utf-8' }));

test('extracts PDF text and retains its original page number', { skip: !python || !poppler }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sic-extract-'));
  try {
    const path = join(dir, 'fixture.pdf');
    const page = 'BT /F1 18 Tf 20 80 Td (School field trip procedures) Tj ET';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 120] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 120] /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> >>',
      `<< /Length ${page.length} >>\nstream\n${page}\nendstream`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
      return offset;
    });
    const xref = pdf.length;
    pdf += `xref\n0 7\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
    pdf += `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    writeFileSync(path, pdf);
    assert.deepEqual(extract(path), [{ location_kind: 'page', page_number: 2, body: 'School field trip procedures' }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extracts DOCX Unicode text and rejects XML with a DTD', { skip: !python }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sic-extract-'));
  try {
    const path = join(dir, 'fixture.docx');
    const write = dtd => execFileSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as file:
    file.writestr('word/document.xml', sys.argv[2] + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>పాఠశాల सुरक्षा</w:t></w:r></w:p></w:body></w:document>')
`, path, dtd]);
    write('');
    assert.deepEqual(extract(path), [{ location_kind: 'section', page_number: 1, body: 'పాఠశాల सुरक्षा' }]);
    write('<!DOCTYPE document>');
    assert.equal(spawnSync('python3', [script, path]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
