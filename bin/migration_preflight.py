#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""迁移前后的状态核对（把流水线搬到另一台机器时用）。

为什么需要它：流水线靠 output/ 下的三个状态文件判断「哪些书签已经处理过」。
状态文件没搬全或搬坏了，新机器会把几千条书签当成新的重新生成、重新成文，
白白烧掉各家 API 额度（2026-08-11 就出过一次 942 篇重跑 19.5 小时的事故）。
所以切换之前必须确认新机器上的数字和旧机器完全一致。

用法：
    # 旧机器：停掉定时任务后生成快照（快照写在 output/ 下，会跟着数据一起拷走）
    python3 bin/migration_preflight.py --snapshot

    # 新机器：数据拷完后核对；数字一致且环境就绪才返回 0
    python3 bin/migration_preflight.py --verify output/.migration-snapshot.json

    # 任意机器：只看当前数字和环境检查结果
    python3 bin/migration_preflight.py

只读脚本：除了 --snapshot 会写一个快照文件，不修改任何数据，也不访问网络。
只依赖标准库，兼容 Python 3.9。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = REPO_ROOT / "output"
DEFAULT_SNAPSHOT = OUTPUT_DIR / ".migration-snapshot.json"

# 必须完全一致的数字：任何一项对不上都可能触发大规模重跑或漏传
STRICT_KEYS = [
    "bookmarks_total",
    "bookmarks_unique",
    "deep_completed_ids",
    "drafts_top",
    "drafts_archive",
    "article_states",
    "article_final_files",
    "notion_finished_uploaded",
]
# 只做提示、不影响结论的数字（缓存类，缺了只是慢一点）
INFO_KEYS = ["article_research_files", "tco_map_entries"]

LABELS = {
    "bookmarks_total": "书签总条数",
    "bookmarks_unique": "书签去重后条数",
    "deep_completed_ids": "已生成深度报告的书签数（.deep-run-state.json）",
    "drafts_top": "output/ 顶层深度草稿数（按书签 ID 去重）",
    "drafts_archive": "output/归档/ 深度草稿数（按书签 ID 去重）",
    "article_states": "成品管线各状态篇数（.article-pipeline-state.json）",
    "article_final_files": "成品文章文件数（output/article-final/）",
    "notion_finished_uploaded": "已上传 Notion 的成品数（.notion-finished-state.json）",
    "article_research_files": "研究结果文件数（output/article-research/）",
    "tco_map_entries": "短链解包缓存条数（cache/tco_map.json）",
}

_DRAFT_ID_RE = re.compile(r"bookmark-deep-(\d+)")


def _read_env_value(name: str) -> Optional[str]:
    """从仓库根的 .env 里取一个变量的值（去掉引号）；没有则返回 None。"""
    env_path = REPO_ROOT / ".env"
    if not env_path.exists():
        return None
    value = None
    for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"^\s*%s\s*=\s*(.*?)\s*$" % re.escape(name), line)
        if m:
            value = m.group(1).strip().strip("\"'")
    return value


def _bookmarks_path() -> Path:
    """与 lib/coordinator.py 相同的解析顺序：BOOKMARKS_PATH → ../twitter_data/bookmarks.json。"""
    env_val = os.getenv("BOOKMARKS_PATH", "").strip() or (_read_env_value("BOOKMARKS_PATH") or "")
    if env_val:
        p = Path(env_val)
        return p if p.is_absolute() else (REPO_ROOT / p).resolve()
    return (REPO_ROOT / ".." / "twitter_data" / "bookmarks.json").resolve()


def _load_json(path: Path) -> Any:
    with path.open(encoding="utf-8") as f:
        return json.load(f)


def _draft_ids(directory: Path, recursive: bool) -> int:
    """数一个目录下深度草稿对应的书签 ID 个数（同一书签多份草稿只算一个）。"""
    if not directory.exists():
        return 0
    ids = set()
    files = directory.rglob("bookmark-deep-*.md") if recursive else directory.glob("bookmark-deep-*.md")
    for f in files:
        m = _DRAFT_ID_RE.search(f.name)
        if m:
            ids.add(m.group(1))
    return len(ids)


