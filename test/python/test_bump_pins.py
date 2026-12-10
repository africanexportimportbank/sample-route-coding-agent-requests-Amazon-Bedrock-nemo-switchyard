"""The pure rules of scripts/bump_pins.py: which tag and which release are the newest. No network."""
import importlib.util
from pathlib import Path
import unittest
from unittest import mock
import urllib.error

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("bump_pins", ROOT / "scripts" / "bump_pins.py")
pins = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pins)


class Registry(unittest.TestCase):
    def test_an_image_name_gives_its_registry_and_repository(self):
        self.assertEqual(pins.registry_location("rust"), ("registry-1.docker.io", "library/rust"))
        self.assertEqual(pins.registry_location("aquasec/trivy"), ("registry-1.docker.io", "aquasec/trivy"))
        self.assertEqual(pins.registry_location("docker.io/library/postgres"), ("registry-1.docker.io", "library/postgres"))
        self.assertEqual(pins.registry_location("ghcr.io/berriai/litellm"), ("ghcr.io", "berriai/litellm"))


class Tags(unittest.TestCase):
    def test_the_newest_tag_keeps_the_prefix_and_the_suffix(self):
        tags = ["v1.9.0", "v1.10.0", "v1.10.0-rc.1", "1.11.0", "latest", "v2.0.0-stable"]
        self.assertEqual(pins.newest_tag("v1.2.3", tags), "v1.10.0")
        self.assertEqual(pins.newest_tag("v1.2.3-stable", tags), "v2.0.0-stable")
        # A tag without the v prefix does not move to a v tag.
        self.assertEqual(pins.newest_tag("1.2.3", ("1.2.4", "v9.9.9")), "1.2.4")

    def test_an_older_or_differently_shaped_tag_changes_nothing(self):
        self.assertEqual(pins.newest_tag("v1.10.0", ["v1.9.9", "v1.2.0"]), "v1.10.0")
        self.assertEqual(pins.newest_tag("stable", ["v1.0.0", "edge"]), "stable")
        self.assertEqual(pins.newest_tag("3.13-slim", ["3.14-slim", "3.13.1-slim"]), "3.13-slim")

    def test_same_minor_stays_on_the_minor_version(self):
        tags = ["v1.113.1", "v1.113.4", "v1.114.0", "v2.0.0"]
        self.assertEqual(pins.newest_tag("v1.113.0", tags, same_minor=True), "v1.113.4")
        self.assertEqual(pins.newest_tag("v1.113.0", tags), "v2.0.0")

    def test_same_major_stays_on_the_major_version(self):
        tags = ["8.1.13-alpine", "8.2.0-alpine", "9.2.2-alpine", "8.3.0"]
        self.assertEqual(pins.newest_tag("8.1.13-alpine", tags, same_major=True), "8.2.0-alpine")
        self.assertEqual(pins.newest_tag("8.1.13-alpine", tags), "9.2.2-alpine")
        self.assertIn("docker.io/valkey/valkey", pins.MAJOR_HOLD)


class Releases(unittest.TestCase):
    def test_the_newest_final_release_below_the_cap(self):
        releases = ["1.9.0", "1.10.0", "2.0.0", "2.1.0rc1", "2.1.0.dev3", "1.10.0.post1"]
        self.assertEqual(pins.newest_release(releases, None), "2.0.0")
        self.assertEqual(pins.newest_release(releases, 2), "1.10.0")
        self.assertIsNone(pins.newest_release(["1.0rc1"], None))

    def test_a_pin_is_older_only_than_a_later_release(self):
        self.assertTrue(pins.is_older("1.9.0", "1.10.0"))
        self.assertFalse(pins.is_older("1.10.0", "1.10.0"))
        self.assertFalse(pins.is_older("2.0.0", "1.10.0"))

    def test_a_pre_release_pin_is_compared_and_not_an_error(self):
        # int("0rc1") used to stop the whole run with ValueError.
        self.assertTrue(pins.is_older("1.2.0rc1", "1.2.0"))
        self.assertTrue(pins.is_older("1.2.0rc1", "1.3.0"))
        self.assertFalse(pins.is_older("2.0.0rc1", "1.9.0"))

    def test_a_failed_pypi_lookup_is_reported_and_the_run_goes_on(self):
        failure = urllib.error.URLError("no route to host")
        with mock.patch.object(pins, "pypi_releases", side_effect=failure), \
                mock.patch("builtins.print") as printed:
            changes = pins.bump_python(write=False)
        self.assertGreater(changes, 0)
        self.assertTrue(all("lookup failed" in str(call.args[0]) for call in printed.call_args_list))


if __name__ == "__main__":
    unittest.main()
