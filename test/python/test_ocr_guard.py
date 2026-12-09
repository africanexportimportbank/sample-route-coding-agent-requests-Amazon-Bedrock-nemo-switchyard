"""switchyard_gateway.ocr_guard: the rules for POST /v1/ocr, without LiteLLM."""
import base64
import importlib.util
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
# ocr_guard has no third-party imports, so the module loads on the host.
_spec = importlib.util.spec_from_file_location(
    "ocr_guard", ROOT / "docker" / "gateway" / "switchyard_gateway" / "ocr_guard.py")
guard = importlib.util.module_from_spec(_spec)
sys.modules["ocr_guard"] = guard  # dataclasses looks its module up while the class is built
_spec.loader.exec_module(guard)

PDF = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" \
      b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 32
TIFF_LE = b"II*\x00" + b"\x00" * 32
TIFF_BE = b"MM\x00*" + b"\x00" * 32
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 32
LIMITS = guard.Settings(enabled=True, max_bytes=1024 * 1024, max_pages=5)


def uri(content, mime="application/pdf"):
    return f"data:{mime};base64,{base64.b64encode(content).decode()}"


def body(**overrides):
    request = {"model": "afxm-ocr", "document": {"type": "document_url", "document_url": uri(PDF)}}
    request.update(overrides)
    return request


def check(request, limits=LIMITS, fields=None):
    return guard.check_request(request, set(request) if fields is None else fields, limits)


class RejectionMixin:
    def rejected(self, status, text, call, *args, **kwargs):
        with self.assertRaises(guard.Rejected) as caught:
            call(*args, **kwargs)
        self.assertEqual(caught.exception.status, status, caught.exception.message)
        self.assertIn(text, caught.exception.message)
        return caught.exception


class SettingsTests(unittest.TestCase):
    def test_ocr_is_on_with_default_limits_unless_configured(self):
        for environ in ({}, {"OCR_ENABLED": ""}, {"OCR_ENABLED": "  "}, {"OCR_ENABLED": "true"}):
            self.assertEqual(guard.settings(environ),
                             guard.Settings(enabled=True, max_bytes=15 * 1024 * 1024, max_pages=100))

    def test_ocr_is_switched_off_by_the_flag(self):
        for environ in ({"OCR_ENABLED": "false"}, {"OCR_ENABLED": " FALSE "}):
            self.assertEqual(guard.settings(environ),
                             guard.Settings(enabled=False, max_bytes=15 * 1024 * 1024, max_pages=100))

    def test_the_flag_and_the_limits_are_read(self):
        for flag in ("true", "True", " TRUE "):
            self.assertTrue(guard.settings({"OCR_ENABLED": flag}).enabled)
        self.assertEqual(guard.settings({"OCR_ENABLED": "true", "OCR_MAX_FILE_MB": "8", "OCR_MAX_PAGES": " 40 "}),
                         guard.Settings(enabled=True, max_bytes=8 * 1024 * 1024, max_pages=40))
        self.assertEqual(guard.settings({"OCR_MAX_FILE_MB": "", "OCR_MAX_PAGES": "  "}).max_pages, 100)

    def test_a_bad_flag_stops_the_container(self):
        for flag in ("yes", "1", "on", "enabled"):
            with self.assertRaisesRegex(ValueError, "OCR_ENABLED=.* must be true or false"):
                guard.settings({"OCR_ENABLED": flag})

    def test_limits_outside_their_range_stop_the_container(self):
        for value in ("0", "-1", "20", "50", "1.5", "big"):
            with self.assertRaisesRegex(ValueError, "OCR_MAX_FILE_MB="):
                guard.settings({"OCR_MAX_FILE_MB": value})
        for value in ("0", "1001", "ten"):
            with self.assertRaisesRegex(ValueError, "OCR_MAX_PAGES="):
                guard.settings({"OCR_MAX_PAGES": value})
        ceiling = guard.settings({"OCR_MAX_FILE_MB": "19", "OCR_MAX_PAGES": "1000"})
        self.assertEqual((ceiling.max_bytes, ceiling.max_pages), (19 * 1024 * 1024, 1000))
        # The same ceiling as the stack setting, under the 20 MB the WAF lets through.
        self.assertEqual(guard.CEILING_FILE_MB, 19)
        self.assertIn(f"MAX_OCR_FILE_MB = {guard.CEILING_FILE_MB};", (ROOT / "lib" / "config.ts").read_text())


