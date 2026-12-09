"""Rules for `POST /v1/ocr`: what a request may hold, and who may send it.

The OCR endpoint takes a document, not a chat. LiteLLM forwards whatever the
caller sends, fetches any URL it is given, and lets every key without a model
list call every model. This module is the gateway's own contract on top:

- OCR answers only when `OCR_ENABLED` is true (the default);
- the model is the OCR group, and the key or its team lists that group by name;
- the body holds only the documented parameters, with the documented types;
- the document is a PDF, PNG, JPEG, TIFF or WebP, checked by its first bytes
  and not by what the caller says it is, within `OCR_MAX_FILE_MB`;
- a PDF, or the `pages` list, stays within `OCR_MAX_PAGES`;
- a document URL is `https` on port 443, with no credentials in it, and its
  host resolves only to public addresses.

Everything here takes plain values and has no third-party imports, so the
host-side unit tests load it without LiteLLM. `ocr.py` applies it to requests.
"""

from __future__ import annotations

import base64
import binascii
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
import ipaddress
import re
from urllib.parse import urlsplit

OCR_GROUP = "afxm-ocr"
ENABLED = "OCR_ENABLED"
MAX_FILE_MB = "OCR_MAX_FILE_MB"
MAX_PAGES = "OCR_MAX_PAGES"
DEFAULT_MAX_FILE_MB = 15
DEFAULT_MAX_PAGES = 100
# The load balancer's WAF refuses a request body above 20 MB, so a multipart
# upload fits just under it (MAX_OCR_FILE_MB in lib/config.ts is the same 19).
# A base64 data URI is a third larger than its document: about 14 MB fits.
CEILING_FILE_MB = 19
CEILING_PAGES = 1000
MAX_IMAGE_LIMIT = 1000
# Bounds on two request numbers, so that an absurd value is refused here and not by the provider.
MAX_PAGE_NUMBER = 10**6
MAX_IMAGE_MIN_SIZE = 10**5

PARAMETERS = frozenset({"model", "document", "pages", "include_image_base64", "image_limit", "image_min_size"})
DOCUMENT_FIELDS = {"document_url": "document_url", "image_url": "image_url"}
MIME_TYPES = ("application/pdf", "image/png", "image/jpeg", "image/tiff", "image/webp")
IMAGE_TYPES = frozenset(MIME_TYPES) - {"application/pdf"}
MIME_ALIASES = {"image/jpg": "image/jpeg", "image/tif": "image/tiff", "application/x-pdf": "application/pdf"}
DATA_URI = re.compile(r"data:(?P<mime>[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+)?(?:;[A-Za-z0-9=.+-]+)*;base64,(?P<data>.*)", re.DOTALL)
PDF_PAGE = re.compile(rb"/Type\s*/Page(?![a-zA-Z])")
ADMIN_ROLE = "proxy_admin"


