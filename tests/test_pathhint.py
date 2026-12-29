"""模型拼错路径时，各工具要给出真实路径，且不能把"路径写错"说成"没有命中 / 没有改动"。"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from log_agent import gittools, scope, tools
from log_agent.render_tools import summarize_tool_output
from log_agent.tooloutput import ToolOutput

PKG = "src/main/java/com/shop/verification"
REAL = f"account-verification-service-impl/{PKG}/impl/VerificationServiceImpl.java"
WRONG = REAL.replace("-service-impl/", "-service/")
needs_git = pytest.mark.skipif(shutil.which("git") is None, reason="需要 git")


def _posix(out: ToolOutput) -> str:
    return str(out).replace("\\", "/")


def _write(root: Path, rel: str, text: str = "class A {}\n") -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root = tmp_path / "account-verification"
    for i in range(8):
        _write(root, f"account-verification-common/{PKG}/Common{i}.java")
    _write(root, f"account-verification-dao/{PKG}/dao/VerificationDao.java")
    _write(root, REAL, "class VerificationServiceImpl {}\n")
    _write(root, "account-verification-web/pom.xml", "<project/>\n")
    return root


def _git(root: Path, *args: str) -> None:
    env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull}
    subprocess.run(["git", "-C", str(root), "-c", "user.name=a", "-c", "user.email=a@b", *args],
                   check=True, capture_output=True, env=env)


@pytest.fixture
def git_repo(repo: Path) -> Path:
    _git(repo, "init", "-q", "-b", "main")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", "init")
    _write(repo, "account-verification-web/pom.xml", "<project></project>\n")
    _git(repo, "commit", "-q", "-am", "pom")
    return repo


@pytest.mark.parametrize("path", [WRONG, WRONG.replace("/", "\\")])
def test_read_code_file_suggests_real_module(repo: Path, path: str) -> None:
    out = tools.read_code_file(str(repo), path)
    assert out.status == "error" and "文件不存在" in out and REAL in _posix(out)
    # 展示层的一行摘要不带多行线索
    assert "\n" not in out.meta["message"]
    suggested = next(line.strip() for line in out.splitlines() if "VerificationServiceImpl" in line and line[0] == " ")
    assert tools.read_code_file(str(repo), suggested).status == "ok"


def test_same_name_candidates_are_ranked_and_capped(tmp_path: Path) -> None:
    for i in range(8):
        _write(tmp_path, f"m{i}/other/Config.java")
    _write(tmp_path, "user-business-service/manager/Config.java")
    lines = _posix(tools.read_code_file(str(tmp_path), "user-business/manager/Config.java")).splitlines()
    candidates = [line.strip() for line in lines if line.endswith("Config.java") and line.startswith("  ")]
    assert candidates[0] == "user-business-service/manager/Config.java" and len(candidates) == 5
    assert any("共 9 个" in line for line in lines)


def test_read_code_file_suggests_similar_name_and_extension(repo: Path) -> None:
    assert REAL in _posix(tools.read_code_file(str(repo), "VerificationServicesImpl.java"))
    assert REAL in _posix(tools.read_code_file(str(repo), "impl/VerificationServiceImpl.kt"))


def test_read_code_file_reports_broken_level_without_candidates(repo: Path) -> None:
    out = tools.read_code_file(str(repo), "account-verification-service/Zzz.java")
    assert "根目录 下没有 account-verification-service" in out and "account-verification-service-impl/" in out


def test_directory_is_not_reported_as_missing(repo: Path) -> None:
    out = tools.read_code_file(str(repo), "account-verification-web")
    assert out.status == "error" and "这是目录" in out


def test_truncated_listing_still_shows_every_module(repo: Path) -> None:
    out = tools.list_code_files(str(repo), max_files=3)
    assert "account-verification-common/ 8" in out and "account-verification-service-impl/ 1" in out
    assert "目录分布" not in tools.list_code_files(str(repo))


@pytest.mark.parametrize("use_rg", [False, True])
def test_grep_with_wrong_glob_is_not_reported_as_no_match(repo: Path, monkeypatch: pytest.MonkeyPatch, use_rg: bool) -> None:
    if use_rg and not shutil.which("rg"):
        pytest.skip("ripgrep 未安装")
    if not use_rg:
        monkeypatch.setenv("LOG_AGENT_NO_RG", "1")
    out = tools.grep_code(str(repo), "VerificationServiceImpl", path_glob="account-verification-service/*.java")
    assert out.meta["kind"] == "no_path" and "等于没有搜索" in out and "account-verification-service-impl/" in out
    # 过滤条件有效、只是没有命中时，仍是普通的无命中
    assert tools.grep_code(str(repo), "absent_symbol", path_glob="*.java").meta["kind"] == "no_match"


def test_glob_pointing_at_directory_explains_the_syntax(repo: Path) -> None:
    out = tools.list_code_files(str(repo), "account-verification-dao/")
    assert out.meta["kind"] == "no_path" and "`account-verification-dao/*`" in out
    assert tools.list_code_files(str(repo), "account-verification-dao/*").status == "ok"
    dotted = tools.list_code_files(str(repo), f"./{REAL}")
    assert "是目录" not in dotted and REAL in _posix(dotted)


GLOB_TREE = ["Root.java", "src/A.java", "src/a/B.java", "src/a/b/C.java", "src/a/b/note.py", "lib/src/D.java", "mysrc/E.java"]
DOUBLE_STAR = {
    "**/*.java": {"Root.java", "src/A.java", "src/a/B.java", "src/a/b/C.java", "lib/src/D.java", "mysrc/E.java"},
    "src/**/*.java": {"src/A.java", "src/a/B.java", "src/a/b/C.java"},
    "src/**/b/**/*.java": {"src/a/b/C.java"},
    "src/**/**/A.java": {"src/A.java"},
    "**/src/**/*.java": {"src/A.java", "src/a/B.java", "src/a/b/C.java", "lib/src/D.java"},
    "src/**": {"src/A.java", "src/a/B.java", "src/a/b/C.java", "src/a/b/note.py"},
    "./src/**/*.java": {"src/A.java", "src/a/B.java", "src/a/b/C.java"},
    "././**/src/./**/D.java": {"lib/src/D.java"},
}


@pytest.fixture
def glob_repo(tmp_path: Path) -> Path:
    for rel in GLOB_TREE:
        _write(tmp_path, rel)
    return tmp_path


@pytest.mark.parametrize("pattern", DOUBLE_STAR)
@pytest.mark.parametrize("use_rg", [False, True])
def test_double_star_also_matches_zero_directories(
    glob_repo: Path, monkeypatch: pytest.MonkeyPatch, pattern: str, use_rg: bool
) -> None:
    if use_rg and not shutil.which("rg"):
        pytest.skip("ripgrep 未安装")
    if not use_rg:
        monkeypatch.setenv("LOG_AGENT_NO_RG", "1")
    expected = DOUBLE_STAR[pattern]
    for written in (pattern, pattern.replace("/", "\\")):
        assert set(_posix(tools.list_code_files(str(glob_repo), written)).splitlines()) == expected
        hits = _posix(tools.grep_code(str(glob_repo), "class A", path_glob=written)).splitlines()
        assert {line.split(":", 1)[0] for line in hits} == expected


@needs_git
@pytest.mark.parametrize("pattern", DOUBLE_STAR)
def test_double_star_agrees_with_git(glob_repo: Path, pattern: str) -> None:
    _git(glob_repo, "init", "-q", "-b", "main")
    _git(glob_repo, "add", "-A")
    listed = subprocess.run(["git", "-C", str(glob_repo), "ls-files", "--", f":(glob){pattern}"],
                            check=True, capture_output=True, text=True).stdout
    assert set(listed.splitlines()) == DOUBLE_STAR[pattern]


def test_single_star_still_includes_subdirectories(glob_repo: Path) -> None:
    out = _posix(tools.list_code_files(str(glob_repo), "src/*.java"))
    assert set(out.splitlines()) == {"src/A.java", "src/a/B.java", "src/a/b/C.java"}


@pytest.mark.parametrize("pattern", ["./src/*.java", ".\\src\\*.java", "src/./*.java"])
def test_current_dir_prefix_is_ignored(glob_repo: Path, pattern: str) -> None:
    plain = tools.list_code_files(str(glob_repo), "src/*.java")
    assert plain.status == "ok" and tools.list_code_files(str(glob_repo), pattern) == plain
    assert tools.grep_code(str(glob_repo), "class", path_glob=pattern) == tools.grep_code(
        str(glob_repo), "class", path_glob="src/*.java")


@pytest.mark.parametrize("pattern", ["../src/*.java", ".src/*.java"])
def test_other_leading_dots_are_kept(glob_repo: Path, pattern: str) -> None:
    assert tools.list_code_files(str(glob_repo), pattern).meta["kind"] == "no_path"


def test_many_double_stars_stay_bounded(glob_repo: Path) -> None:
    assert tools.list_code_files(str(glob_repo), "src/" + "**/x/" * 40 + "*.java").meta["kind"] == "no_path"


def test_missing_code_dir_lists_siblings_only_inside_scope(repo: Path) -> None:
    _write(repo.parent / "private-project", "a.py")
    scope.set_scope([], [str(repo)])
    wrong = str(repo / "account-verification-service")
    for out in (tools.list_code_files(wrong), tools.grep_code(wrong, "x"), tools.read_code_file(wrong, "a.java"),
                gittools.recent_changes(wrong)):
        assert out.status == "error" and "account-verification-service-impl/" in out
    gone = repo.parent / "gone"
    scope.set_scope([], [str(gone)])
    assert "private-project" not in tools.list_code_files(str(gone))


@needs_git
def test_blame_suggests_real_path(git_repo: Path) -> None:
    out = gittools.blame_lines(str(git_repo), WRONG, 1)
    assert out.status == "error" and REAL in out


@needs_git
def test_history_tools_flag_unknown_path(git_repo: Path) -> None:
    root = str(git_repo)
    for out in (gittools.recent_changes(root, path=WRONG), gittools.show_commit(root, "HEAD", path=WRONG),
                gittools.diff_refs(root, "HEAD~1", path=WRONG)):
        assert out.meta["kind"] == "no_path" and "从未出现过" in out and REAL in out
    globbed = gittools.recent_changes(root, path="account-verification-service/**/*.java")
    assert globbed.meta["kind"] == "no_path" and "account-verification-service-impl/" in globbed


@needs_git
def test_history_tools_keep_plain_answer_for_valid_paths(git_repo: Path) -> None:
    root = str(git_repo)
    assert gittools.recent_changes(root, since="2099-01-01", path=REAL).meta["kind"] == "no_commits"
    assert gittools.show_commit(root, "HEAD", path=REAL).meta["kind"] == "empty_diff"
    assert gittools.diff_refs(root, "HEAD~1", path=REAL).meta["kind"] == "empty_diff"
    # 已删除的文件、未提交的新文件都不是写错
    _git(git_repo, "rm", "-q", REAL)
    _git(git_repo, "commit", "-q", "-m", "drop")
    assert gittools.recent_changes(root, since="2099-01-01", path=REAL).meta["kind"] == "no_commits"
    _write(git_repo, "brand/New.java")
    assert gittools.recent_changes(root, path="brand/New.java").meta["kind"] == "no_commits"


def test_summary_stays_on_one_line(repo: Path) -> None:
    out = tools.list_code_files(str(repo), "nope/*.java")

    class Message:
        content, artifact, status = str(out), out.artifact, "success"

    assert summarize_tool_output("list_code_files", Message()) == ("路径不存在", False)