class AccessTests(unittest.TestCase):
    """OCR is restricted by key or team: it is not open to every key."""

    def test_a_key_with_no_model_list_may_not_use_ocr(self):
        # LiteLLM lets such a key call every chat model; that default does not open OCR.
        for models in (None, [], ()):
            self.assertFalse(guard.may_use_ocr(models, models, "internal_user"))

    def test_other_models_wildcards_and_access_to_everything_do_not_count(self):
        for models in (["complex"], ["claude-sonnet", "simple"], ["*"], ["all-proxy-models"], ["afxm-ocr-2"],
                       ["AFXM-OCR"], ["gemini/gemini-*"]):
            self.assertFalse(guard.may_use_ocr(models, [], "internal_user"), models)

    def test_the_group_named_on_the_key_or_on_its_team_opens_it(self):
        self.assertTrue(guard.may_use_ocr(["complex", "afxm-ocr"], [], "internal_user"))
        self.assertTrue(guard.may_use_ocr([], ["afxm-ocr"], "internal_user_viewer"))
        self.assertTrue(guard.may_use_ocr(None, ("afxm-ocr",), None))

    def test_a_proxy_admin_may_always_use_it(self):
        self.assertTrue(guard.may_use_ocr([], [], "proxy_admin"))
        for role in ("proxy_admin_viewer", "internal_user", "org_admin", "", None):
            self.assertFalse(guard.may_use_ocr([], [], role), role)


class ParameterTests(RejectionMixin, unittest.TestCase):
    def test_the_documented_parameters_pass(self):
        self.assertEqual(guard.PARAMETERS, {"model", "document", "pages", "include_image_base64", "image_limit",
                                            "image_min_size"})
        document = check(body(pages=[0, 2], include_image_base64=True, image_limit=10, image_min_size=64))
        self.assertEqual((document.field, document.content, document.mime_type, document.url),
                         ("document_url", PDF, "application/pdf", None))
        self.assertEqual(check(body()).content, PDF)

    def test_an_unknown_parameter_is_refused_by_name(self):
        for name in ("api_base", "req_format", "bbox_annotation_format", "document_annotation_prompt", "stream",
                     "messages", "extra_body", "id"):
            error = self.rejected(400, f"Unknown OCR parameter: {name}.", check, body(**{name: "x"}))
            self.assertIn("Allowed: document, image_limit, image_min_size, include_image_base64, model, pages",
                          error.message)
        self.rejected(400, "Unknown OCR parameter: a, b.", check, body(), fields={"model", "document", "b", "a"})

    def test_only_the_ocr_group_is_served(self):
        for model in ("complex", "claude-sonnet", "vertex_ai/mistral-ocr-2505", "mistral/mistral-ocr-latest",
                      "gemini/gemini-2.5-flash", "", None, 7):
            self.rejected(400, "The OCR endpoint serves the model afxm-ocr only.", check, body(model=model))
        request = body()
        del request["model"]
        self.rejected(400, "serves the model afxm-ocr only", check, request)

    def test_pages_is_a_list_of_distinct_page_numbers_from_zero(self):
        self.assertIsNotNone(check(body(pages=[0])))
        self.assertIsNotNone(check(body(pages=[4, 0, 2, 1, 3])))
        for pages in ("0", 0, {"0": 1}, [], (0, 1)):
            self.rejected(400, "pages must be a list of page numbers, counted from 0.", check, body(pages=pages))
        for pages in ([-1], [0, "1"], [1.5], [True], [None], [10**6 + 1]):
            self.rejected(400, "Each page number must be a whole number", check, body(pages=pages))
        self.rejected(400, "pages lists a page twice.", check, body(pages=[0, 1, 0]))

    def test_pages_over_the_page_limit_is_refused(self):
        self.assertIsNotNone(check(body(pages=[0, 1, 2, 3, 4])))
        self.rejected(413, "pages lists more than 5 pages.", check, body(pages=[0, 1, 2, 3, 4, 5]))

    def test_the_other_parameters_are_typed_and_bounded(self):
        for value in ("true", 1, 0, [True]):
            self.rejected(400, "include_image_base64 must be true or false.", check, body(include_image_base64=value))
        for value in (-1, 1001, "5", 2.5, True):
            self.rejected(400, "image_limit must be a whole number between 0 and 1000.", check, body(image_limit=value))
        for value in (-1, 10**5 + 1, "64", False):
            self.rejected(400, "image_min_size must be a whole number between 0 and 100000.", check,
                          body(image_min_size=value))
        self.assertIsNotNone(check(body(image_limit=0, image_min_size=0, include_image_base64=False)))
        # An explicit null is the same as leaving the parameter out.
        self.assertIsNotNone(check(body(pages=None, include_image_base64=None, image_limit=None, image_min_size=None)))


