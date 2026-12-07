"""Live OCR checks against a running gateway. Opt-in: every request is real, billable Vertex AI OCR.

Skipped unless RUN_LIVE_TESTS=1. Two one-page requests to POST /v1/ocr, both
through the gateway's own authentication: the PDF fixture as a base64 data URI
in a JSON body, and the PNG fixture as a multipart/form-data upload.

  RUN_LIVE_TESTS=1 GATEWAY_URL=http://localhost:4000 LITELLM_MASTER_KEY=sk-... \
    python3 -m unittest discover -s test/live -p test_ocr_live.py -v

The gateway must serve the OCR group: OCR_ENABLED true (the default) and
GOOGLE_CREDENTIALS_JSON holding a service-account key. GATEWAY_URL defaults to
http://localhost:4000 (the Compose gateway). The key is read from
LITELLM_MASTER_KEY only; any virtual key that lists the group afxm-ocr works.
The fixtures in test/fixtures/ocr hold no real data. Uses the Python standard
library.
"""
import base64
import json
import os
from pathlib import Path
import unittest
import urllib.error
import urllib.parse
import urllib.request
import uuid

ENABLED = os.environ.get("RUN_LIVE_TESTS") == "1"
GATEWAY_URL = (os.environ.get("GATEWAY_URL") or "http://localhost:4000").rstrip("/")
TIMEOUT = 180
OCR_GROUP = "afxm-ocr"
# The x-litellm-model-name header must name the Mistral OCR model the catalog pins.
OCR_MODEL = "mistral-ocr"
FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "ocr"
PDF, PNG = FIXTURES / "sample.pdf", FIXTURES / "sample.png"


def data_uri(content, mime_type):
    return f"data:{mime_type};base64,{base64.b64encode(content).decode('ascii')}"


def multipart(fields, filename, content, content_type):
    """A multipart/form-data body with the text `fields` and one `file` part; returns (body, Content-Type)."""
    boundary = "----gateway-live-" + uuid.uuid4().hex
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
             for name, value in fields.items()]
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
                 f"Content-Type: {content_type}\r\n\r\n".encode() + content + b"\r\n")
    return b"".join(parts) + f"--{boundary}--\r\n".encode(), "multipart/form-data; boundary=" + boundary


class FixtureTests(unittest.TestCase):
    """Offline: the two documents the live requests send are what they claim to be."""

    def test_the_fixtures_are_a_small_pdf_and_a_small_png(self):
        self.assertTrue(PDF.read_bytes().startswith(b"%PDF-"))
        self.assertTrue(PNG.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))
        for fixture in (PDF, PNG):
            self.assertLess(fixture.stat().st_size, 64 * 1024, fixture.name)

    def test_the_multipart_body_holds_the_fields_and_the_file(self):
        body, content_type = multipart({"model": OCR_GROUP}, "sample.png", b"\x89PNG-bytes", "image/png")
        boundary = content_type.split("boundary=", 1)[1]
        self.assertTrue(body.startswith(f"--{boundary}\r\n".encode()))
        self.assertTrue(body.endswith(f"--{boundary}--\r\n".encode()))
        self.assertIn(b'name="model"\r\n\r\nafxm-ocr\r\n', body)
        self.assertIn(b'name="file"; filename="sample.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG-bytes\r\n', body)
        self.assertEqual(data_uri(b"%PDF-", "application/pdf"), "data:application/pdf;base64,JVBERi0=")


@unittest.skipUnless(ENABLED, "live Vertex AI OCR is billable: set RUN_LIVE_TESTS=1 to run")
class LiveOcrTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key = os.environ.get("LITELLM_MASTER_KEY")
        if not cls.key:
            raise RuntimeError("RUN_LIVE_TESTS=1 needs LITELLM_MASTER_KEY in the environment")
        if urllib.parse.urlsplit(GATEWAY_URL).scheme not in ("http", "https"):
            raise RuntimeError(f"GATEWAY_URL={GATEWAY_URL!r} must be an http or https URL")

    def post(self, data, content_type, key=None):
        headers = {"Content-Type": content_type}
        if key is not False:
            headers["Authorization"] = "Bearer " + (key or self.key)
        request = urllib.request.Request(GATEWAY_URL + "/v1/ocr", data=data, headers=headers)
        # The scheme is checked in setUpClass, so this is an http(s) request to the gateway.
        return urllib.request.urlopen(request, timeout=TIMEOUT)  # nosec B310

    def ocr(self, what, data, content_type):
        try:
            return self.post(data, content_type)
        except urllib.error.HTTPError as error:
            detail = error.read(2000).decode(errors="replace")
            hint = " (is OCR_ENABLED true and GOOGLE_CREDENTIALS_JSON set?)" if error.code in (400, 404) else ""
            self.fail(f"{what}: HTTP {error.code} from {GATEWAY_URL}{hint}: {detail}")
        except OSError as error:
            self.fail(f"{what}: gateway unreachable at {GATEWAY_URL}: {error}")

    def check_answer(self, what, response):
        self.assertEqual(response.status, 200)
        header = response.headers.get("x-litellm-model-name")
        self.assertTrue(header, f"{what}: no x-litellm-model-name header")
        self.assertIn(OCR_MODEL, header, f"{what}: answered by {header}")
        payload = json.load(response)
        pages = payload.get("pages")
        self.assertIsInstance(pages, list, f"{what}: no pages list in {json.dumps(payload)[:500]}")
        self.assertEqual(len(pages), 1, f"{what}: the fixture has one page")
        for page in pages:
            self.assertIsInstance(page.get("index"), int, page)
            self.assertIsInstance(page.get("markdown"), str, page)
        self.assertTrue(pages[0]["markdown"].strip(), f"{what}: the page has no text")
        usage = payload.get("usage_info") or {}
        self.assertEqual(usage.get("pages_processed"), 1, f"{what}: usage_info is {usage}")
        return pages[0]["markdown"]

    def test_a_pdf_as_base64_json_returns_one_page_of_markdown(self):
        body = {"model": OCR_GROUP,
                "document": {"type": "document_url", "document_url": data_uri(PDF.read_bytes(), "application/pdf")}}
        with self.ocr("sample.pdf (JSON, base64)", json.dumps(body).encode(), "application/json") as response:
            self.check_answer("sample.pdf", response)

    def test_a_png_as_multipart_upload_returns_one_page_of_markdown(self):
        data, content_type = multipart({"model": OCR_GROUP}, PNG.name, PNG.read_bytes(), "image/png")
        with self.ocr("sample.png (multipart)", data, content_type) as response:
            self.check_answer("sample.png", response)

    def test_ocr_without_a_key_is_rejected_before_any_page_is_read(self):
        body = {"model": OCR_GROUP,
                "document": {"type": "document_url", "document_url": data_uri(PDF.read_bytes(), "application/pdf")}}
        with self.assertRaises(urllib.error.HTTPError) as rejected:
            self.post(json.dumps(body).encode(), "application/json", key=False)
        self.assertEqual(rejected.exception.code, 401)
        rejected.exception.close()


if __name__ == "__main__":
    unittest.main()
