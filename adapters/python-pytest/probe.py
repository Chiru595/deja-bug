"""Run one pytest node and emit a structured result outside pytest capture."""

import json
import os
import sys

import pytest

import deja_probe as probe


class CaseReport:
    def __init__(self):
        self.calls = 0
        self.other_failure = False
        self.proof_failure = False
        self.passed = False

    @pytest.hookimpl(hookwrapper=True)
    def pytest_runtest_makereport(self, item, call):
        result = yield
        report = result.get_result()
        if report.when == "call":
            self.calls += 1
            self.passed = report.passed
        if not report.failed:
            return
        if report.when == "call" and call.excinfo is not None and call.excinfo.type is probe.ProofMismatch:
            hit = probe._hit
            self.proof_failure = hit is not None and any(
                os.path.realpath(str(entry.path)) == os.path.realpath(str(item.path))
                and entry.lineno + 1 == hit["line"]
                for entry in call.excinfo.traceback
            )
            self.other_failure |= not self.proof_failure
        else:
            self.other_failure = True

    def observation(self, exit_code, node):
        if self.other_failure:
            return {"kind": "setup"}
        hit = probe._hit
        target = os.path.realpath(node.split("::", 1)[0])
        if self.calls != 1 or hit is None or os.path.realpath(hit["file"]) != target:
            return {"kind": "invalid"}
        if exit_code == 1 and self.proof_failure:
            return {**hit, "kind": "proof"}
        if exit_code == 0 and self.passed:
            return {**hit, "kind": "pass"}
        return {"kind": "invalid"}


def main():
    node, condition = sys.argv[1:]
    probe._condition = json.loads(condition)
    report = CaseReport()
    options = ["--noconftest"] if node.startswith("tests/test_deja_calculation_") else []
    code = pytest.main([node, "-q", "-rA", "--tb=short", "-p", "no:cacheprovider", *options], plugins=[report])
    print("DEJA_PYTEST_RESULT " + json.dumps(report.observation(code, node), allow_nan=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