class DocumentTests(RejectionMixin, unittest.TestCase):
    def test_the_document_must_be_an_object_with_a_known_type(self):
        for document in (None, "https://example.com/a.pdf", [uri(PDF)], 7):
            self.rejected(400, "document must be an object", check, body(document=document))
        for kind in (None, "url", "base64", "file_id", "DOCUMENT_URL"):
            self.rejected(400, "document.type must be document_url or image_url.", check,
                          body(document={"type": kind, "document_url": uri(PDF)}))

    def test_a_document_type_that_is_not_a_string_is_a_400_not_an_error(self):
        # A JSON list or object is not hashable; the lookup used to raise TypeError (HTTP 500).
        for kind in ([], ["document_url"], {}, {"document_url": 1}, 7, True):
            self.rejected(400, "document.type must be document_url or image_url.", check,
                          body(document={"type": kind, "document_url": uri(PDF)}))

    def test_a_file_document_in_json_is_sent_to_multipart(self):
        # In JSON, `file` would be a path on the gateway's own disk.
        self.rejected(400, "Send a file as multipart/form-data", check,
                      body(document={"type": "file", "file": "/etc/passwd"}))

    def test_an_uploaded_file_is_read_from_memory_and_typed_by_its_bytes(self):
        # LiteLLM 1.113 hands a multipart upload to the hook as an in-memory file.
        import io

        document = check(body(document={"type": "file", "file": io.BytesIO(PDF), "mime_type": "application/pdf"}))
        self.assertEqual((document.field, document.content, document.mime_type, document.url),
                         ("document_url", PDF, "application/pdf", None))
        image = check(body(document={"type": "file", "file": io.BytesIO(PNG)}))
        self.assertEqual((image.field, image.mime_type), ("image_url", "image/png"))
        self.rejected(415, "must be a PDF, PNG, JPEG, TIFF or WebP file", check,
                      body(document={"type": "file", "file": io.BytesIO(b"MZ\x90\x00 not a pdf"),
                                     "mime_type": "application/pdf"}))
        self.rejected(415, "The document is image/png, not the application/pdf the request states.", check,
                      body(document={"type": "file", "file": io.BytesIO(PNG), "mime_type": "application/pdf"}))
        self.rejected(400, "The document is empty.", check, body(document={"type": "file", "file": io.BytesIO(b"")}))
        self.rejected(413, "The document is larger than 1 MB.", check,
                      body(document={"type": "file", "file": io.BytesIO(b"%PDF-1.4\n" + b"\n" * (1024 * 1024))}))
        self.rejected(400, "Unknown document field: document_url.", check,
                      body(document={"type": "file", "file": io.BytesIO(PDF), "document_url": uri(PDF)}))
        for value in (b"raw bytes", None, 7):
            self.rejected(400, "Send a file as multipart/form-data", check,
                          body(document={"type": "file", "file": value}))

    def test_unknown_document_fields_and_a_missing_url_are_refused(self):
        self.rejected(400, "Unknown document field: image_url.", check,
                      body(document={"type": "document_url", "document_url": uri(PDF), "image_url": uri(PNG)}))
        self.rejected(400, "Unknown document field: file_id.", check,
                      body(document={"type": "document_url", "document_url": uri(PDF), "file_id": "x"}))
        for value in (None, "", 7, ["x"]):
            self.rejected(400, "document.document_url must be an https URL or a base64 data URI.", check,
                          body(document={"type": "document_url", "document_url": value}))
        self.rejected(400, "document.image_url must be an https URL", check, body(document={"type": "image_url"}))
        self.rejected(400, "document.mime_type must be a string.", check,
                      body(document={"type": "document_url", "document_url": uri(PDF), "mime_type": 7}))

    def test_each_allowed_type_passes_by_its_first_bytes(self):
        self.assertEqual(guard.MIME_TYPES, ("application/pdf", "image/png", "image/jpeg", "image/tiff", "image/webp"))
        for content, mime in ((PDF, "application/pdf"), (PNG, "image/png"), (JPEG, "image/jpeg"),
                              (TIFF_LE, "image/tiff"), (TIFF_BE, "image/tiff"), (WEBP, "image/webp")):
            self.assertEqual(guard.sniff(content), mime)
            document = check(body(document={"type": "document_url", "document_url": uri(content, mime)}))
            self.assertEqual((document.content, document.mime_type), (content, mime))
        for content, mime in ((PNG, "image/png"), (JPEG, "image/jpeg"), (WEBP, "image/webp"), (TIFF_LE, "image/tiff")):
            document = check(body(document={"type": "image_url", "image_url": uri(content, mime)}))
            self.assertEqual((document.field, document.mime_type), ("image_url", mime))

    def test_other_content_is_refused_whatever_it_claims_to_be(self):
        for content in (b"GIF89a" + b"\x00" * 16, b"PK\x03\x04" + b"\x00" * 16, b"<html><body>", b"MZ\x90\x00",
                        b"{\"a\": 1}", b"\x00" * 16, b"RIFF\x24\x00\x00\x00WAVEfmt ", b" %PDF-1.4"):
            self.assertIsNone(guard.sniff(content))
            for mime in ("application/pdf", "image/png", "application/octet-stream"):
                self.rejected(415, "The document must be a PDF, PNG, JPEG, TIFF or WebP file.", check,
                              body(document={"type": "document_url", "document_url": uri(content, mime)}))

    def test_a_declared_type_that_differs_from_the_bytes_is_refused(self):
        self.rejected(415, "The document is image/png, not the application/pdf the request states.", check,
                      body(document={"type": "document_url", "document_url": uri(PNG, "application/pdf")}))
        self.rejected(415, "The document is application/pdf, not the image/jpeg the request states.", check,
                      body(document={"type": "document_url", "document_url": uri(PDF), "mime_type": "image/jpeg"}))
        # mime_type on the document wins over the data URI's own type.
        self.rejected(415, "not the image/webp the request states", check,
                      body(document={"type": "document_url", "document_url": uri(PDF), "mime_type": "image/webp"}))

    def test_common_aliases_and_a_generic_type_are_accepted(self):
        for content, declared in ((JPEG, "image/jpg"), (JPEG, "IMAGE/JPEG"), (TIFF_LE, "image/tif"),
                                  (PDF, "application/x-pdf"), (PDF, "application/octet-stream"), (PNG, "")):
            self.assertEqual(guard.check_content(content, declared, "document_url", LIMITS), guard.sniff(content))
        untyped = "data:;base64," + base64.b64encode(PDF).decode()
        self.assertEqual(check(body(document={"type": "document_url", "document_url": untyped})).mime_type,
                         "application/pdf")

    def test_an_image_url_document_must_be_an_image(self):
        self.rejected(415, "An image_url document must be a PNG, JPEG, TIFF or WebP image.", check,
                      body(document={"type": "image_url", "image_url": uri(PDF)}))

    def test_a_malformed_data_uri_is_refused(self):
        for value in ("data:application/pdf," + base64.b64encode(PDF).decode(), "data:application/pdf;base64",
                      "data:text/html,<script>"):
            self.rejected(400, "document.document_url is not a base64 data URI.", check,
                          body(document={"type": "document_url", "document_url": value}))
        for value in ("data:application/pdf;base64,@@@@", "data:application/pdf;base64,JVBERi0xLjQ",
                      "data:application/pdf;base64,JVBE Ri0x"):
            self.rejected(400, "document.document_url is not valid base64.", check,
                          body(document={"type": "document_url", "document_url": value}))
        self.rejected(400, "The document is empty.", check,
                      body(document={"type": "document_url", "document_url": "data:application/pdf;base64,"}))

    def test_a_document_over_the_size_limit_is_refused_with_413(self):
        small = guard.Settings(enabled=True, max_bytes=1024 * 1024, max_pages=5)
        at_limit = PDF + b"\n" * (small.max_bytes - len(PDF))
        self.assertEqual(len(check(body(document={"type": "document_url", "document_url": uri(at_limit)}), small).content),
                         small.max_bytes)
        for extra in (1, 4096):
            self.rejected(413, "The document is larger than 1 MB.", check,
                          body(document={"type": "document_url", "document_url": uri(at_limit + b"\n" * extra)}), small)
        self.rejected(413, "The document is larger than 1 MB.", guard.check_content, at_limit + b"x", None,
                      "document_url", small)

    def test_an_oversized_data_uri_is_refused_before_it_is_decoded(self):
        tiny = guard.Settings(enabled=True, max_bytes=1024 * 1024, max_pages=5)
        # Not base64 at all: the length check answers first.
        garbage = "data:application/pdf;base64," + "!" * (tiny.max_bytes * 2)
        self.rejected(413, "larger than 1 MB", check, body(document={"type": "document_url", "document_url": garbage}),
                      tiny)


