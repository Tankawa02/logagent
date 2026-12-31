"""导入现成的 skill（文件夹或压缩包），并检查、补齐它的 Python 依赖和环境变量。

- 导入只复制文件，不运行其中任何代码；解压沿用 archives 的路径穿越、链接和体积限制。
- 检查靠静态分析（ast），同样不运行 skill 的代码。
- 依赖装进 skill 自己的 `.venv`，不影响 log-agent 的运行环境；`run_skill_script` 会优先用它。
- 没有 requirements.txt 时，只安装能确定包名的模块：PyPI 上常有和模块同名、但毫无关系的包，不能靠猜。
"""

from __future__ import annotations

import ast
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import tomllib
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .archives import ArchiveError, _archive_stem, _extract_into, is_archive_name
from .credentials import read_mcp_secrets
from .log_skills import _NEVER_PASSED, _SECRET_ENV, _files, _inside, _read, venv_python
from .skills import SKILL_FILE, parse_skill

MAX_IMPORT_FILES = 2000
MAX_IMPORT_MEMBERS = 20_000
INSTALL_TIMEOUT = 600.0
_SKIPPED_ON_IMPORT = frozenset({".git", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"})
# 覆盖更新时，新版本里没有的话就从旧目录带过来
_KEPT_ON_REPLACE = (".venv", ".env")
_FOLDER_NAME = re.compile(r"^\w[\w.-]{0,63}$")
# 手册里只认以密钥类名词结尾的名字，避免把同一行的错误码（如 AUTH_FAILED）当成环境变量
_ENV_IN_MANUAL = re.compile(r"\b[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|DSN|CREDENTIALS?)\b")
_ENV_LINE = re.compile(r"环境变量|(?<![a-z])(?:env|export|environment)(?![a-z])", re.IGNORECASE)

_PACKAGES = {
    "aliyun": "aliyun-log-python-sdk", "bs4": "beautifulsoup4", "clickhouse_connect": "clickhouse-connect",
    "clickhouse_driver": "clickhouse-driver", "Crypto": "pycryptodome", "dateutil": "python-dateutil",
    "dotenv": "python-dotenv", "jinja2": "Jinja2", "jwt": "PyJWT", "kafka": "kafka-python", "MySQLdb": "mysqlclient",
    "opensearchpy": "opensearch-py", "psycopg2": "psycopg2-binary", "pymysql": "PyMySQL", "sqlalchemy": "SQLAlchemy",
    "tencentcloud": "tencentcloud-sdk-python", "websocket": "websocket-client", "yaml": "PyYAML",
    **{name: name for name in (
        "aiohttp", "arrow", "boto3", "botocore", "click", "cryptography", "elasticsearch", "httpx", "loguru", "lxml", "mcp",
        "numpy", "openpyxl", "orjson", "oss2", "pandas", "paramiko", "psutil", "psycopg", "pydantic", "pymongo", "pytz",
        "redis", "requests", "rich", "simplejson", "tabulate", "tenacity", "toml", "tqdm", "typer", "tzlocal", "urllib3",
        "volcengine", "websockets",
    )},
}


class SkillImportError(ValueError):
    """压缩包里没有可用的 skill，或无法写入目标目录。"""


class SkillConflict(SkillImportError):
    """目标目录里已有同名 skill，需要用户确认后覆盖。"""


class InstallError(RuntimeError):
    """依赖安装失败。"""


# ---------------------------------------------------------------------------
# 导入
# ---------------------------------------------------------------------------


def _skill_roots(base: Path) -> list[Path]:
    roots: list[Path] = []
    for current, dirs, names in os.walk(base):
        if SKILL_FILE in names:
            roots.append(Path(current))
            dirs.clear()
        else:
            dirs[:] = sorted(d for d in dirs if d != "node_modules")
    return roots


def _skill_name(root: Path, fallback: str) -> str:
    """目录名必须和 frontmatter 的 name 一致才会被加载，所以优先用 name。"""
    data, _ = parse_skill(_read(root / SKILL_FILE), fallback)
    for candidate in (str(data.get("name") or "").strip(), fallback):
        if _FOLDER_NAME.match(candidate) and not candidate.endswith("."):
            return candidate
    raise SkillImportError(f"skill 名称「{data.get('name') or fallback}」不能用作目录名，请先修改 {SKILL_FILE} 里的 name")


def _place(source: Path, target: Path, backup: Path) -> None:
    replacing = target.exists()
    if replacing:
        target.rename(backup)
    try:
        source.rename(target)
    except OSError:
        if replacing:
            backup.rename(target)
        raise
    if replacing:
        for name in _KEPT_ON_REPLACE:
            if (backup / name).exists() and not (target / name).exists():
                (backup / name).rename(target / name)


def import_archive(archive: Path, filename: str, directory: Path, *, overwrite: bool = False) -> list[str]:
    """把压缩包里的 skill（可以有多个）放进 directory，返回导入的名称。任何一个有冲突就都不导入。"""
    # `.skill` 是官方打包工具的后缀，内容就是 zip
    archive_name = f"{filename}.zip" if filename.lower().endswith(".skill") else filename
    if not is_archive_name(archive_name):
        raise SkillImportError("只支持 skill 文件夹，或 .zip / .skill / .tar.gz 等压缩包")
    directory.mkdir(parents=True, exist_ok=True)
    # 和目标同一个文件系统，移动才是原子的；SKILL.md 至少在第二层，不会被当成 skill 加载
    with tempfile.TemporaryDirectory(dir=directory, prefix=".import-", ignore_cleanup_errors=True) as tmp:
        work = Path(tmp) / "files"
        work.mkdir()
        try:
            _extract_into(
                archive, work, archive_name=archive_name, max_files=MAX_IMPORT_FILES,
                max_file_bytes=50 * 1024 * 1024, max_total_bytes=200 * 1024 * 1024, max_members=MAX_IMPORT_MEMBERS,
                keep_all=True, skip_dirs=_SKIPPED_ON_IMPORT,
            )
        except ArchiveError as exc:
            raise SkillImportError(str(exc)) from exc
        roots = _skill_roots(work)
        if not roots:
            raise SkillImportError(f"没有找到 {SKILL_FILE}：请选择包含 {SKILL_FILE} 的 skill 文件夹或它的压缩包")

        found: dict[str, Path] = {}
        for root in roots:
            name = _skill_name(root, _archive_stem(Path(archive_name).name) if root == work else root.name)
            if name in found:
                raise SkillImportError(f"压缩包里有两个名为「{name}」的 skill")
            found[name] = root

        linked = [n for n in found if (directory / n).is_symlink() or (directory / n / SKILL_FILE).is_symlink()]
        if linked:
            raise SkillImportError(f"「{'、'.join(linked)}」是符号链接，不能覆盖，请到链接目标处更新")
        existing = [name for name in found if (directory / name).exists()]
        if existing and not overwrite:
            raise SkillConflict(f"已经有名为「{'、'.join(existing)}」的 skill")
        backups = Path(tmp) / "old"
        backups.mkdir()
        for name, root in found.items():
            _place(root, directory / name, backups / name)
    return sorted(found)


# ---------------------------------------------------------------------------
# 检查
# ---------------------------------------------------------------------------


@dataclass
class _Usage:
    modules: set[str] = field(default_factory=set)
    # 环境变量名 -> 是否必需（代码没有给默认值）
    env: dict[str, bool] = field(default_factory=dict)


def _handles_import_error(node: ast.Try) -> bool:
    for handler in node.handlers:
        names = {n.id for n in ast.walk(handler.type) if isinstance(n, ast.Name)} if handler.type else {"Exception"}
        if names & {"ImportError", "ModuleNotFoundError", "Exception"}:
            return True
    return False


def _walk(node: ast.AST) -> Iterator[ast.AST]:
    """遍历语法树，但跳过「装了才用」的可选导入（try: import x / except ImportError）。"""
    yield node
    for child in ast.iter_child_nodes(node):
        if isinstance(node, ast.Try) and child in node.body and isinstance(child, ast.Import | ast.ImportFrom) \
                and _handles_import_error(node):
            continue
        yield from _walk(child)


def _is_environ(node: ast.AST) -> bool:
    return (isinstance(node, ast.Attribute) and node.attr == "environ") or (isinstance(node, ast.Name) and node.id == "environ")


def _env_read(node: ast.AST) -> tuple[str, bool] | None:
    """识别 os.environ["X"]、os.environ.get("X")、os.getenv("X")，返回 (变量名, 是否必需)。"""
    if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load) and _is_environ(node.value):
        key, required = node.slice, True
    elif isinstance(node, ast.Call) and node.args:
        func = node.func
        getenv = (isinstance(func, ast.Attribute) and func.attr == "getenv") or (isinstance(func, ast.Name) and func.id == "getenv")
        if not getenv and not (isinstance(func, ast.Attribute) and func.attr == "get" and _is_environ(func.value)):
            return None
        key, required = node.args[0], len(node.args) == 1 and not node.keywords
    else:
        return None
    if isinstance(key, ast.Constant) and isinstance(key.value, str) and key.value:
        return key.value, required
    return None


def _scan(folder: Path) -> _Usage:
    usage = _Usage()
    local: set[str] = set()
    for path in _files(folder):
        if path.suffix != ".py" or not _inside(path, folder):
            continue
        relative = path.relative_to(folder)
        local.update((path.stem, *relative.parts[:-1]))
        try:
            tree = ast.parse(_read(path))
        except (SyntaxError, ValueError, RecursionError):
            continue
        for node in _walk(tree):
            if isinstance(node, ast.Import):
                usage.modules.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                usage.modules.add(node.module)
            elif (read := _env_read(node)) is not None:
                name, required = read
                usage.env[name] = usage.env.get(name, False) or required
    usage.modules = {
        ".".join(name.split(".")[:2]) for name in usage.modules
        if name.split(".")[0] not in sys.stdlib_module_names and name.split(".")[0] not in local
    }
    for line in _read(folder / SKILL_FILE).splitlines():
        if _ENV_LINE.search(line):
            for name in _ENV_IN_MANUAL.findall(line):
                usage.env.setdefault(name, True)
    return usage


# 命名空间包（如 aliyun、google）的顶层总能找到，要再看一层才知道装没装
_PROBE = """
import sys
sys.path[:] = [p for p in sys.path if p]
import importlib.util, json
missing = set()
for name in json.load(sys.stdin):
    top = name.split(".")[0]
    try:
        spec = importlib.util.find_spec(top)
        if spec is not None and spec.origin is None and "." in name:
            spec = importlib.util.find_spec(name)
    except Exception:
        spec = None
    if spec is None:
        missing.add(top)
print(json.dumps(sorted(missing)))
"""


def _missing_modules(python: str, modules: Iterable[str]) -> list[str]:
    wanted = sorted(modules)
    if not wanted:
        return []
    try:
        done = subprocess.run(
            [python, "-c", _PROBE], input=json.dumps(wanted), capture_output=True, text=True, timeout=30, check=True,
        )
        return list(json.loads(done.stdout))
    except (OSError, subprocess.SubprocessError, ValueError):
        return sorted({name.split(".")[0] for name in wanted})


def _package(module: str) -> str | None:
    if module.startswith("alibabacloud_"):
        return module.replace("_", "-")
    return _PACKAGES.get(module)


def _requirement_files(folder: Path) -> list[Path]:
    return [path for path in _files(folder) if path.name == "requirements.txt" and _inside(path, folder)]


def _pyproject_dependencies(folder: Path) -> list[str]:
    try:
        project = tomllib.loads(_read(folder / "pyproject.toml")).get("project")
    except tomllib.TOMLDecodeError:
        return []
    declared = project.get("dependencies") if isinstance(project, dict) else None
    # 以 - 开头的会被 pip 当成命令行选项
    return [d for d in declared if isinstance(d, str) and not d.lstrip().startswith("-")] if isinstance(declared, list) else []


def _declared(folder: Path) -> list[str]:
    files = _requirement_files(folder)
    if not files:
        return _pyproject_dependencies(folder)
    lines = (line.split(" #")[0].strip() for path in files for line in _read(path).splitlines())
    return list(dict.fromkeys(line for line in lines if line and not line.startswith("#")))


def inspect_setup(folder: Path) -> dict[str, Any]:
    """skill 还缺什么才能运行：没装的 Python 模块、没设置的环境变量。"""
    usage = _scan(folder)
    declared = _declared(folder)
    python = venv_python(folder)
    missing = _missing_modules(python or sys.executable, usage.modules)
    # 新建的 .venv 是空的，log-agent 环境里已有的包也要重新装一份
    needed = missing if python else sorted({name.split(".")[0] for name in usage.modules})
    known = {**read_mcp_secrets(), **os.environ}
    env = [
        {"name": name, "required": required, "secret": _SECRET_ENV.search(name) is not None}
        for name, required in sorted(usage.env.items(), key=lambda item: (not item[1], item[0]))
        if not known.get(name, "").strip() and not _NEVER_PASSED.match(name)
    ]
    return {
        "declared": declared,
        "packages": sorted({package for module in needed if (package := _package(module))}),
        "missing_modules": [{"module": module, "package": _package(module)} for module in missing],
        "can_install": bool(missing) and (bool(declared) or any(_package(module) for module in missing)),
        "missing_env": env,
    }


# ---------------------------------------------------------------------------
# 安装依赖
# ---------------------------------------------------------------------------

_installing: set[Path] = set()
_installing_lock = threading.Lock()


def _install_env() -> dict[str, str]:
    """安装过程可能执行包自带的构建脚本，不把密钥交给它；pip / uv 自己的镜像源配置保留。"""
    return {
        name: value for name, value in os.environ.items()
        if name.startswith(("PIP_", "UV_")) or not (_NEVER_PASSED.match(name) or _SECRET_ENV.search(name))
    }


def _run(command: list[str], cwd: Path) -> None:
    try:
        done = subprocess.run(
            command, cwd=cwd, env=_install_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            encoding="utf-8", errors="replace", timeout=INSTALL_TIMEOUT, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise InstallError(f"安装超过 {INSTALL_TIMEOUT / 60:g} 分钟未完成，请检查网络或 pip 镜像源") from exc
    except OSError as exc:
        raise InstallError(f"无法运行 {Path(command[0]).name}：{exc}") from exc
    if done.returncode != 0:
        raise InstallError(done.stdout.strip()[-1500:] or f"退出码 {done.returncode}")


def _create_venv(folder: Path) -> str:
    target = folder / ".venv"
    shutil.rmtree(target, ignore_errors=True)
    try:
        _run([sys.executable, "-m", "venv", str(target)], folder)
    except InstallError:
        # 部分 Linux 发行版的 Python 不带 ensurepip
        uv = shutil.which("uv")
        if uv is None:
            raise
        shutil.rmtree(target, ignore_errors=True)
        _run([uv, "venv", "--python", sys.executable, str(target)], folder)
    python = venv_python(folder)
    if python is None:
        raise InstallError("虚拟环境创建失败")
    return python


def _installer(python: str) -> list[str]:
    has_pip = subprocess.run([python, "-m", "pip", "--version"], capture_output=True, timeout=60, check=False).returncode == 0
    if has_pip:
        return [python, "-m", "pip", "install", "--disable-pip-version-check", "--no-input"]
    uv = shutil.which("uv")
    if uv is None:
        raise InstallError("skill 的虚拟环境里没有 pip")
    return [uv, "pip", "install", "--python", python]


def install_dependencies(folder: Path) -> None:
    """把依赖装进 `<skill>/.venv`。新建的环境安装失败时会删掉，不留下半成品。"""
    key = folder.resolve()
    with _installing_lock:
        if key in _installing:
            raise InstallError("这个 skill 的依赖正在安装，请稍候")
        _installing.add(key)
    try:
        python = venv_python(folder)
        created = python is None
        try:
            if python is None:
                python = _create_venv(folder)
            install = _installer(python)
            files = _requirement_files(folder)
            for path in files:
                _run([*install, "-r", str(path)], path.parent)
            if not files and (declared := _pyproject_dependencies(folder)):
                _run([*install, *declared], folder)
            packages = sorted({p for m in _missing_modules(python, _scan(folder).modules) if (p := _package(m))})
            if packages:
                _run([*install, *packages], folder)
        except BaseException:
            if created:
                shutil.rmtree(folder / ".venv", ignore_errors=True)
            raise
    finally:
        with _installing_lock:
            _installing.discard(key)
