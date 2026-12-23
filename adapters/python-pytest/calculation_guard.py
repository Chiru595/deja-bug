"""Portable, generated from a fixed template. The payload is only JSON data."""
import base64
import importlib
import json
import sys


_DATA = json.loads(base64.b64decode("__DEJA_PAYLOAD__"))
_active = False
_blocked = False


def _audit(event, _args):
    global _blocked
    if _active and (event in {"open", "exec", "compile", "import", "sys.addaudithook"} or event.startswith(("socket.", "os.", "subprocess.", "ctypes.", "urllib.", "http.client."))):
        _blocked = True
        raise PermissionError("Calculation attempted an operation outside the data-only scope")


sys.addaudithook(_audit)


def _target():
    target = importlib.import_module(_DATA["module"])
    if _DATA["instance"]:
        cls, method = _DATA["function"].split(".")
        return getattr(getattr(target, cls)(), method)
    for name in _DATA["function"].split("."):
        target = getattr(target, name)
    return target


def build(args):
    global _active, _blocked
    target = _target()
    _blocked = False
    _active = True
    try:
        value = target(*args)
        if _DATA["normalization"] == "unit":
            value = [value[0], str(value[1])]
        if _DATA["normalization"] == "duration" and value is not None:
            value = str(value)
        result = json.loads(json.dumps(value, allow_nan=False))
    finally:
        _active = False
    if _blocked:
        raise PermissionError("A blocked operation was caught inside the calculation")
    return result


def test_deja_repeat():
    try:
        from deja_probe import proof, setup
    except ModuleNotFoundError as error:
        if error.name != "deja_probe":
            raise
        value = build(_DATA["proof"])
        assert json.dumps(value, sort_keys=True) == json.dumps(_DATA["expected"], sort_keys=True)
    else:
        proof(setup(build), _DATA["expected"])  # PROOF


def test_deja_example():
    """Exercise the reviewed example twice under the same call boundary."""
    args = json.dumps(_DATA["exampleArgs"])
    first = build(json.loads(args))
    assert json.dumps(first, sort_keys=True) == json.dumps(build(json.loads(args)), sort_keys=True)