def collect_counts() -> Tuple[Dict[str, Any], List[str]]:
    """读取当前机器上的各项数字。返回 (数字, 读取过程中遇到的问题)。"""
    counts: Dict[str, Any] = {}
    problems: List[str] = []

    bm_path = _bookmarks_path()
    try:
        bookmarks = _load_json(bm_path)
        ids = [b.get("id") for b in bookmarks if isinstance(b, dict)]
        counts["bookmarks_total"] = len(bookmarks)
        counts["bookmarks_unique"] = len(set(ids))
    except Exception as exc:  # 文件缺失或 JSON 损坏都算问题
        problems.append("读不了书签文件 %s：%s" % (bm_path, exc))

    try:
        deep = _load_json(OUTPUT_DIR / ".deep-run-state.json")
        counts["deep_completed_ids"] = len(deep.get("completed_ids") or [])
    except Exception as exc:
        problems.append("读不了 output/.deep-run-state.json：%s" % exc)

    counts["drafts_top"] = _draft_ids(OUTPUT_DIR, recursive=False)
    counts["drafts_archive"] = _draft_ids(OUTPUT_DIR / "归档", recursive=True)

    try:
        state = _load_json(OUTPUT_DIR / ".article-pipeline-state.json")
        articles = state.get("articles") or {}
        by_status: Dict[str, int] = {}
        for entry in articles.values():
            status = str(entry.get("status") or "unknown") if isinstance(entry, dict) else "unknown"
            by_status[status] = by_status.get(status, 0) + 1
        counts["article_states"] = dict(sorted(by_status.items()))
    except Exception as exc:
        problems.append("读不了 output/.article-pipeline-state.json：%s" % exc)

    final_dir = OUTPUT_DIR / "article-final"
    counts["article_final_files"] = len(list(final_dir.glob("*.md"))) if final_dir.exists() else 0
    research_dir = OUTPUT_DIR / "article-research"
    counts["article_research_files"] = len(list(research_dir.glob("*.json"))) if research_dir.exists() else 0

    try:
        notion = _load_json(OUTPUT_DIR / ".notion-finished-state.json")
        counts["notion_finished_uploaded"] = len(notion.get("uploaded") or [])
    except Exception as exc:
        problems.append("读不了 output/.notion-finished-state.json：%s" % exc)

    tco_path = REPO_ROOT / "cache" / "tco_map.json"
    if tco_path.exists():
        try:
            counts["tco_map_entries"] = len(_load_json(tco_path))
        except Exception:
            counts["tco_map_entries"] = None
    return counts, problems


def check_environment() -> Tuple[List[str], List[str]]:
    """检查这台机器能不能跑流水线。返回 (必须解决的问题, 提醒)。"""
    errors: List[str] = []
    warnings: List[str] = []

    for cmd in ("bash", "jq", "node"):
        if not shutil.which(cmd):
            errors.append("缺少命令：%s" % cmd)

    rettiwt = Path.home() / ".local" / "bin" / "rettiwt"
    if not rettiwt.exists():
        errors.append(
            "缺少 %s（同步脚本写死用这个路径）。安装：npm install -g --prefix \"$HOME/.local\" rettiwt-api" % rettiwt
        )

    # 成文与上传用仓库虚拟环境；auto_run.sh 在系统 python 缺依赖时也会改用它
    venv_py = REPO_ROOT / ".venv" / "bin" / "python3"
    if not venv_py.exists():
        errors.append("缺少虚拟环境 %s。创建：python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" % venv_py)
    missing = [m for m in ("requests", "dotenv", "openai") if importlib.util.find_spec(m) is None]
    if missing:
        warnings.append(
            "当前解释器（%s）缺少模块 %s；请用 .venv/bin/python3 运行本脚本再确认一次" % (sys.executable, "、".join(missing))
        )

    for rel, hint in (
        (".env", "从旧机器拷贝"),
        ("../.env.twitter", "从旧机器拷贝，内含 X 登录凭据"),
        ("../sync_bookmarks.sh", "在上层仓库里，需要一起拷贝"),
    ):
        if not (REPO_ROOT / rel).resolve().exists():
            errors.append("缺少文件 %s（%s）" % (rel, hint))

    # .env 里写死的绝对路径在换机器后大多不存在，逐个提示
    for name in ("BOOKMARKS_PATH", "ARTICLES_DIR", "DATA_PATH"):
        value = _read_env_value(name)
        if value and os.path.isabs(value) and not Path(value).exists():
            warnings.append(".env 的 %s 指向不存在的绝对路径（%s），请改成本机路径或相对路径" % (name, value))

    proxy = _read_env_value("PROXY")
    if proxy and sys.platform.startswith("linux"):
        warnings.append(".env 里配置了 PROXY（%s）。服务器能直连时可以留空；不改也行，流水线会自动检测并改用直连" % proxy)

    if sys.platform.startswith("linux") and not shutil.which("systemctl"):
        warnings.append("找不到 systemctl，无法用 systemd 定时器（deploy/install_systemd.sh 也跑不了）")

    # 精简系统可能没装根证书：所有 HTTPS 请求都会校验失败，网络检测会把它报成「网络不可用」
    try:
        import ssl

        if ssl.create_default_context().cert_store_stats().get("x509_ca", 0) == 0:
            errors.append("系统没有可用的 CA 根证书，HTTPS 请求会全部失败。Debian / Ubuntu：apt install ca-certificates")
    except Exception:
        pass  # 取不到证书库信息时不下结论，交给后面的真实联网检测
    return errors, warnings


