#!/usr/bin/env python3
"""Short local load test: the gateway image against the mock provider of plugin_e2e.py.

Sends rounds of concurrent requests (by default 50 chat requests to the routed
group and 5 OCR requests at once, four rounds after one warm-up round) and
prints the p50 and p95 latency per call type and the container's memory, as
JSON. The mock answers at once, so the latency is the gateway's own work.

No AWS or Google call is made. Usage:

    GATEWAY_IMAGE=afxm-llm-gateway:local python3 test/load_local.py [--chat 50] [--ocr 5] [--rounds 4]

It reads the same E2E_* variables as plugin_e2e.py (CONTRIBUTING.md).
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import statistics
import subprocess
import sys
import time
import unittest

import plugin_e2e as e2e

ARGUMENTS = argparse.Namespace(chat=50, ocr=5, rounds=4)


def percentile(values: list[float], percent: int) -> float:
    """The given percentile in milliseconds, by the inclusive method."""
    return round(statistics.quantiles(values, n=100, method="inclusive")[percent - 1] * 1000, 1)


def memory_mib(container: str) -> float:
    """Resident memory of the container in MiB, from its cgroup."""
    for path in ("/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"):
        # Container CLI argv list with no shell, for the container this test started.
        done = subprocess.run([e2e.CLI, "exec", container, "cat", path], capture_output=True, text=True, check=False)  # nosec B603
        if done.returncode == 0:
            return round(int(done.stdout.strip()) / 2**20, 1)
    raise RuntimeError("Could not read the container's memory use: " + done.stderr.strip())


class Load(e2e.ProxyTests):
    def timed(self, call) -> float:
        started = time.monotonic()
        with call() as response:
            response.read()
            self.assertEqual(response.status, 200)
        return time.monotonic() - started

    def load(self) -> None:
        url = self.start_proxy("stage")
        pdf = (e2e.OCR_FIXTURES / "sample.pdf").read_bytes()
        document = {"type": "document_url",
                    "document_url": "data:application/pdf;base64," + base64.b64encode(pdf).decode()}
        ocr_body = {"model": e2e.OCR_GROUP, "document": document}
        chat_times: list[float] = []
        ocr_times: list[float] = []
        idle = memory_mib(self.container)
        started = 0.0
        with ThreadPoolExecutor(max_workers=ARGUMENTS.chat + ARGUMENTS.ocr) as pool:
            for round_number in range(ARGUMENTS.rounds + 1):
                if round_number == 1:
                    started = time.monotonic()
                chats = [pool.submit(self.timed, lambda: e2e.chat(url)) for _ in range(ARGUMENTS.chat)]
                ocrs = [pool.submit(self.timed, lambda: self.ocr(url, ocr_body)) for _ in range(ARGUMENTS.ocr)]
                # Round 0 warms the workers up and is not measured.
                if round_number:
                    chat_times += [future.result() for future in chats]
                    ocr_times += [future.result() for future in ocrs]
                else:
                    [future.result() for future in chats + ocrs]
        elapsed = time.monotonic() - started
        calls = len(chat_times) + len(ocr_times)
        print(json.dumps({
            "image": e2e.gateway_image(e2e.os.environ),
            "concurrent": {"chat": ARGUMENTS.chat, "ocr": ARGUMENTS.ocr}, "rounds": ARGUMENTS.rounds,
            "chat_ms": {"p50": percentile(chat_times, 50), "p95": percentile(chat_times, 95)},
            "ocr_ms": {"p50": percentile(ocr_times, 50), "p95": percentile(ocr_times, 95)},
            "requests_per_second": round(calls / elapsed, 1),
            "memory_mib": {"idle": idle, "after": memory_mib(self.container)},
        }, indent=2))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--chat", type=int, default=ARGUMENTS.chat, help="concurrent chat requests per round")
    parser.add_argument("--ocr", type=int, default=ARGUMENTS.ocr, help="concurrent OCR requests per round")
    parser.add_argument("--rounds", type=int, default=ARGUMENTS.rounds, help="measured rounds, after one warm-up")
    parser.parse_args(namespace=ARGUMENTS)
    if min(ARGUMENTS.chat, ARGUMENTS.ocr, ARGUMENTS.rounds) < 1:
        parser.error("--chat, --ocr, and --rounds must be at least 1")
    result = unittest.TextTestRunner(verbosity=1).run(unittest.TestSuite([Load("load")]))
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