class Rejected(Exception):
    """A request the gateway refuses, with the HTTP status to answer."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass(frozen=True)
class Settings:
    enabled: bool
    max_bytes: int
    max_pages: int


@dataclass(frozen=True)
class Document:
    """A checked document: either its bytes, or an https URL still to fetch."""

    field: str
    url: str | None = None
    content: bytes | None = None
    mime_type: str | None = None


def _bounded(environ: Mapping[str, str], name: str, default: int, ceiling: int) -> int:
    raw = (environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ValueError(f"{name}={raw!r} must be a whole number between 1 and {ceiling}") from None
    if not 1 <= value <= ceiling:
        raise ValueError(f"{name}={raw!r} must be between 1 and {ceiling}")
    return value


def settings(environ: Mapping[str, str]) -> Settings:
    """Read the OCR switches; a bad value raises ValueError, which stops the container at start."""
    raw = (environ.get(ENABLED) or "").strip().lower() or "true"
    if raw not in ("true", "false"):
        raise ValueError(f"{ENABLED}={raw!r} must be true or false")
    megabytes = _bounded(environ, MAX_FILE_MB, DEFAULT_MAX_FILE_MB, CEILING_FILE_MB)
    return Settings(
        enabled=raw == "true",
        max_bytes=megabytes * 1024 * 1024,
        max_pages=_bounded(environ, MAX_PAGES, DEFAULT_MAX_PAGES, CEILING_PAGES),
    )


def may_use_ocr(key_models: Iterable[str] | None, team_models: Iterable[str] | None, role: str | None) -> bool:
    """True when the key or its team lists the OCR group by name, or the caller is a proxy admin.

    A key with an empty model list may call every chat model. That default does
    not open OCR: the group has to be named, so OCR spend always belongs to a
    key or team that asked for it.
    """
    if role == ADMIN_ROLE:
        return True
    return OCR_GROUP in set(key_models or ()) or OCR_GROUP in set(team_models or ())


def sniff(content: bytes) -> str | None:
    """The MIME type the first bytes show, or None for anything OCR does not take."""
    if content.startswith(b"%PDF-"):
        return "application/pdf"
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if content.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if content.startswith((b"II*\x00", b"MM\x00*")):
        return "image/tiff"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp"
    return None


def pdf_pages(content: bytes) -> int:
    """Page objects in a PDF. Compressed object streams hide theirs, so this is a lower bound."""
    return len(PDF_PAGE.findall(content))


def is_public_address(address: str) -> bool:
    """False for private, loopback, link-local, metadata, multicast and reserved addresses."""
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return ip.is_global and not ip.is_multicast


def check_url(url: str) -> str:
    """The host of an acceptable document URL; raises Rejected for any other URL."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        raise Rejected(400, "The document URL is not a valid URL.") from None
    if parts.scheme != "https":
        raise Rejected(400, "The document URL must use https, or be a base64 data URI.")
    if parts.username is not None or parts.password is not None:
        raise Rejected(400, "The document URL must not carry credentials.")
    if port not in (None, 443):
        raise Rejected(400, "The document URL must use port 443.")
    host = (parts.hostname or "").rstrip(".").lower()
    if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise Rejected(400, "The document URL host is not allowed.")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        if "." not in host:
            raise Rejected(400, "The document URL host is not allowed.") from None
        return host
    if not is_public_address(host):
        raise Rejected(400, "The document URL host is not allowed.")
    return host


def check_content(content: bytes, declared: str | None, field: str, limits: Settings) -> str:
    """The document's real MIME type; raises Rejected when it is too large or not an allowed type."""
    if not content:
        raise Rejected(400, "The document is empty.")
    if len(content) > limits.max_bytes:
        raise Rejected(413, f"The document is larger than {limits.max_bytes // (1024 * 1024)} MB.")
    actual = sniff(content)
    if actual is None:
        raise Rejected(415, "The document must be a PDF, PNG, JPEG, TIFF or WebP file.")
    claimed = MIME_ALIASES.get((declared or "").lower(), (declared or "").lower())
    if claimed and claimed != "application/octet-stream" and claimed != actual:
        raise Rejected(415, f"The document is {actual}, not the {claimed} the request states.")
    if field == "image_url" and actual not in IMAGE_TYPES:
        raise Rejected(415, "An image_url document must be a PNG, JPEG, TIFF or WebP image.")
    return actual


def _document(body: Mapping[str, object], limits: Settings) -> Document:
    document = body.get("document")
    if not isinstance(document, Mapping):
        raise Rejected(400, "document must be an object with a type and a document_url or image_url.")
    kind = document.get("type")
    if kind == "file":
        return _upload(document, limits)
    # A JSON list or object is not hashable: check the type before the lookup.
    if not isinstance(kind, str) or kind not in DOCUMENT_FIELDS:
        raise Rejected(400, "document.type must be document_url or image_url.")
    field = DOCUMENT_FIELDS[kind]
    unknown = sorted(set(document) - {"type", field, "mime_type", "document_name"})
    if unknown:
        raise Rejected(400, f"Unknown document field: {', '.join(map(str, unknown))}.")
    value = document.get(field)
    if not isinstance(value, str) or not value:
        raise Rejected(400, f"document.{field} must be an https URL or a base64 data URI.")
    declared = document.get("mime_type")
    if declared is not None and not isinstance(declared, str):
        raise Rejected(400, "document.mime_type must be a string.")
    if not value.startswith("data:"):
        check_url(value)
        return Document(field=field, url=value, mime_type=declared)
    match = DATA_URI.fullmatch(value)
    if not match:
        raise Rejected(400, f"document.{field} is not a base64 data URI.")
    encoded = match.group("data")
    # Four base64 characters hold three bytes: refuse before decoding.
    if len(encoded) > limits.max_bytes * 4 // 3 + 4:
        raise Rejected(413, f"The document is larger than {limits.max_bytes // (1024 * 1024)} MB.")
    try:
        content = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise Rejected(400, f"document.{field} is not valid base64.") from None
    actual = check_content(content, declared or match.group("mime"), field, limits)
    return Document(field=field, content=content, mime_type=actual)


