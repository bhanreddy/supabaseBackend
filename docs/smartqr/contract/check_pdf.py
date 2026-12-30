"""Offline preflight. Use trusted release PDFs in an isolated QA environment."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path

import pymupdf
from PIL import Image
import zxingcpp


def check(manifest, pdf, sheets):
    data = json.loads(manifest)
    if data.get("schema_version") != "2.0" or data.get("access_policy") != "schoolims_scanner_only":
        raise ValueError("Unexpected manifest")
    expected = Counter()
    for i, item in enumerate(data["assignments"], 1):
        page = i if sheets else item["page"]
        if not page:
            raise ValueError("Missing final pagination")
        expected[page, item["payload"].encode("ascii")] += 1
    decoded = Counter()
    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        for n, page in enumerate(doc, 1):
            if page.get_links():
                raise ValueError(f"Clickable link on page {n}")
            pix = page.get_pixmap(dpi=300, colorspace=pymupdf.csGRAY, alpha=False)
            image = Image.frombytes("L", (pix.width, pix.height), pix.samples)
            for code in zxingcpp.read_barcodes(image, formats=zxingcpp.BarcodeFormat.QRCode):
                decoded[n, code.bytes] += 1
    if not expected or expected != decoded:
        raise ValueError("Mismatch in bytes, number of codes or physical PDF pages")
    return {"symbols": sum(decoded.values()), "dpi": 300, "manifest_hash": sha256(manifest).hexdigest(),
            "pdf_hash": sha256(pdf).hexdigest(), "mode": "sheet" if sheets else "book"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--sheet", action="store_true", help="One symbol per page in ordinal order")
    args = parser.parse_args()
    print(json.dumps(check(args.manifest.read_bytes(), args.pdf.read_bytes(), args.sheet), indent=2))
