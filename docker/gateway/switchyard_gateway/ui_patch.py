"""Add the gateway's one script to the pages of LiteLLM's Admin UI, at image build.

The model list of the Chat page shows no provider or model logo: that list of
the LiteLLM 1.113 UI has no logo code (the Models pages have). The script
`ui/chat-model-logos.js` draws the logos the UI already ships. It must be on
every page, because the UI moves from page to page without loading a new one.

    python ui_patch.py <script> <UI directory>...

The Dockerfile runs this once, on the UI inside the LiteLLM package and on the
copy LiteLLM serves when it does not run as root (/var/lib/litellm/ui). It
fails the build when a directory has no Chat page to patch, so a LiteLLM
upgrade that moves the UI cannot drop the script silently.
"""

from __future__ import annotations

from pathlib import Path
import sys

SCRIPT_PATH = "assets/afxm/chat-model-logos.js"
TAG = f'<script src="/ui/{SCRIPT_PATH}" defer></script>'
_BODY_END = "</body>"


def patch_page(html: str) -> str:
    """The page with the script tag before `</body>`. A patched page comes back unchanged."""
    if TAG in html:
        return html
    head, end, tail = html.rpartition(_BODY_END)
    if not end:
        raise ValueError("the page has no </body>")
    return f"{head}{TAG}{end}{tail}"


def patch_ui(script: Path, directory: Path) -> int:
    """Copy the script into the UI directory and patch its pages; returns how many carry the tag."""
    pages = [page for page in sorted(directory.rglob("*.html")) if _BODY_END in page.read_text(encoding="utf-8")]
    if directory / "chat" / "index.html" not in pages:
        raise FileNotFoundError(f"{directory} has no chat/index.html to patch")
    target = directory / SCRIPT_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(script.read_bytes())
    for page in pages:
        page.write_text(patch_page(page.read_text(encoding="utf-8")), encoding="utf-8")
    return len(pages)


if __name__ == "__main__":
    for ui in sys.argv[2:]:
        print(f"ui_patch: {patch_ui(Path(sys.argv[1]), Path(ui))} pages of {ui} carry {SCRIPT_PATH}")
