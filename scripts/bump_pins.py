#!/usr/bin/env python3
"""Refresh the pins that no package manager owns: images, Python pins, CI tools.

    scripts/bump_pins.py images [--write] [--litellm v1.113.1]
    scripts/bump_pins.py python [--write]
    scripts/bump_pins.py ci [--write]

`images` finds every `<image>:<tag>@sha256:<digest>` reference in the files
listed in IMAGE_FILES. A tag of the form X.Y.Z[-suffix] moves to the newest
release with the same suffix; every other tag keeps its name. Either way the
digest becomes the one the registry serves now. The LiteLLM base image is the
exception: it only moves with `--litellm <tag>`, which also moves the version
assert in the Dockerfile. Without it, a newer patch release is reported.

`python` moves each `name==version` line in the `.in` files, and the maturin
pin in the Dockerfile, to the newest release on PyPI that satisfies CAPS. Run
`uv pip compile` afterwards (scripts/bump-deps.sh does).

`ci` moves each `uses: owner/repo@<commit> # vX.Y.Z` line in the workflows to
the newest release and its commit, and the gitleaks version with its checksum.
It also reports the newest Switchyard release next to the pinned commit; that
pin is never moved here.

Without --write every command only reports. Standard library only; anonymous,
read-only requests to the registries, PyPI, and GitHub (GH_TOKEN or
GITHUB_TOKEN is sent to api.github.com when set, to raise the rate limit).
"""

from __future__ import annotations

import argparse
from collections.abc import Sequence
import functools
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
IMAGE_FILES = ["docker/gateway/Dockerfile", "compose.yaml", ".github/workflows/ci.yml", "scripts/sanity-check.sh",
               "scripts/render-brand.sh"]
REQUIREMENT_FILES = ["docker/gateway/requirements-uv.in", "docker/gateway/requirements-cve-patches.in"]
DOCKERFILE = "docker/gateway/Dockerfile"
LITELLM_IMAGE = "ghcr.io/berriai/litellm"
# Images that stay on their major version: the local copy of a managed service follows the engine
# version the stack deploys (lib/cache.ts: Valkey 8).
MAJOR_HOLD = frozenset({"docker.io/valkey/valkey"})
# Upper bounds the pinned LiteLLM release puts on its dependencies (major version, exclusive).
CAPS = {"mcp": 3, "pypdf": 7}
IMAGE_REFERENCE = re.compile(r"(?P<image>[a-z0-9][a-z0-9._/-]*[a-z0-9]):(?P<tag>[A-Za-z0-9._-]+)@(?P<digest>sha256:[0-9a-f]{64})")
PIN = re.compile(r"^(?P<name>[A-Za-z0-9][A-Za-z0-9._-]*)==(?P<version>[0-9][0-9A-Za-z.]*)\s*$")
FINAL_RELEASE = re.compile(r"\d+(\.\d+)*")
RELEASE_TAG = re.compile(r"(?P<version>\d+\.\d+\.\d+)(?P<suffix>-[a-z0-9.-]+)?")
WORKFLOWS = ".github/workflows"
ACTION = re.compile(r"uses: (?P<repo>[\w.-]+/[\w.-]+)@(?P<commit>[0-9a-f]{40}) # (?P<tag>v[0-9][\w.]*)")
GITLEAKS = re.compile(r"GITLEAKS_VERSION: (?P<version>[0-9.]+)\n(?P<indent>\s+)GITLEAKS_SHA256: (?P<sha>[0-9a-f]{64})")
SWITCHYARD_REPOSITORY = "NVIDIA-NeMo/Switchyard"
MANIFEST_TYPES = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])


def _open(url: str, headers: dict[str, str], method: str = "GET"):
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers, method=method), timeout=30)


def registry_location(image: str) -> tuple[str, str]:
    """`rust` -> (registry-1.docker.io, library/rust); `ghcr.io/a/b` -> (ghcr.io, a/b)."""
    first, _, rest = image.partition("/")
    if rest and ("." in first or ":" in first or first == "localhost"):
        return ("registry-1.docker.io" if first == "docker.io" else first), rest
    return "registry-1.docker.io", image if "/" in image else f"library/{image}"


