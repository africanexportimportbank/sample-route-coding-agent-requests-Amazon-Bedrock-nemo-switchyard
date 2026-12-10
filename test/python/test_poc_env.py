"""envs/poc.sh takes the account and network identifiers from an untracked file and checks them."""

from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = (ROOT / "envs" / "poc.private.example").read_text()
REAL = (
    EXAMPLE.replace("123456789012", "210987654321")
    .replace("0123456789abcdef", "0fedcba987654321")
    .replace("Z0123456789EXAMPLE", "Z0987654321ABCDEFGH")
    .replace("203.0.113.0/24", "198.51.100.0/24")
)


def source(private: str | None, own_egress: bool = False) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as directory:
        envs = Path(directory) / "envs"
        envs.mkdir()
        shutil.copy(ROOT / "envs" / "poc.sh", envs / "poc.sh")
        if private is not None:
            (envs / "poc.private").write_text(private)
        script = 'source envs/poc.sh && printf "%s\\n" "$ENV_AWS_ACCOUNT" "${CDK_CONTEXT[@]}"'
        return subprocess.run(
            ["bash", "-c", script],
            cwd=directory,
            env={"PATH": "/usr/bin:/bin", "OWN_EGRESS": "1" if own_egress else "0"},
            capture_output=True,
            text=True,
            check=False,
        )


class PocEnvironmentTests(unittest.TestCase):
    def test_the_committed_files_hold_no_identifier_of_the_account(self) -> None:
        # The placeholder account of the example is named in the file, to refuse it.
        tracked = (ROOT / "envs" / "poc.sh").read_text().replace("123456789012", "")
        self.assertNotRegex(tracked, r"\b(vpc|subnet|igw)-[0-9a-f]{8,17}\b")
        self.assertNotRegex(tracked, r"hostedZoneId=Z[A-Z0-9]")
        self.assertNotRegex(tracked, r"\b\d{12}\b")
        self.assertNotRegex(tracked, r"\b\d{1,3}(\.\d{1,3}){3}/\d{1,2}\b")
        self.assertIn("envs/*.private", (ROOT / ".gitignore").read_text())

    def test_without_the_private_file_it_stops_and_says_what_to_do(self) -> None:
        result = source(None)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("poc.private.example", result.stderr)

    def test_the_placeholders_of_the_example_are_refused(self) -> None:
        result = source(EXAMPLE)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("placeholder", result.stderr)

    def test_a_malformed_or_missing_value_is_refused_by_name(self) -> None:
        for name, bad in (("POC_VPC_ID", "vpc-xyz"), ("POC_ALLOWED_CIDR", "10.0.0.0"), ("POC_AWS_ACCOUNT", "")):
            lines = [f"{name}={bad}" if line.startswith(name + "=") else line for line in REAL.splitlines()]
            result = source("\n".join(lines) + "\n")
            self.assertNotEqual(result.returncode, 0, name)
            self.assertIn(name, result.stderr)

    def test_filled_in_values_reach_the_context(self) -> None:
        result = source(REAL)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "210987654321")
        self.assertIn("vpcId=vpc-0fedcba9876543210", result.stdout)
        self.assertIn("allowedCidr=10.0.0.0/16,198.51.100.0/24", result.stdout)
        self.assertNotIn("internetGatewayId", result.stdout)

    def test_own_egress_adds_its_three_values(self) -> None:
        result = source(REAL, own_egress=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("internetGatewayId=igw-0fedcba9876543210", result.stdout)
        self.assertIn("egressSubnetCidrs=10.0.192.0/24,10.0.193.0/24", result.stdout)


if __name__ == "__main__":
    unittest.main()
