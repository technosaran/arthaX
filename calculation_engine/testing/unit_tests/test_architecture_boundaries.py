"""
Architecture Boundary & Acyclic Dependency Check for Python AFCE.
Enforces zero circular imports across all calculation_engine modules using full
Python AST analysis (both `ast.Import` and `ast.ImportFrom`, including package
re-exports via `__init__.py` and lazy in-function imports).
"""

import ast
import os
from typing import Dict, List, Set, Tuple


def analyze_python_dependencies(
    file_sources: Dict[str, str],
) -> Tuple[List[str], List[str]]:
    py_set = set(file_sources.keys())
    edges: Dict[str, List[str]] = {}
    core_api_violations: List[str] = []

    def _resolve_mod_name(mod_name: str, pkg_parts: List[str], level: int = 0) -> str | None:
        if level > 0:
            base = pkg_parts[: max(0, len(pkg_parts) - (level - 1))]
            target_parts = base + (mod_name.split(".") if mod_name else [])
        elif mod_name.startswith("calculation_engine"):
            target_parts = mod_name.split(".")
        else:
            return None

        cand1 = "/".join(target_parts) + ".py"
        cand2 = "/".join(target_parts) + "/__init__.py"
        if cand1 in py_set:
            return cand1
        if cand2 in py_set:
            return cand2
        return None

    for rel, source in file_sources.items():
        parts = rel[:-3].split("/")
        pkg = parts[:-1]
        tree = ast.parse(source, filename=rel)
        deps: Set[str] = set()

        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                resolved = _resolve_mod_name(node.module or "", pkg, node.level)
                if resolved and resolved != rel:
                    deps.add(resolved)
                # Also resolve `from pkg import submodule` where submodule is a file/subpackage
                for alias in node.names:
                    sub_mod = f"{node.module}.{alias.name}" if node.module else alias.name
                    sub_res = _resolve_mod_name(sub_mod, pkg, node.level)
                    if sub_res and sub_res != rel:
                        deps.add(sub_res)
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    resolved = _resolve_mod_name(alias.name, pkg, 0)
                    if resolved and resolved != rel:
                        deps.add(resolved)

        for dep in deps:
            if rel.startswith(("calculation_engine/core/", "calculation_engine/modules/")) and dep.startswith(
                "calculation_engine/api/"
            ):
                core_api_violations.append(f"{rel} -> {dep}")

        edges[rel] = sorted(deps)

    state: Dict[str, int] = {}
    stack: List[str] = []
    cycles: List[str] = []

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

    for mod in sorted(edges.keys()):
        if not state.get(mod):
            dfs(mod)

    return cycles, core_api_violations


def test_python_calculation_engine_has_zero_circular_imports_and_clean_core_boundaries():
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    ce_root = os.path.join(repo_root, "calculation_engine")

    file_sources: Dict[str, str] = {}
    for dirpath, _, filenames in os.walk(ce_root):
        for fn in filenames:
            if fn.endswith(".py"):
                rel = os.path.relpath(os.path.join(dirpath, fn), repo_root).replace("\\", "/")
                full_path = os.path.join(repo_root, rel)
                with open(full_path, "r", encoding="utf-8") as fh:
                    file_sources[rel] = fh.read()

    cycles, core_api_violations = analyze_python_dependencies(file_sources)
    assert cycles == []
    assert core_api_violations == []


def test_python_boundary_analyzer_catches_plain_ast_import_and_submodule_cycles():
    cycles, violations = analyze_python_dependencies({
        "calculation_engine/core/a.py": "import calculation_engine.modules.b as b_mod\n",
        "calculation_engine/modules/b.py": "from calculation_engine.core import a\n",
    })
    assert violations == []
    assert len(cycles) == 1
    assert "calculation_engine/core/a.py -> calculation_engine/modules/b.py -> calculation_engine/core/a.py" in cycles[0]
