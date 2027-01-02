"""按需查询远程分支、导入源码。会话只保存本地快照路径。"""

from __future__ import annotations

import hashlib
import os
import re
import sqlite3
import subprocess
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlencode

import httpx

from .archives import (
    MAX_EXTRACTED_FILE_BYTES,
    MAX_EXTRACTED_TOTAL_BYTES,
    MAX_UPLOAD_BYTES,
    ArchiveError,
    _extract_into,
)

MAX_FILES = 50_000
GIT_DEPTH = 100
FETCH_TIMEOUT = 120


class RepositoryError(ValueError):
    pass


@dataclass(frozen=True)
class Repository:
    host: str
    project: str
    ssh: bool
    ref: str
    pull_request: int | None = None

    @property
    def source_url(self) -> str:
        if self.pull_request:
            return f"https://github.com/{self.project}/pull/{self.pull_request}"
        return self.git_url + (f"#{self.ref}" if self.ref else "")

    @property
    def key(self) -> str:
        return hashlib.sha256(f"{self.host}/{self.project}".encode()).hexdigest()[:12]

    def snapshot_name(self, method: str, digest: str) -> str:
        name = self.project.split("/")[-1][:60]
        return f"{name}-{self.key}-{method}-{digest[:12]}"

    @property
    def git_url(self) -> str:
        return f"{'ssh://git@' if self.ssh else 'https://'}{self.host}/{self.project}.git"

    @property
    def archive_url(self) -> str:
        if self.host == "github.com":
            return f"https://codeload.github.com/{self.project}/zip/{self.ref or 'HEAD'}"
        base = f"https://gitlab.com/api/v4/projects/{quote(self.project, safe='')}/repository/archive.zip"
        return base + ("?" + urlencode({"sha": self.ref}) if self.ref else "")


@dataclass(frozen=True)
class ImportedRepository:
    path: Path
    method: Literal["git", "zip"]


def is_remote(value: str) -> bool:
    return "://" in value or value.lower().startswith("git@")


def parse_repository(value: str) -> Repository:
    """只接受仓库根地址和 GitHub PR。重新构造两个下载地址，避免把凭据、任意主机或选项传给 Git。"""
    url, sep, ref = value.strip().partition("#")
    match = re.fullmatch(
        r"(https://|ssh://git@|git@)(github\.com|gitlab\.com)([:/])([a-zA-Z0-9_./-]+)", url, re.ASCII | re.I,
    )
    error = "请填写 GitHub 或 GitLab.com 的 HTTPS / SSH 仓库根地址，不要包含密码、令牌或查询参数"
    if not match or len(url) > 512:
        raise RepositoryError(error)
    scheme, host, delimiter, path = match.groups()
    host, scheme = host.lower(), scheme.lower()
    number = None
    if host == "github.com" and scheme == "https://" and not sep:
        pr = re.fullmatch(r"([^/]+/[^/]+)/pull/([1-9][0-9]{0,9})/?", path)
        if pr:
            path, number = pr[1], int(pr[2])
    parts = path.removesuffix("/").removesuffix(".git").split("/")
    if (
        delimiter != (":" if scheme == "git@" else "/")
        or len(parts) < 2
        or (host == "github.com" and len(parts) != 2)
        or any(not p or p.startswith("-") or p.endswith(".") or p.casefold() == ".git" for p in parts)
    ):
        raise RepositoryError(error)
    if sep and (
        not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}", ref)
        or ".." in ref
        or any(not p or p.startswith(".") or p.endswith((".", ".lock")) for p in ref.split("/"))
    ):
        raise RepositoryError("请在 # 后填写有效的分支名或标签名，例如 #release/v1")
    return Repository(host, "/".join(parts), scheme != "https://", ref, number)


def _git_env(repo: Repository) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="", SSH_ASKPASS="", GCM_INTERACTIVE="never",
        GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10",
        GIT_ALLOW_PROTOCOL="ssh" if repo.ssh else "https", GIT_LFS_SKIP_SMUDGE="1",
    )
    return env


def remote_branches(repo: Repository) -> list[str]:
    """直接查询远端，浅克隆的本地分支列表并不完整。"""
    return list(_remote_heads(repo))


