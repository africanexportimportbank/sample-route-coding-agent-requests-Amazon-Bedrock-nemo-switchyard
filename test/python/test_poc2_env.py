"""envs/poc2.sh: the POC in a VPC of its own. Identifiers come from an untracked file; two values are the state of the move."""

from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
EXAMPLE = (ROOT / "envs" / "poc2.private.example").read_text()
REAL = (
    EXAMPLE.replace("123456789012", "210987654321")
    .replace("0123456789abcdef", "0fedcba987654321")
    .replace("Z0123456789EXAMPLE", "Z0987654321ABCDEFGH")
    .replace("203.0.113.0/24", "172.16.0.0/16,172.20.0.0/16")
    .replace("198.18.0.0/20", "10.200.0.0/20")
)


def with_values(**values: str) -> str:
    lines = REAL.splitlines()
    for name, value in values.items():
        lines = [f"{name}={value}" if line.startswith(name + "=") else line for line in lines]
    return "\n".join(lines) + "\n"


def source(private: str | None) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as directory:
        envs = Path(directory) / "envs"
        envs.mkdir()
        shutil.copy(ROOT / "envs" / "poc2.sh", envs / "poc2.sh")
        if private is not None:
            (envs / "poc2.private").write_text(private)
        script = 'source envs/poc2.sh && printf "%s\\n" "$ENV_AWS_ACCOUNT" "$ENV_SHARED_REGISTRY" "${CDK_CONTEXT[@]}"'
        return subprocess.run(
            ["bash", "-c", script],
            cwd=directory,
            env={"PATH": "/usr/bin:/bin"},
            capture_output=True,
            text=True,
            check=False,
        )


def make(*arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["make", *arguments], cwd=ROOT, capture_output=True, text=True, check=False)


class Poc2EnvironmentTests(unittest.TestCase):
    def test_the_committed_files_hold_no_identifier_of_the_account(self) -> None:
        # The placeholders of the example are named in the file, to refuse them.
        tracked = (ROOT / "envs" / "poc2.sh").read_text().replace("123456789012", "")
        self.assertNotRegex(tracked, r"\b(vpc|subnet|igw|tgw|snap)-[0-9a-f]{8,17}\b")
        self.assertNotRegex(tracked, r"hostedZoneId=Z[A-Z0-9]")
        self.assertNotRegex(tracked, r"\b\d{12}\b")
        self.assertNotRegex(tracked, r"\b\d{1,3}(\.\d{1,3}){3}/\d{1,2}\b")

    def test_without_the_private_file_it_stops_and_says_what_to_do(self) -> None:
        result = source(None)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("poc2.private.example", result.stderr)

    def test_the_placeholders_of_the_example_are_refused(self) -> None:
        result = source(EXAMPLE)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("placeholder", result.stderr)

    def test_a_malformed_or_missing_value_is_refused_by_name(self) -> None:
        for name, bad in (
            ("POC2_TRANSIT_GATEWAY_ID", "tgw-xyz"),
            ("POC2_VPC_CIDR", "10.0.0.0"),
            ("POC2_TGW_ROUTES", "yes"),
            ("POC2_TGW_ATTACH", ""),
            ("POC2_PUBLIC_DNS", ""),
            ("POC2_LENS_SNAPSHOT_ID", "vol-0fedcba9876543210"),
        ):
            result = source(with_values(**{name: bad}))
            self.assertNotEqual(result.returncode, 0, name)
            self.assertIn(name, result.stderr)

    def test_the_first_deployment_has_no_attachment_and_no_public_record(self) -> None:
        result = source(REAL)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:2], ["210987654321", "poc"])
        for value in (
            "envName=poc2",
            "vpcCidr=10.200.0.0/20",
            "allowedCidr=172.16.0.0/16,172.20.0.0/16",
            "adminCidr=172.16.0.0/16,172.20.0.0/16",
            "internal=true",
            "privateDns=true",
        ):
            self.assertIn(value, lines)
        for key in ("vpcId", "transitGatewayId", "transitGatewayCidrs", "transitGatewayRoutes", "hostedZone", "hostedZoneId", "dbSnapshotId", "lensDataSnapshotId", "allowPlainHttp"):
            self.assertFalse([line for line in lines if line.startswith(key + "=")], key)
        self.assertNotIn("lensStoreContent=true", lines)

    def test_the_attachment_comes_before_its_routes(self) -> None:
        result = source(with_values(POC2_TGW_ATTACH="true"))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertIn("transitGatewayId=tgw-0fedcba9876543210", lines)
        self.assertIn("transitGatewayCidrs=172.16.0.0/16,172.20.0.0/16", lines)
        self.assertIn("transitGatewayRoutes=false", lines)
        result = source(with_values(POC2_TGW_ROUTES="true"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("POC2_TGW_ATTACH must be true", result.stderr)

    def test_the_state_of_the_move_and_the_snapshots_reach_the_context(self) -> None:
        result = source(
            with_values(
                POC2_TGW_ATTACH="true",
                POC2_TGW_ROUTES="true",
                POC2_PUBLIC_DNS="true",
                POC2_DB_SNAPSHOT_ID="afxm-llm-gateway-poc-move",
                POC2_LENS_SNAPSHOT_ID="snap-0fedcba9876543210",
            )
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        for value in (
            "transitGatewayRoutes=true",
            "hostedZone=poc.afreximbank.net",
            "hostedZoneId=Z0987654321ABCDEFGH",
            "dbSnapshotId=afxm-llm-gateway-poc-move",
            "lensDataSnapshotId=snap-0fedcba9876543210",
        ):
            self.assertIn(value, lines)


@unittest.skipUnless(shutil.which("make"), "make is not installed")
class MakeGuardTests(unittest.TestCase):
    """The recipes, printed and not run (`make -n`): no AWS call."""

    def test_an_environment_that_shares_the_repositories_deploys_no_registry_stack(self) -> None:
        text = (ROOT / "Makefile").read_text()
        self.assertIn('[ -n "$${ENV_SHARED_REGISTRY:-}" ] || stacks="$(REGISTRY_STACK) $(STACK)"', text)
        self.assertIn("cdk deploy $(STACKS) ", text)
        self.assertIn("cdk diff $(STACKS) ", text)
        self.assertIn("ENV_SHARED_REGISTRY=poc\n", (ROOT / "envs" / "poc2.sh").read_text())

    def test_the_frozen_environment_is_refused_before_any_aws_call(self) -> None:
        if not (ROOT / "envs" / "poc.private").exists():
            self.skipTest("envs/poc.private is not on this machine")
        result = make("confirm", "ENV=poc", "CONFIRM=deploy")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Environment poc is frozen", result.stderr)

    def test_the_old_environment_keeps_its_service_and_log_group_names(self) -> None:
        poc = (ROOT / "envs" / "poc.sh").read_text()
        self.assertIn("ENV_SERVICE=afxm-llm-gateway-poc\n", poc)
        self.assertIn("ENV_LOG_GROUP=/afxm-llm-gateway/poc/litellm\n", poc)
        self.assertIn("ENV_FROZEN=", poc)
        text = (ROOT / "Makefile").read_text()
        self.assertIn("SERVICE = $${ENV_SERVICE:-llm-gateway}", text)
        self.assertIn("LOG_GROUP = $${ENV_LOG_GROUP:-/afxm-llm-gateway/$(ENV)/llm-gateway}", text)


if __name__ == "__main__":
    unittest.main()
