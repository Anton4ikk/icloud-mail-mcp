#!/usr/bin/env python3
"""Syntax and unit checks for python/server.py (runs with Python stdlib)."""
import ast
import py_compile
import sys
from pathlib import Path

SERVER_PATH = Path(__file__).resolve().parent / "server.py"

# 1. Always verify syntax compiles cleanly
py_compile.compile(str(SERVER_PATH), doraise=True)

# 2. Verify all 9 MCP tool functions exist in server.py
tree = ast.parse(SERVER_PATH.read_text(encoding="utf-8"))
expected_tools = {
    "list_folders",
    "search_messages",
    "get_message",
    "get_thread",
    "create_draft",
    "send_message",
    "send_draft",
    "move_message",
    "delete_draft",
}
found_funcs = {
    node.name
    for node in ast.walk(tree)
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
}
missing = expected_tools - found_funcs
assert not missing, f"Missing expected tool functions: {missing}"

# 3. If optional runtime deps (mcp, uvicorn, etc.) are installed, run helper unit tests too
try:
    sys.path.insert(0, str(SERVER_PATH.parent))
    import server  # noqa: E402

    for name in ("INBOX", "Sent Messages", "Work & Personal", "Отправленные & co"):
        assert server.mutf7_decode(server.mutf7_encode(name)) == name
    assert server.norm_subject("Re: Fwd: Project Update") == "project update"
    print("Python syntax, AST tool check, and runtime helper tests passed.")
except ModuleNotFoundError as exc:
    print(f"Python syntax and AST tool check passed (optional runtime dependency not installed: {exc.name}).")