def _remote_heads(repo: Repository, refs: tuple[str, ...] = ()) -> dict[str, str]:
    try:
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryFile() as output:
            subprocess.run(
                ["git", "-c", "http.followRedirects=false", "ls-remote", "--heads", "--", repo.git_url, *refs],
                cwd=tmp, env=_git_env(repo), stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
                check=True, timeout=20,
            )
            output.seek(0)
            names = {}
            for line in output:
                sha, sep, name = line.rstrip().partition(b"\trefs/heads/")
                if not sep or not name.isascii():
                    continue
                ref = name.decode("ascii")
                try:
                    parse_repository(f"{repo.git_url}#{ref}")
                except RepositoryError:
                    continue
                names[ref] = sha.decode("ascii", "replace")
                if len(names) >= 500:
                    break
            return names
    except (OSError, subprocess.SubprocessError) as exc:
        raise RepositoryError("无法读取远程分支，可手动输入分支或标签名。") from exc


def fetch_comparison_branches(repo: Repository, dest: Path, names: list[str]) -> bool:
    """只更新托管快照的远端跟踪引用，返回是否下载了新对象。"""
    from .gittools import _GitError, _run

    # 与仓库导入使用同一套地址、分支校验。不要把用户提供的 refspec 直接传给 Git。
    branches = [parse_repository(f"{repo.git_url}#{name}").ref for name in dict.fromkeys(names)]
    if not branches:
        return False
    cached = {}
    for name in branches:
        try:
            cached[name] = _run(dest, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{name}^{{commit}}").strip()
        except _GitError:
            continue
    # 交换版本、切换共同祖先或刷新时，已是最新的分支无需重复下载整段历史。
    if cached:
        tips = _remote_heads(repo, tuple(f"refs/heads/{name}" for name in cached))
        branches = [name for name in branches if name not in cached or cached[name] != tips.get(name)]
        if not branches:
            return False
    refs = [f"refs/heads/{name}" for name in branches]
    env = _git_env(repo)

    def run(cwd: Path, *args: str) -> None:
        subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false",
             "-c", "core.fsmonitor=false", *args],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            check=True, timeout=FETCH_TIMEOUT,
        )

    fetch = ("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
             "--no-auto-maintenance", "--no-write-commit-graph", "--atomic")
    try:
        with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".compare-", ignore_cleanup_errors=True) as tmp:
            staging = Path(tmp)
            run(staging, "init", "--quiet", "--bare", "--template=")
            run(staging, *fetch, f"--depth={GIT_DEPTH}", "--", repo.git_url,
                *(f"+{ref}:{ref}" for ref in refs))
            # 网络阶段不读取快照配置。本地导入不加载凭据，不改 HEAD、索引或工作树。
            env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="file")
            run(dest, *fetch, "--update-shallow", "--refmap=", "--", str(staging),
                *(f"+refs/heads/{name}:refs/remotes/origin/{name}" for name in branches))
            return True
    except (OSError, subprocess.SubprocessError) as exc:
        raise RepositoryError("无法拉取对比分支，请刷新分支列表并检查网络和仓库访问权限。") from exc


def _clone(repo: Repository, dest: Path) -> str:
    """仅克隆时使用现有凭据。检出前检查大小，检出时禁用全局过滤器、子模块、钩子和软链。"""
    env = _git_env(repo)

    def run(cwd: Path, *args: str, output=subprocess.DEVNULL) -> bytes:
        result = subprocess.run(
            ["git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", *args],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
            check=True, timeout=FETCH_TIMEOUT,
        )
        return result.stdout or b""

    if repo.pull_request:
        # GitHub 的临时合并提交以目标分支为第一父提交。只写新建的临时快照，绝不向用户仓库 fetch。
        run(dest.parent, "init", "--quiet", "--template=", dest.name)
        run(dest, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", f"--depth={GIT_DEPTH}",
            "--", repo.git_url, f"refs/pull/{repo.pull_request}/merge")
        run(dest, "update-ref", "--no-deref", "HEAD", "FETCH_HEAD")
        run(dest, "rev-parse", "--verify", "HEAD^2")
    else:
        branch = ["--branch", repo.ref] if repo.ref else []
        run(dest.parent, "clone", "--quiet", "--no-checkout", "--template=", "--single-branch",
            f"--depth={GIT_DEPTH}", "--no-tags", "--no-recurse-submodules", *branch, "--", repo.git_url, dest.name)
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ALLOW_PROTOCOL="")
    revision = run(dest, "rev-parse", "--verify", "HEAD", output=subprocess.PIPE).strip().decode("ascii")
    total = 0
    with tempfile.TemporaryFile() as listing:
        run(dest, "ls-tree", "-rl", "HEAD", output=listing)
        listing.seek(0)
        for count, line in enumerate(listing, 1):
            if count > MAX_FILES:
                raise RepositoryError(f"仓库文件数超过上限（{MAX_FILES} 个）")
            raw_size = line.split(maxsplit=4)[3]
            if raw_size == b"-":  # 不递归拉取子模块
                continue
            size = int(raw_size)
            total += size
            if size > MAX_EXTRACTED_FILE_BYTES or total > MAX_EXTRACTED_TOTAL_BYTES:
                raise RepositoryError("仓库源码过大，请自行克隆后选择本地目录")
    if not total:
        raise RepositoryError("仓库中没有可分析的源码文件")
    run(dest, "-c", "core.symlinks=false", "checkout", "--quiet", "--force", "HEAD", "--", ".")
    return revision