def _upload(document: Mapping[str, object], limits: Settings) -> Document:
    """The document of a multipart upload.

    LiteLLM (1.113) hands an uploaded file to the hook as
    `{"type": "file", "file": <in-memory file>, "mime_type": ...}`. A JSON body
    can only put text there (a path or a name), which is refused.
    """
    value = document.get("file")
    read = getattr(value, "getvalue", None)
    if isinstance(value, (str, bytes, bytearray)) or not callable(read):
        raise Rejected(400, "Send a file as multipart/form-data with a `file` field, or as a base64 data URI.")
    unknown = sorted(set(document) - {"type", "file", "mime_type"})
    if unknown:
        raise Rejected(400, f"Unknown document field: {', '.join(map(str, unknown))}.")
    declared = document.get("mime_type")
    if declared is not None and not isinstance(declared, str):
        raise Rejected(400, "document.mime_type must be a string.")
    raw = read()
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        raise Rejected(400, "Send a file as multipart/form-data with a `file` field, or as a base64 data URI.")
    content = bytes(raw)
    actual = check_content(content, declared, "file", limits)
    # The request leaves as a data URI: an image as image_url, anything else as document_url.
    return Document(field="image_url" if actual in IMAGE_TYPES else "document_url", content=content, mime_type=actual)


def _whole(value: object, name: str, upper: int) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= upper:
        raise Rejected(400, f"{name} must be a whole number between 0 and {upper}.")


def check_request(body: Mapping[str, object], fields: Iterable[str], limits: Settings) -> Document:
    """Check one OCR request body; `fields` are the names the caller sent. Returns its document."""
    unknown = sorted(set(fields) - PARAMETERS)
    if unknown:
        raise Rejected(400, f"Unknown OCR parameter: {', '.join(unknown)}. Allowed: {', '.join(sorted(PARAMETERS))}.")
    if body.get("model") != OCR_GROUP:
        raise Rejected(400, f"The OCR endpoint serves the model {OCR_GROUP} only.")
    pages = body.get("pages")
    if pages is not None:
        if not isinstance(pages, list) or not pages:
            raise Rejected(400, "pages must be a list of page numbers, counted from 0.")
        if len(pages) > limits.max_pages:
            raise Rejected(413, f"pages lists more than {limits.max_pages} pages.")
        for page in pages:
            _whole(page, "Each page number", MAX_PAGE_NUMBER)
        if len(set(pages)) != len(pages):
            raise Rejected(400, "pages lists a page twice.")
    flag = body.get("include_image_base64")
    if flag is not None and not isinstance(flag, bool):
        raise Rejected(400, "include_image_base64 must be true or false.")
    if body.get("image_limit") is not None:
        _whole(body["image_limit"], "image_limit", MAX_IMAGE_LIMIT)
    if body.get("image_min_size") is not None:
        _whole(body["image_min_size"], "image_min_size", MAX_IMAGE_MIN_SIZE)
    return _document(body, limits)


def check_pages(content: bytes, mime_type: str, requested: object, limits: Settings) -> int:
    """Pages this request will have read, for the page limit and the log line."""
    if isinstance(requested, list):
        return len(requested)
    count = pdf_pages(content) if mime_type == "application/pdf" else 1
    if count > limits.max_pages:
        raise Rejected(413, f"The document has more than {limits.max_pages} pages; send a `pages` list.")
    return max(count, 1)


def data_uri(content: bytes, mime_type: str) -> str:
    return f"data:{mime_type};base64,{base64.b64encode(content).decode('ascii')}"