def registry_request(image: str, path: str, method: str = "GET"):
    """An anonymous request to the image's registry, fetching a pull token when it asks for one."""
    registry, repository = registry_location(image)
    url = path if path.startswith("https://") else f"https://{registry}/v2/{repository}/{path}"
    headers = {"Accept": MANIFEST_TYPES}
    try:
        return _open(url, headers, method)
    except urllib.error.HTTPError as error:
        challenge = error.headers.get("WWW-Authenticate", "")
        if error.code != 401 or not challenge.lower().startswith("bearer"):
            raise
        fields = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        query = "&".join(f"{key}={fields[key]}" for key in ("service", "scope") if key in fields)
        with _open(f"{fields['realm']}?{query}", {}) as token_response:
            body = json.load(token_response)
        headers["Authorization"] = f"Bearer {body.get('token') or body.get('access_token')}"
        return _open(url, headers, method)


def tag_digest(image: str, tag: str) -> str:
    """The digest a registry serves for image:tag (the index digest for a multi-platform image)."""
    with registry_request(image, f"manifests/{tag}", "HEAD") as response:
        digest = response.headers.get("Docker-Content-Digest", "")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise RuntimeError(f"{image}:{tag}: the registry returned no digest")
    return digest


@functools.cache
def image_tags(image: str) -> tuple[str, ...]:
    """Every tag of the image, following the registry's pagination. One lookup per image and run."""
    registry, _ = registry_location(image)
    tags: list[str] = []
    path = "tags/list?n=1000"
    for _ in range(200):
        with registry_request(image, path) as response:
            tags.extend(json.load(response).get("tags") or [])
            link = re.search(r'<([^>]+)>;\s*rel="next"', response.headers.get("Link", ""))
        if not link:
            break
        path = link.group(1) if link.group(1).startswith("https://") else f"https://{registry}{link.group(1)}"
    return tuple(tags)


def newest_tag(tag: str, tags: Sequence[str], same_minor: bool = False, same_major: bool = False) -> str:
    """Newest X.Y.Z tag with the same prefix and suffix as `tag`; `tag` itself when it has another form."""
    prefix = "v" if tag.startswith("v") else ""
    current = RELEASE_TAG.fullmatch(tag.removeprefix("v"))
    if not current:
        return tag
    best, best_version = tag, version_key(current.group("version"))
    for candidate in tags:
        match = RELEASE_TAG.fullmatch(candidate.removeprefix(prefix)) if candidate.startswith(prefix) else None
        if not match or match.group("suffix") != current.group("suffix"):
            continue
        version = version_key(match.group("version"))
        if same_minor and version[:2] != version_key(current.group("version"))[:2]:
            continue
        if same_major and version[0] != version_key(current.group("version"))[0]:
            continue
        if version > best_version:
            best, best_version = candidate, version
    return best


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def is_older(current: str, latest: str) -> bool:
    """True when the pin `current` is behind the final release `latest`.

    A pre-release pin (1.2.0rc1) is behind the final release of its own version.
    """
    if FINAL_RELEASE.fullmatch(current):
        return version_key(current) < version_key(latest)
    numbers = FINAL_RELEASE.match(current)
    return numbers is None or version_key(numbers.group(0).rstrip(".")) <= version_key(latest)


def newest_release(releases: Sequence[str], cap: int | None) -> str | None:
    """Newest final release (no pre, dev, or post suffix) below the major-version cap."""
    final = [v for v in releases if FINAL_RELEASE.fullmatch(v) and (cap is None or version_key(v)[0] < cap)]
    return max(final, key=version_key) if final else None


def pypi_releases(name: str) -> list[str]:
    with _open(f"https://pypi.org/pypi/{name}/json", {"Accept": "application/json"}) as response:
        data = json.load(response)
    return [version for version, files in data["releases"].items() if files and not all(f.get("yanked") for f in files)]