def _download_zip(repo: Repository, dest: Path) -> str:
    """匿名请求平台的归档接口，不转发本机 Git 凭据，也不跟随重定向。"""
    deadline = time.monotonic() + FETCH_TIMEOUT
    digest = hashlib.sha256()
    try:
        with httpx.stream("GET", repo.archive_url, follow_redirects=False, timeout=30,
                          headers={"Accept-Encoding": "identity"}) as response:
            if response.status_code in (401, 403, 404):
                raise RepositoryError(
                    "Git 拉取失败，无法匿名下载 ZIP。请检查仓库地址和分支或标签，私有仓库请在运行 log-agent 的机器上配置 Git 凭据。"
                )
            response.raise_for_status()
            with dest.open("wb") as out:
                for chunk in response.iter_raw():
                    if time.monotonic() > deadline:
                        raise RepositoryError("下载源码 ZIP 超时，请稍后重试")
                    if out.tell() + len(chunk) > MAX_UPLOAD_BYTES:
                        raise RepositoryError(f"源码 ZIP 超过 {MAX_UPLOAD_BYTES // 1024**2} MB，请自行克隆后选择本地目录")
                    digest.update(chunk)
                    out.write(chunk)
    except httpx.HTTPError as exc:
        raise RepositoryError("Git 拉取和 ZIP 下载均失败，请检查网络和仓库访问权限，或选择本地目录") from exc
    return digest.hexdigest()


def _unpack(archive: Path, dest: Path) -> Path:
    dest.mkdir()
    try:
        files, *_ = _extract_into(
            archive, dest, archive_name="source.zip", keep_all=True, skip_dirs=frozenset({".git"}),
            max_files=MAX_FILES, max_members=MAX_FILES * 2, max_file_bytes=MAX_EXTRACTED_FILE_BYTES,
            max_total_bytes=MAX_EXTRACTED_TOTAL_BYTES,
        )
    except ArchiveError as exc:
        raise RepositoryError(f"无法导入源码 ZIP：{exc}") from exc
    if not files:
        raise RepositoryError("ZIP 中没有可分析的源码文件")
    # 两个平台的归档都在源码外包了一层「项目-版本」目录。
    children = list(dest.iterdir())
    return children[0] if len(children) == 1 and children[0].is_dir() else dest


def import_repository(value: str, *, root: Path | None = None) -> ImportedRepository:
    from .repository_cache import cache_root, publish

    repo = parse_repository(value)
    try:
        root = cache_root(root)
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        # 同一版本共用路径。分支推进时创建新快照，不能原地 pull 改写旧会话的证据。
        with tempfile.TemporaryDirectory(dir=root, prefix=".import-", ignore_cleanup_errors=True) as tmp:
            source = Path(tmp) / "repo"
            try:
                digest = _clone(repo, source)
                method = "git"
            except (OSError, subprocess.SubprocessError) as exc:
                if repo.pull_request:
                    raise RepositoryError("无法获取 GitHub PR 的临时合并提交，请确认 PR 已打开、无合并冲突且 Git 有读取权限。"
                                          "也可以在本地仓库对比两个分支。") from exc
                archive = Path(tmp) / "source.zip"
                digest = _download_zip(repo, archive)
                source = _unpack(archive, Path(tmp) / "unpacked")
                method = "zip"

            source.chmod(0o700)
            target = publish(root, source, repo, method, digest)
            return ImportedRepository(target, method)
    except (OSError, sqlite3.Error) as exc:
        raise RepositoryError("无法在本地保存仓库，请检查目录权限和可用空间") from exc