class PageLimitTests(RejectionMixin, unittest.TestCase):
    def pdf(self, pages):
        return b"%%PDF-1.4\n<< /Type /Pages /Count %d >>\n" % pages + b"<< /Type /Page /Parent 1 0 R >>\n" * pages

    def test_pdf_pages_counts_page_objects_not_the_page_tree(self):
        self.assertEqual(guard.pdf_pages(PDF), 1)
        self.assertEqual(guard.pdf_pages(self.pdf(7)), 7)
        self.assertEqual(guard.pdf_pages(b"%PDF-1.4 << /Type/Page >> << /Type  /Page>> << /Type /Pages >>"), 2)
        self.assertEqual(guard.pdf_pages(b"%PDF-1.4"), 0)

    def test_a_pdf_within_the_limit_passes_and_reports_its_pages(self):
        self.assertEqual(guard.check_pages(self.pdf(5), "application/pdf", None, LIMITS), 5)
        # A PDF whose pages are hidden in compressed streams still counts as one.
        self.assertEqual(guard.check_pages(b"%PDF-1.4", "application/pdf", None, LIMITS), 1)

    def test_a_pdf_over_the_limit_needs_a_pages_list(self):
        self.rejected(413, "The document has more than 5 pages; send a `pages` list.", guard.check_pages, self.pdf(6),
                      "application/pdf", None, LIMITS)
        self.assertEqual(guard.check_pages(self.pdf(600), "application/pdf", [0, 1, 599], LIMITS), 3)

    def test_an_image_is_one_page(self):
        for content, mime in ((PNG, "image/png"), (JPEG, "image/jpeg"), (TIFF_LE, "image/tiff"), (WEBP, "image/webp")):
            self.assertEqual(guard.check_pages(content, mime, None, LIMITS), 1)


