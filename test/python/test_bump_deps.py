"""The "By hand" report of scripts/bump-deps.sh, run on its own against a temporary Dockerfile."""
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "bump-deps.sh"
CRATE = "RUN cargo update --package time --precise 0.3.47\n"
FLOOR = "RUN apk add --no-cache --upgrade 'nodejs>=26.13.1-r0' 'openssl>=4.0.4-r0'\n"


def by_hand(dockerfile: str) -> subprocess.CompletedProcess:
    """Run the lines of the "By hand" section under the script's own shell options."""
    text = SCRIPT.read_text()
    section = text[text.index("section 'By hand'"):text.index('if "$check"; then\n  exit 0')]
    with tempfile.TemporaryDirectory() as directory:
        target = Path(directory) / "docker" / "gateway"
        target.mkdir(parents=True)
        (target / "Dockerfile").write_text(dockerfile)
        script = "set -euo pipefail\nsection() { printf '== %s\\n' \"$1\"; }\n" + section
        return subprocess.run(["bash", "-c", script], cwd=directory, capture_output=True, text=True, check=False)


class ByHandReport(unittest.TestCase):
    def test_the_script_runs_with_errexit_and_pipefail(self):
        self.assertIn("\nset -euo pipefail\n", SCRIPT.read_text())

    def test_a_dockerfile_without_apk_floors_is_not_an_error(self):
        # The LiteLLM 1.113.0 image has no `apk add --upgrade` line. A plain grep with no match
        # ended the script here, before the changed files and the sanity check.
        result = by_hand("FROM scratch\n" + CRATE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("  apk floors: none\n", result.stdout)
        self.assertIn("  crate pin: time 0.3.47\n", result.stdout)

    def test_the_floors_are_listed_when_the_dockerfile_has_some(self):
        result = by_hand("FROM scratch\n" + FLOOR + CRATE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("  apk floors: 'nodejs>=26.13.1-r0' 'openssl>=4.0.4-r0'", result.stdout)

    def test_the_checked_in_dockerfile_reports_without_failing(self):
        result = by_hand((ROOT / "docker" / "gateway" / "Dockerfile").read_text())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("crate pin: ", result.stdout)


if __name__ == "__main__":
    unittest.main()
