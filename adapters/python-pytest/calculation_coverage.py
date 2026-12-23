"""Measure the already-verified portable calculation guard inside the proof image."""
import re
import sys

import coverage
import pytest


def main():
    (guard,) = sys.argv[1:]
    if not re.fullmatch(r"tests/test_deja_calculation_[0-9a-f]{16}\.py", guard):
        raise ValueError("invalid calculation guard")
    cov = coverage.Coverage(config_file=False, data_file=None, source=["mealie"])
    cov.set_option("run:relative_files", True)
    with cov.collect():
        result = pytest.main([guard, "--noconftest", "-q", "-p", "no:cacheprovider"])
    if result == 0:
        cov.xml_report(outfile="/deja-reports/coverage.xml")
    return result


if __name__ == "__main__":
    sys.exit(main())