class UrlTests(RejectionMixin, unittest.TestCase):
    """SSRF: a document URL is https on 443, without credentials, and never an internal host."""

    def test_public_https_urls_pass_and_return_the_host(self):
        for url, host in (("https://example.com/a.pdf", "example.com"),
                          ("https://Files.Example.COM:443/a/b.pdf?x=1#y", "files.example.com"),
                          ("https://example.com./a.pdf", "example.com"),
                          ("https://8.8.8.8/a.pdf", "8.8.8.8"),
                          ("https://[2606:4700:4700::1111]/a.pdf", "2606:4700:4700::1111")):
            self.assertEqual(guard.check_url(url), host)
        document = check(body(document={"type": "document_url", "document_url": "https://example.com/a.pdf",
                                        "mime_type": "application/pdf"}))
        self.assertEqual((document.url, document.content, document.mime_type),
                         ("https://example.com/a.pdf", None, "application/pdf"))

    def test_only_https_is_accepted(self):
        for url in ("http://example.com/a.pdf", "ftp://example.com/a.pdf", "file:///etc/passwd", "gopher://example.com/",
                    "//example.com/a.pdf", "example.com/a.pdf", "HTTP://example.com/a.pdf", "s3://bucket/key",
                    "reducto://file-id", "javascript:alert(1)"):
            self.rejected(400, "The document URL must use https, or be a base64 data URI.", guard.check_url, url)
        self.rejected(400, "must use https", check,
                      body(document={"type": "document_url", "document_url": "http://example.com/a.pdf"}))

    def test_credentials_in_the_url_are_refused(self):
        for url in ("https://user:pass@example.com/a.pdf", "https://user@example.com/a.pdf",
                    "https://example.com@169.254.169.254/a.pdf", "https://:@example.com/"):
            self.rejected(400, "The document URL must not carry credentials.", guard.check_url, url)

    def test_only_port_443_is_accepted(self):
        for url in ("https://example.com:8443/a.pdf", "https://example.com:80/", "https://example.com:22/",
                    "https://example.com:6379/", "https://example.com:4000/health"):
            self.rejected(400, "The document URL must use port 443.", guard.check_url, url)
        self.rejected(400, "The document URL is not a valid URL.", guard.check_url, "https://example.com:99999/")
        self.rejected(400, "The document URL is not a valid URL.", guard.check_url, "https://[::1/a.pdf")

    def test_local_names_and_single_label_hosts_are_refused(self):
        for url in ("https://localhost/a.pdf", "https://LOCALHOST/", "https://localhost./", "https://api.localhost/",
                    "https://postgres/", "https://litellm/", "https://metadata/", "https://db.internal/",
                    "https://metadata.google.internal/computeMetadata/v1/", "https://printer.local/", "https:///a.pdf"):
            self.rejected(400, "The document URL host is not allowed.", guard.check_url, url)

    def test_private_loopback_link_local_and_metadata_addresses_are_refused(self):
        for host in ("127.0.0.1", "127.8.9.10", "10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.1.1",
                     "169.254.169.254", "169.254.170.2", "100.64.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1",
                     "255.255.255.255", "192.0.2.1", "[::1]", "[::]", "[fe80::1]", "[fc00::1]", "[fd00:ec2::254]",
                     "[ff02::1]", "[::ffff:127.0.0.1]", "[::ffff:169.254.169.254]", "[::ffff:10.0.0.1]",
                     "[2001:db8::1]"):
            self.rejected(400, "The document URL host is not allowed.", guard.check_url, f"https://{host}/a.pdf")

    def test_is_public_address_is_what_the_resolver_check_uses(self):
        for address in ("8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"):
            self.assertTrue(guard.is_public_address(address), address)
        for address in ("127.0.0.1", "10.1.2.3", "172.20.0.2", "192.168.0.10", "169.254.169.254", "100.100.100.200",
                        "::1", "fe80::1%eth0", "fd00:ec2::254", "::ffff:192.168.0.1", "ff02::1", "224.0.0.251",
                        "0.0.0.0", "", "example.com", "not-an-address"):
            self.assertFalse(guard.is_public_address(address), address)


class DataUriTests(unittest.TestCase):
    def test_the_document_leaves_as_a_data_uri_of_its_real_type(self):
        self.assertEqual(guard.data_uri(PNG, "image/png"), uri(PNG, "image/png"))
        match = guard.DATA_URI.fullmatch(guard.data_uri(PDF, "application/pdf"))
        self.assertEqual((match.group("mime"), base64.b64decode(match.group("data"))), ("application/pdf", PDF))


if __name__ == "__main__":
    unittest.main()
