"""Read-only PDF checks plus reproducible Poppler previews of isolated output.

Usage: python3 scripts/question_bank_verify_pdfs.py [evidence_directory]
Requires local pdfplumber, Pillow and pdftoppm. Never opens a database/network.
"""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

import pdfplumber
from PIL import Image, ImageOps, ImageDraw

root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / 'docs/question-bank/evidence'
qa = root / 'qa'
qa.mkdir(exist_ok=True)
reports = []
for name, expected_questions, expected_images in [
    ('sample-student', 4, 2), ('sample-teacher', 4, 2),
    ('all-visuals-student', 10, 10), ('all-visuals-teacher', 10, 10),
]:
    path = root / 'pdf' / f'{name}.pdf'
    with pdfplumber.open(path) as pdf:
        texts = [page.extract_text() or '' for page in pdf.pages]
        text = '\n'.join(texts)
        codes = sorted(set(re.findall(r'Q-TS-BIO-G10-CH01-\d{3}', text)))
        images = sum(len(page.images) for page in pdf.pages)
        outside = sum(1 for page in pdf.pages for c in page.chars
                      if c['x0'] < -0.5 or c['x1'] > page.width + 0.5
                      or c['top'] < -0.5 or c['bottom'] > page.height + 0.5)
        a4 = all(abs(page.width - 595.28) < 2 and abs(page.height - 841.89) < 2 for page in pdf.pages)
        assert len(codes) == expected_questions, (name, codes)
        assert images == expected_images, (name, images)
        assert a4 and outside == 0, (name, a4, outside)
        assert '\ufffd' not in text and '\u25a0' not in text, name
        assert 'Q-TS-BIO-G10-CH01-061' in codes and 'Q-TS-BIO-G10-CH01-094' in codes
        if 'student' in name:
            assert 'Teacher key' not in text and 'Correct answer:' not in text, name
        if name == 'sample-teacher':
            for probe in ['C₆H₁₂O₆', 'CO₂', '→', '±', 'μm', 'α']:
                assert probe in text, (name, probe)
        reports.append({
            'file': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
            'pages': len(pdf.pages), 'question_codes': codes, 'images': images, 'a4': a4,
            'no_missing_glyph_markers': True, 'characters_outside_page': outside,
            'q061_pages': [i + 1 for i, value in enumerate(texts) if 'Q-TS-BIO-G10-CH01-061' in value],
            'q094_pages': [i + 1 for i, value in enumerate(texts) if 'Q-TS-BIO-G10-CH01-094' in value],
        })
    subprocess.run(['pdftoppm', '-r', '95', '-png', str(path), str(qa / name)], check=True, capture_output=True)
    pages = sorted(qa.glob(f'{name}-*.png'))
    columns = min(len(pages), 5)
    tile_width, tile_height = 260, 390
    sheet = Image.new('RGB', (columns * tile_width, ((len(pages) + columns - 1) // columns) * tile_height), '#e9edf2')
    draw = ImageDraw.Draw(sheet)
    for i, page in enumerate(pages):
        with Image.open(page) as original:
            thumbnail = ImageOps.contain(original.convert('RGB'), (tile_width - 12, tile_height - 26))
        x, y = (i % columns) * tile_width + 6, (i // columns) * tile_height + 20
        sheet.paste(thumbnail, (x, y))
        draw.text((x, y - 15), f'{name} / {i + 1}', fill='black')
    sheet.save(qa / f'contact-{name}.png')
result = {
    'engine': 'Chrome / Skia via Playwright; verified with pdfplumber and Poppler',
    'scope': 'Actual shared application renderer and frozen isolated snapshots; visual review also required',
    'font_probe': 'C₆H₁₂O₆, CO₂, →, ±, μm, α all present in extracted PDF text',
    'reports': reports,
}
(root / 'pdf-verification.json').write_text(json.dumps(result, indent=2) + '\n')
print(json.dumps(result, indent=2))