def bump_images(write: bool, litellm_tag: str | None) -> int:
    changes = 0
    for name in IMAGE_FILES:
        path = ROOT / name
        text = path.read_text(encoding="utf-8")
        updated = text
        for match in {m.group(0): m for m in IMAGE_REFERENCE.finditer(text)}.values():
            image, tag, digest = match.group("image"), match.group("tag"), match.group("digest")
            try:
                if image == LITELLM_IMAGE:
                    new_tag = litellm_tag or tag
                    newer = newest_tag(tag, image_tags(image), same_minor=True)
                    if newer not in (tag, new_tag):
                        print(f"  {name}: {image}: {newer} is out (move with --litellm {newer})")
                else:
                    new_tag = newest_tag(tag, image_tags(image), same_major=image in MAJOR_HOLD)
                new_digest = tag_digest(image, new_tag)
            except (urllib.error.URLError, RuntimeError) as error:
                print(f"  {name}: {image}:{tag}: lookup failed ({error})")
                changes += 1  # Counted as a change: the pin could not be checked, so the run is not clean.
                continue
            if (new_tag, new_digest) == (tag, digest):
                print(f"  {name}: {image}:{tag} is current")
                continue
            print(f"  {name}: {image}:{tag} -> {new_tag}@{new_digest[:19]}...")
            updated = updated.replace(match.group(0), f"{image}:{new_tag}@{new_digest}")
            if image == LITELLM_IMAGE and new_tag != tag:
                updated = updated.replace(tag.lstrip("v"), new_tag.lstrip("v"))
            changes += 1
        if write and updated != text:
            path.write_text(updated, encoding="utf-8")
    if litellm_tag:
        print("  LiteLLM moved: review requirements-cve-patches.in (drop pins the new base already ships),\n"
              "  the apk version floors, and the wrapper in switchyard_gateway/ (see CONTRIBUTING.md).")
    return changes


def bump_python(write: bool) -> int:
    changes = 0
    for name in REQUIREMENT_FILES:
        path = ROOT / name
        lines = path.read_text(encoding="utf-8").split("\n")
        for index, line in enumerate(lines):
            pin = PIN.match(line)
            if not pin:
                continue
            package, current = pin.group("name"), pin.group("version")
            try:
                latest = newest_release(pypi_releases(package), CAPS.get(package.lower()))
            except (urllib.error.URLError, KeyError, ValueError) as error:
                print(f"  {name}: {package}=={current}: lookup failed ({error})")
                changes += 1  # Counted as a change: the pin could not be checked, so the run is not clean.
                continue
            if latest is None or not is_older(current, latest):
                print(f"  {name}: {package}=={current} is current")
                continue
            print(f"  {name}: {package} {current} -> {latest}")
            lines[index] = f"{package}=={latest}"
            changes += 1
        if write:
            path.write_text("\n".join(lines), encoding="utf-8")
    dockerfile = ROOT / DOCKERFILE
    text = dockerfile.read_text(encoding="utf-8")
    maturin = re.search(r"maturin==([0-9.]+)", text)
    if maturin:
        try:
            latest = newest_release(pypi_releases("maturin"), None)
        except (urllib.error.URLError, KeyError, ValueError) as error:
            print(f"  {DOCKERFILE}: maturin=={maturin.group(1)}: lookup failed ({error})")
            return changes + 1
        if latest and latest != maturin.group(1):
            print(f"  {DOCKERFILE}: maturin {maturin.group(1)} -> {latest}")
            changes += 1
            if write:
                dockerfile.write_text(text.replace(maturin.group(0), f"maturin=={latest}"), encoding="utf-8")
        else:
            print(f"  {DOCKERFILE}: maturin=={maturin.group(1)} is current")
    return changes


def github(path: str):
    headers = {"Accept": "application/vnd.github+json"}
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    with _open(f"https://api.github.com/{path}", headers) as response:
        return json.load(response)


