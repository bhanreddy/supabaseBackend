"""Extract text from a locally supplied, authorized event document."""
import json
import pathlib
import resource
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as etree
import zipfile

MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_TEXT_BYTES = 8 * 1024 * 1024
MAX_LOCATIONS = 200
MAX_LOCATION_TEXT = 20000
WORD_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def limit_output():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_TEXT_BYTES, MAX_TEXT_BYTES))


def pdf_pages(path):
    with tempfile.TemporaryDirectory() as directory:
        output = pathlib.Path(directory, "text")
        subprocess.run(
            ["pdftotext", "-enc", "UTF-8", "-l", str(MAX_LOCATIONS + 1), str(path), str(output)],
            check=True, timeout=30, capture_output=True, preexec_fn=limit_output,
        )
        pages = output.read_text(encoding="utf-8").split("\f")
        if pages[-1] == "":
            pages.pop()
        return "page", pages


def docx_sections(path):
    with zipfile.ZipFile(path) as archive:
        entry = archive.getinfo("word/document.xml")
        if entry.file_size > MAX_TEXT_BYTES:
            raise ValueError("DOCX main document exceeds extraction limit")
        xml = archive.read(entry).decode("utf-8")
    if "<!DOCTYPE" in xml.upper():
        raise ValueError("DOCX main document must not declare a DTD")
    root = etree.fromstring(xml)
    paragraphs = [
        "".join(node.text or "" for node in paragraph.iter(WORD_NS + "t"))
        for paragraph in root.iter(WORD_NS + "p")
    ]
    text = "\n".join(paragraphs)
    return "section", [text[start:start + MAX_LOCATION_TEXT] for start in range(0, len(text), MAX_LOCATION_TEXT)]


def extract(path):
    if not path.is_file() or path.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("Source must be a regular file no larger than 20 MiB")
    kind, chunks = {".pdf": pdf_pages, ".docx": docx_sections}[path.suffix.lower()](path)
    if len(chunks) > MAX_LOCATIONS or any(len(chunk) > MAX_LOCATION_TEXT for chunk in chunks):
        raise ValueError("Source exceeds the text or location limit")
    return [
        {"location_kind": kind, "page_number": number, "body": text.strip()}
        for number, text in enumerate(chunks, start=1)
        if text.strip()
    ]


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise ValueError("Provide one local PDF or DOCX path")
        print(json.dumps(extract(pathlib.Path(sys.argv[1]).resolve())))
    except (ValueError, OSError, KeyError, subprocess.SubprocessError, zipfile.BadZipFile, etree.ParseError):
        sys.exit("Could not extract text within the supported PDF or DOCX limits")
