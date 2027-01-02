import ast
from importlib.util import resolve_name
from pathlib import Path

ROOT = Path(__file__).parents[1] / "src" / "lexicona"
FORBIDDEN = {
    "domain": (
        "fastapi",
        "starlette",
        "sqlalchemy",
        "pydantic",
        "urllib",
        "piper",
        "lexicona.infrastructure",
        "lexicona.interfaces",
        "lexicona.application",
        "lexicona.config",
    ),
    "application": ("fastapi", "starlette", "lexicona.interfaces"),
    "infrastructure": ("fastapi", "starlette", "lexicona.interfaces", "lexicona.application"),
}


def imported_modules(path: Path, source: Path = ROOT.parent) -> set[str]:
    package = ".".join(path.parent.relative_to(source).parts)
    found: set[str] = set()
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            module = resolve_name("." * node.level + (node.module or ""), package)
            found.add(module)
            found.update(f"{module}.{alias.name}" for alias in node.names)
    return found


def test_imports_through_packages_and_relative_paths(tmp_path: Path) -> None:
    module = tmp_path / "lexicona" / "domain" / "rules.py"
    module.parent.mkdir(parents=True)
    module.write_text(
        "from lexicona import application as app\n"
        "from .. import infrastructure\n"
        "from ..interfaces.http import deps\n"
        "from . import progress\n"
    )
    assert imported_modules(module, tmp_path) >= {
        "lexicona.application",
        "lexicona.infrastructure",
        "lexicona.interfaces.http",
        "lexicona.domain.progress",
    }


def test_layer_imports_point_inward() -> None:
    for layer, banned in FORBIDDEN.items():
        for path in (ROOT / layer).rglob("*.py"):
            for name in imported_modules(path):
                assert not any(
                    name == prefix or name.startswith(f"{prefix}.")
                    for prefix in (*banned, "lexicona.main", "lexicona.cli")
                ), (
                    path,
                    name,
                )