def latest_release(repository: str) -> str:
    return github(f"repos/{repository}/releases/latest")["tag_name"]


def tag_commit(repository: str, tag: str) -> str:
    """The commit a tag points at, through an annotated tag when there is one."""
    target = github(f"repos/{repository}/git/ref/tags/{tag}")["object"]
    while target["type"] == "tag":
        target = github(f"repos/{repository}/git/tags/{target['sha']}")["object"]
    return target["sha"]


def bump_ci(write: bool) -> int:
    changes = 0
    for path in sorted((ROOT / WORKFLOWS).glob("*.y*ml")):
        name = str(path.relative_to(ROOT))
        text = path.read_text(encoding="utf-8")
        updated = text
        for repository, commit, tag in sorted({m.group("repo", "commit", "tag") for m in ACTION.finditer(text)}):
            try:
                new_tag = latest_release(repository)
                new_commit = tag_commit(repository, new_tag)
            except (urllib.error.URLError, KeyError) as error:
                print(f"  {name}: {repository}: lookup failed ({error})")
                changes += 1
                continue
            if (new_tag, new_commit) == (tag, commit):
                print(f"  {name}: {repository} {tag} is current")
                continue
            print(f"  {name}: {repository} {tag} -> {new_tag}")
            updated = updated.replace(f"{repository}@{commit} # {tag}", f"{repository}@{new_commit} # {new_tag}")
            changes += 1
        pin = GITLEAKS.search(updated)
        if pin:
            try:
                version = latest_release("gitleaks/gitleaks").removeprefix("v")
                archive = f"gitleaks_{version}_linux_x64.tar.gz"
                url = f"https://github.com/gitleaks/gitleaks/releases/download/v{version}/gitleaks_{version}_checksums.txt"
                with _open(url, {}) as response:
                    lines = [line.split() for line in response.read().decode().splitlines()]
                # Each line is "<sha256>  <file name>".
                sums = {fields[1]: fields[0] for fields in lines if len(fields) == 2}
                checksum = sums[archive]
            except (urllib.error.URLError, KeyError) as error:
                print(f"  {name}: gitleaks: lookup failed ({error})")
                changes += 1
            else:
                if (version, checksum) == pin.group("version", "sha"):
                    print(f"  {name}: gitleaks {version} is current")
                else:
                    print(f"  {name}: gitleaks {pin.group('version')} -> {version}")
                    replacement = f"GITLEAKS_VERSION: {version}\n{pin.group('indent')}GITLEAKS_SHA256: {checksum}"
                    updated = updated.replace(pin.group(0), replacement)
                    changes += 1
        if write and updated != text:
            path.write_text(updated, encoding="utf-8")
    try:
        tags = [tag["name"] for tag in github(f"repos/{SWITCHYARD_REPOSITORY}/tags?per_page=100")]
        print(f"  Switchyard: newest tag is {newest_tag('v0.0.0', tags)}; the pinned commit is in "
              f"{DOCKERFILE} and moves by hand (see CONTRIBUTING.md)")
    except (urllib.error.URLError, KeyError) as error:
        print(f"  Switchyard: tag lookup failed ({error}); check the pin in {DOCKERFILE} by hand")
    return changes


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("target", choices=["images", "python", "ci"])
    parser.add_argument("--write", action="store_true", help="edit the files; the default is to report only")
    parser.add_argument("--litellm", metavar="TAG", help="move the LiteLLM base image to this tag (images only)")
    args = parser.parse_args(argv)
    if args.litellm and not re.fullmatch(r"v\d+\.\d+\.\d+", args.litellm):
        parser.error("--litellm takes a release tag such as v1.113.1")
    if args.target == "images":
        changes = bump_images(args.write, args.litellm)
    elif args.target == "python":
        changes = bump_python(args.write)
    else:
        changes = bump_ci(args.write)
    print(f"  {changes} pin(s) {'updated' if args.write else 'to update'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
