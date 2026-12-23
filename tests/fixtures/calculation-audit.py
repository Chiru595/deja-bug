"""Run the portable guard with only a synthetic calculation module."""
import runpy
import socket
import sys
import types


module = types.ModuleType("fixture_calculation")


def calculate(mode):
    if mode == "file":
        try:
            open(__file__, "rb").close()
        except PermissionError:
            return 0  # Swallowing the denial must not produce a valid result.
    if mode == "socket":
        socket.socket().close()
    return 2


module.calculate = calculate
sys.modules[module.__name__] = module
build = runpy.run_path(sys.argv[1])["build"]
assert build(["ordinary"]) == 2
for case in ("file", "socket"):
    try:
        build([case])
    except PermissionError:
        pass
    else:
        raise AssertionError(f"unblocked {case}")
assert build(["ordinary"]) == 2
