"""
Architecture Boundary & Acyclic Dependency Check for Python AFCE.
Enforces zero circular imports across all calculation_engine modules and domain isolation
between pure math cores (core/, modules/) and HTTP/API adapters (api/).
"""

import ast
import os


def test_python_calculation_engine_has_zero_circular_imports_and_clean_core_boundaries():
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    ce_root = os.path.join(repo_root, "calculation_engine")

    py_files = []
    for dirpath, _, filenames in os.walk(ce_root):
        for fn in filenames:
            if fn.endswith(".py"):
                rel = os.path.relpath(os.path.join(dirpath, fn), repo_root).replace("\\", "/")
                py_files.append(rel)

    py_set = set(py_files)
    edges = {}
    core_api_violations = []

    for rel in py_files:
        parts = rel[:-3].split("/")
        pkg = parts[:-1]
        full_path = os.path.join(repo_root, rel)
        with open(full_path, "r", encoding="utf-8") as fh:
            tree = ast.parse(fh.read(), filename=rel)
        deps = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                if node.level > 0:
                    base = pkg[: max(0, len(pkg) - (node.level - 1))]
                    target_parts = base + (node.module.split(".") if node.module else [])
                elif node.module and node.module.startswith("calculation_engine"):
                    target_parts = node.module.split(".")
                else:
                    continue
                cand1 = "/".join(target_parts) + ".py"
                cand2 = "/".join(target_parts) + "/__init__.py"
                resolved = cand1 if cand1 in py_set else (cand2 if cand2 in py_set else None)
                if resolved and resolved != rel:
                    deps.add(resolved)
                    if rel.startswith(("calculation_engine/core/", "calculation_engine/modules/")) and resolved.startswith(
                        "calculation_engine/api/"
                    ):
                        core_api_violations.append(f"{rel} -> {resolved}")
        edges[rel] = sorted(deps)

    state = {}
    stack = []
    cycles = []

    def dfs(node: str) -> None:
        state[node] = 1
        stack.append(node)
        for nxt in edges.get(node, []):
            if state.get(nxt) == 1:
                cycles.append(" -> ".join(stack[stack.index(nxt) :] + [nxt]))
            elif not state.get(nxt):
                dfs(nxt)
        stack.pop()
        state[node] = 2

    for mod in edges:
        if not state.get(mod):
            dfs(mod)

    assert cycles == []
    assert core_api_violations == []