def _fmt(value: Any) -> str:
    if isinstance(value, dict):
        return "、".join("%s %s" % (k, v) for k, v in value.items()) or "（空）"
    return "（读不到）" if value is None else str(value)


def print_counts(counts: Dict[str, Any]) -> None:
    for key in STRICT_KEYS + INFO_KEYS:
        if key in counts:
            print("  %-12s %s" % (_fmt(counts[key]), LABELS[key]))


def main() -> int:
    parser = argparse.ArgumentParser(description="迁移前后的状态核对（只读）")
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--snapshot",
        nargs="?",
        const=str(DEFAULT_SNAPSHOT),
        metavar="FILE",
        help="把当前数字写成快照（默认 output/.migration-snapshot.json）",
    )
    group.add_argument("--verify", metavar="FILE", help="对照快照核对当前数字，并检查运行环境")
    args = parser.parse_args()

    counts, problems = collect_counts()
    print("当前数字（仓库：%s）" % REPO_ROOT)
    print_counts(counts)
    for p in problems:
        print("  [问题] %s" % p)

    if args.snapshot:
        if problems:
            print("\n有状态文件读不出来，不生成快照。")
            return 1
        snapshot_path = Path(args.snapshot)
        snapshot_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {"created_at": datetime.now(timezone.utc).isoformat(), "counts": counts}
        snapshot_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("\n快照已写入 %s" % snapshot_path)
        print("注意：生成快照之后旧机器不要再跑流水线，否则数字会变。")
        return 0

    errors, warnings = check_environment()
    mismatches: List[str] = []
    if args.verify:
        try:
            expected = _load_json(Path(args.verify)).get("counts") or {}
        except Exception as exc:
            print("\n读不了快照 %s：%s" % (args.verify, exc))
            return 1
        print("\n对照快照 %s：" % args.verify)
        for key in STRICT_KEYS:
            want, got = expected.get(key), counts.get(key)
            if want == got:
                print("  一致    %s" % LABELS[key])
            else:
                mismatches.append(key)
                print("  不一致  %s：快照 %s，当前 %s" % (LABELS[key], _fmt(want), _fmt(got)))
        for key in INFO_KEYS:
            want, got = expected.get(key), counts.get(key)
            if want != got:
                print("  提示    %s：快照 %s，当前 %s（缓存类，不影响结论）" % (LABELS[key], _fmt(want), _fmt(got)))

    print("\n运行环境：")
    for e in errors:
        print("  [必须解决] %s" % e)
    for w in warnings:
        print("  [提醒] %s" % w)
    if not errors and not warnings:
        print("  没有发现问题")

    failed = bool(problems or errors or mismatches)
    if args.verify:
        print("\n结论：%s" % ("不能切换，先解决上面的问题" if failed else "数字一致、环境就绪，可以启用定时器"))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
