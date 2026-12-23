"""Shared setup and assertion helpers for a single parameterized guard."""

import inspect
import json
import linecache

_condition = None
_setup = None
_hit = None


class SetupError(Exception):
    pass


class ProofMismatch(AssertionError):
    pass


def setup(build):
    """Run the same setup callable with only the supplied condition changed."""
    global _setup
    try:
        code = build.__code__
        if _setup is not None:
            raise ValueError("expected one shared setup call")
        _setup = f"{code.co_filename}:{code.co_firstlineno}:{build.__qualname__}"
        return build(_condition)
    except Exception as error:
        raise SetupError(f"SETUP: {type(error).__name__}") from None


def proof(observed, expected):
    """Assert at the single # PROOF line, recording structured JSON values."""
    global _hit
    caller = inspect.currentframe().f_back
    filename = caller.f_code.co_filename
    line = caller.f_lineno
    if _setup is None or _hit is not None or not linecache.getline(filename, line).rstrip().endswith("# PROOF"):
        raise SetupError("SETUP: expected one marked proof call after shared setup")
    actual = json.dumps(observed, allow_nan=False, sort_keys=True)
    wanted = json.dumps(expected, allow_nan=False, sort_keys=True)
    _hit = {"file": filename, "line": line, "setup": _setup, "observed": json.loads(actual), "expected": json.loads(wanted)}
    if actual != wanted:
        raise ProofMismatch("PROOF: observed value differs")
