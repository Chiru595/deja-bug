"""Inspect pinned recipe source without importing or executing it."""

import ast
import json
import pathlib
import re
import subprocess
import sys


PATH = re.compile(r"mealie/(?:[A-Za-z0-9_]+/)*[A-Za-z0-9_]+\.py\Z")
SYMBOL = re.compile(r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?\Z", re.ASCII)
COMMIT = re.compile(r"[0-9a-f]{9,40}\^?\Z")
SAFE_NAMES = set("abs all any bool dict enumerate float int isinstance len list max min range reversed round set sorted str sum tuple zip None True False ValueError TypeError".split())
SAFE_ATTRS = set("append casefold count endswith extend get index items join keys lower lstrip replace rsplit rstrip split splitlines startswith strip upper values".split())
FORBIDDEN = set("open fdopen read_text read_bytes write_text write_bytes socket connect bind listen accept send recv request urlopen eval exec compile __import__ globals locals vars getattr setattr delattr input breakpoint system popen fork spawn Popen subprocess ctypes os sys importlib pathlib builtins".split())


def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True, timeout=8).stdout


def tree_at(revision, path):
    if not COMMIT.fullmatch(revision) or not PATH.fullmatch(path):
        raise ValueError("unvalidated Git revision or Python path")
    return git("show", f"{revision}:{path}").decode("utf-8")


def locate(text, symbol):
    if not SYMBOL.fullmatch(symbol):
        raise ValueError("invalid symbol")
    body = ast.parse(text).body
    for part in symbol.split(".")[:-1]:
        classes = [row for row in body if isinstance(row, ast.ClassDef) and row.name == part]
        if len(classes) != 1:
            return None
        body = classes[0].body
    name = symbol.split(".")[-1]
    definitions = [row for row in body if isinstance(row, ast.FunctionDef) and row.name == name]
    return definitions[0] if len(definitions) == 1 else None


def excerpt(text, symbol):
    node = locate(text, symbol)
    if node is None:
        return None
    first = min([node.lineno, *(item.lineno for item in node.decorator_list)])
    return "".join(text.splitlines(keepends=True)[first - 1 : node.end_lineno]).rstrip()


def read_sources(revision, entries):
    files = {}
    results = {}
    for path, symbol in entries:
        if path not in files:
            files[path] = tree_at(revision, path)
        value = excerpt(files[path], symbol)
        if value is not None and len(value) <= 12000:
            results[f"{path}:{symbol}"] = value
    return results


def read_history(revision, entries):
    if not COMMIT.fullmatch(revision) or revision.endswith("^"):
        raise ValueError("invalid fix commit")
    paths = {part.decode("utf-8") for part in git("diff-tree", "--no-commit-id", "-r", "--name-only", "-z", revision).split(b"\0")}
    candidates = [(path, symbol) for path, symbol in entries if path in paths]
    sources = {}
    for path, _ in candidates:
        if path not in sources:
            try:
                sources[path] = (tree_at(f"{revision}^", path), tree_at(revision, path))
            except subprocess.CalledProcessError:
                # A file addition/removal supplies no comparable before/after function.
                sources[path] = ("", "")
    changes = {}
    for path, symbol in candidates:
        previous, current = sources[path]
        before, after = excerpt(previous, symbol), excerpt(current, symbol)
        if before and after and before != after:
            changes[f"{path}:{symbol}"] = {"before": before, "after": after}
    return changes


def promise_evidence(revision, path, symbol, test_paths):
    text = tree_at(revision, path)
    node = locate(text, symbol)
    if node is None:
        return {"last": None, "tests": []}
    first = min([node.lineno, *(part.lineno for part in node.decorator_list)])
    latest = git("log", "-1", "--format=%H", "--no-patch", "-L", f"{first},{node.end_lineno}:{path}", revision).decode().strip()
    tests = []
    name = symbol.split(".")[-1]
    for test in test_paths:
        if not re.fullmatch(r"tests/unit_tests/(?:[\w-]+/)*test_[\w-]+\.py", test):
            raise ValueError("invalid related test path")
        try:
            content = git("show", f"{revision}:{test}").decode("utf-8")
        except subprocess.CalledProcessError:
            continue
        for case in ast.walk(ast.parse(content)):
            if isinstance(case, (ast.FunctionDef, ast.AsyncFunctionDef)) and case.name.startswith("test_"):
                excerpt = ast.get_source_segment(content, case) or ""
                if name in excerpt and len(excerpt) <= 1800:
                    tests.append({"id": f"{test}:{case.name}", "text": excerpt})
                if len(tests) == 2:
                    break
        if len(tests) == 2:
            break
    return {"last": latest, "tests": tests}


def body_slice(text, node):
    lines = text.splitlines(keepends=True)
    first = node.body[0].lineno - 1
    if first < node.lineno or node.end_lineno is None:
        return None
    return "".join(lines[:first]), "".join(lines[node.end_lineno:])


def symbols(body):
    nodes = [node for stmt in body for node in ast.walk(stmt)]
    names = {node.id for node in nodes if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)}
    attributes = {node.attr for node in nodes if isinstance(node, ast.Attribute)}
    calls = {ast.dump(node.func) for node in nodes if isinstance(node, ast.Call)}
    return nodes, names, attributes, calls


def check_body(path, symbol):
    if not PATH.fullmatch(path):
        return False
    before = git("show", f"HEAD:{path}").decode("utf-8")
    after = pathlib.Path(path).read_bytes().decode("utf-8").replace("\r\n", "\n")
    before = before.replace("\r\n", "\n")
    old, new = locate(before, symbol), locate(after, symbol)
    if old is None or new is None or before == after:
        return False
    outer = body_slice(before, old)
    if outer is None or outer != body_slice(after, new):
        return False
    _, old_names, old_attrs, old_calls = symbols(old.body)
    nodes, names, attrs, calls = symbols(new.body)
    if any(isinstance(node, (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal, ast.AsyncFunctionDef, ast.ClassDef)) for node in nodes):
        return False
    if any(name in FORBIDDEN or name.startswith("__") for name in names | attrs):
        return False
    if any(isinstance(node, ast.Attribute) and not isinstance(node.ctx, ast.Load) for node in nodes):
        return False
    if (names - old_names - SAFE_NAMES) or (attrs - old_attrs - SAFE_ATTRS):
        return False
    for node in nodes:
        if isinstance(node, ast.Call) and ast.dump(node.func) in calls - old_calls:
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_NAMES:
                return False
    return True


def main():
    mode, *args = sys.argv[1:]
    if mode == "source":
        result = read_sources(args[0], json.loads(args[1]))
    elif mode == "history":
        result = read_history(args[0], json.loads(args[1]))
    elif mode == "promise":
        result = promise_evidence(args[0], args[1], args[2], json.loads(args[3]))
    elif mode == "check":
        try:
            result = check_body(*args)
        except (SyntaxError, UnicodeError, OSError):
            result = False
    else:
        raise ValueError("unknown inspection mode")
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
