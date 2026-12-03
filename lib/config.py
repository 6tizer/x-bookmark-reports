"""Configuration management for Twitter Bookmark Reports."""

from __future__ import annotations

import logging
import os
import subprocess
from pathlib import Path

from dotenv import load_dotenv

from lib.net_profile import resolve_proxy

# Project root directory
PROJECT_ROOT = Path(__file__).parent.parent

# Load .env file from project root
ENV_PATH = PROJECT_ROOT / ".env"
load_dotenv(ENV_PATH)


def _get_gh_username() -> str:
    """Get current GitHub username via gh CLI."""
    try:
        result = subprocess.run(
            ["gh", "api", "user", "--jq", ".login"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (subprocess.SubprocessError, FileNotFoundError, OSError):
        pass
    return "unknown"


def _require_env(key: str, default: str | None = None) -> str:
    """Get required env var or raise ValueError."""
    value = __import__("os").getenv(key, default)
    if value is None or value == "":
        raise ValueError(
            f"Missing required environment variable: {key}. "
            f"Please set it in {ENV_PATH}"
        )
    return value


def _optional_env(key: str, default: str) -> str:
    """Get optional env var with default value."""
    value = __import__("os").getenv(key)
    if value is None or value == "":
        return default
    return value


_gh_username_cache: str | None = None


def get_gh_username() -> str:
    """Get GitHub username with lazy evaluation and caching."""
    global _gh_username_cache
    if _gh_username_cache is None:
        _gh_username_cache = _get_gh_username()
    return _gh_username_cache


# Twitter Auth API (original from .env.twitter; optional for Python reports)
API_KEY = _optional_env("API_KEY", "")
# 代理以 cache/network_profile.json 为准（直连时为空串），.env 的 PROXY 仅在没有网络档案时兜底；
# 回写 os.environ，让直接读 os.getenv("PROXY") 的模块（cf_browser_client 等）与此保持一致
PROXY = resolve_proxy(_optional_env("PROXY", ""))
os.environ["PROXY"] = PROXY

# TwitterAPI.io API Configuration
TWITTER_API_IO_KEY = _require_env("TWITTER_API_IO_KEY")
TWITTER_API_BASE_URL = _optional_env(
    "TWITTER_API_BASE_URL",
    "https://api.twitterapi.io"
)

# GitHub Configuration (optional metadata; GitHubClient resolves owner/repo from URLs)
GITHUB_OWNER = _optional_env("GITHUB_OWNER", "")
GITHUB_REPO = _optional_env("GITHUB_REPO", "")
GITHUB_BRANCH = _optional_env("GITHUB_BRANCH", "main")

# URL Type Routing Rules
URL_PATTERNS: list[tuple[str, list[str]]] = [
    ("article", ["x.com/i/articles/", "twitter.com/i/articles/"]),
    ("quoted", ["x.com/*/status/", "twitter.com/*/status/"]),
    ("github", ["github.com/", "github.com/*/pull/", "github.com/*/issues/"]),
    ("external", []),
]

# Cache Configuration (in seconds)
CACHE_TTL: dict[str, int] = {
    "article": 7 * 24 * 3600,
    "quoted": 3 * 24 * 3600,
    "github": 12 * 3600,
    "external": 24 * 3600,
}
CACHE_DIR = PROJECT_ROOT / "cache"

# 产品时区（面向用户的日期一律按此时区展示；详见 lib/tz.py）
from lib.tz import APP_TIMEZONE, LOCAL_TZ  # noqa: E402,F401  re-export 方便统一从 config 取

# Report Configuration
REPORT: dict[str, str] = {
    "title": "Twitter Bookmark Report",
    "author": "",
    "date_format": "%Y-%m-%d",
}

# External Service Configuration
FXTWITTER_BASE_URL = "https://api.fxtwitter.com"
FXTWITTER_FIELDS = [
    "text",
    "author",
    "media",
    "created_at",
    "like_count",
    "quote_count",
    "reply_count",
    "repost_count",
]

# Request Retry Configuration
REQUEST_MAX_RETRIES = 3
REQUEST_BACKOFF_FACTOR = 1.5
REQUEST_TIMEOUT = 30

# Logging Configuration
LOG_LEVEL = "INFO"
LOG_FORMAT = "%(asctime)s [%(levelname)s] %(name)s: %(message)s"
LOG_FILE = str(PROJECT_ROOT / "data/run.log")


def route_url(url: str) -> str:
    """
    Route URL to appropriate client based on pattern matching.

    Args:
        url: The URL to route.

    Returns:
        Client name: "article", "quoted", "github", or "external".

    >>> route_url("https://x.com/i/articles/123")
    'article'
    >>> route_url("https://twitter.com/i/articles/456")
    'article'
    >>> route_url("https://x.com/elonmusk/status/456")
    'quoted'
    >>> route_url("https://github.com/facebook/react/pull/123")
    'github'
    >>> route_url("https://github.com/microsoft/vscode/issues/789")
    'github'
    >>> route_url("https://example.com/some-page")
    'external'
    """
    url_lower = url.lower()

    if "/i/articles/" in url_lower:
        return "article"
    if "/status/" in url_lower:
        return "quoted"
    if "github.com/" in url_lower:
        return "github"

    return "external"


def get_config() -> dict[str, dict[str, str | int]]:
    """
    Get all configuration grouped by category.

    Returns:
        Dict with keys: twitter_api, github, cache, report, request, logging
    """
    return {
        "twitter_api": {
            "api_key": TWITTER_API_IO_KEY,
            "base_url": TWITTER_API_BASE_URL,
        },
        "github": {
            "owner": GITHUB_OWNER,
            "repo": GITHUB_REPO,
            "branch": GITHUB_BRANCH,
        },
        "cache": {
            "ttl": CACHE_TTL,
            "dir": str(CACHE_DIR),
        },
        "report": {
            **REPORT,
            "author": get_gh_username(),
        },
        "fxtwitter": {
            "base_url": FXTWITTER_BASE_URL,
            "fields": FXTWITTER_FIELDS,
        },
        "request": {
            "max_retries": REQUEST_MAX_RETRIES,
            "backoff_factor": REQUEST_BACKOFF_FACTOR,
            "timeout": REQUEST_TIMEOUT,
        },
        "logging": {
            "level": LOG_LEVEL,
            "format": LOG_FORMAT,
            "file": LOG_FILE,
        },
        "url_routing": {
            "patterns": URL_PATTERNS,
        },
    }


# ---------------------------------------------------------------------------
# Article Pipeline Configuration (LLM / Search / Output dirs)
# ---------------------------------------------------------------------------

# DeepSeek — article rewrite (OpenAI-compatible)
DEEPSEEK_API_KEY = _optional_env("DEEPSEEK_API_KEY", "")
DEEPSEEK_BASE_URL = _optional_env("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1")
# deepseek-flash 跟随 DeepSeek 当前 Flash 版本；旧名 deepseek-v4-flash 已退役，官方只是暂时转发
DEEPSEEK_MODEL = _optional_env("DEEPSEEK_MODEL", "deepseek-flash")

# x.ai — research search (OpenAI Responses API + web_search / x_search)
XAI_API_KEY = _optional_env("XAI_API_KEY", "")
XAI_BASE_URL = _optional_env("XAI_BASE_URL", "https://api.x.ai/v1")
XAI_MODEL = _optional_env("XAI_MODEL", "grok-4.3")

# Exa — 可选补充搜索（REST /search 端点；exa-research 模型已退役，不再走 chat.completions）
EXA_API_KEY = _optional_env("EXA_API_KEY", "")
EXA_BASE_URL = _optional_env("EXA_BASE_URL", "https://api.exa.ai")

# SearXNG — 主力搜索（自托管实例，无需 key；空 = 未配置，跳过主路走 Firecrawl 备路）
SEARXNG_BASE_URL = _optional_env("SEARXNG_BASE_URL", "")

# Firecrawl — 备用搜索（SearXNG 失败或 0 结果时启用；无 key 也可 Keyless 调用）
FIRECRAWL_API_KEY = _optional_env("FIRECRAWL_API_KEY", "")
FIRECRAWL_BASE_URL = _optional_env("FIRECRAWL_BASE_URL", "https://api.firecrawl.dev/v2")
# Firecrawl 单进程调用预算：防止大批量任务把整月额度烧穿（免费版仅 500 credits）
# 达到预算后本进程内不再调用 Firecrawl（B-SEARXNG-SINGLE-ENGINE 事故防线）
try:
    FIRECRAWL_MAX_CALLS_PER_RUN = int(_optional_env("FIRECRAWL_MAX_CALLS_PER_RUN", "50"))
except ValueError:
    FIRECRAWL_MAX_CALLS_PER_RUN = 50


def _resolve_cf_browser_token() -> str:
    """读取 Cloudflare Browser Run API Token：优先环境变量，回退本地 0600 缓存文件（避免直接改动 .env）。"""
    env_tok = _optional_env("CF_BROWSER_API_TOKEN", "").strip()
    if env_tok:
        return env_tok
    token_file = CACHE_DIR / ".cf_browser_token"
    try:
        if token_file.exists():
            return token_file.read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return ""


def _resolve_cf_account_id() -> str:
    """读取 Cloudflare Account ID：优先环境变量，回退本地 0600 缓存文件（避免仓库硬编码个人账号 ID）。"""
    env_id = _optional_env("CF_ACCOUNT_ID", "").strip()
    if env_id:
        return env_id
    id_file = CACHE_DIR / ".cf_account_id"
    try:
        if id_file.exists():
            return id_file.read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return ""


def _resolve_reconcile_default(field: str, fallback: str = "") -> str:
    """读取官方书签对账的本地默认参数（存放在 gitignore 的 cache/.official_reconcile_defaults.json）。"""
    cfg_file = CACHE_DIR / ".official_reconcile_defaults.json"
    try:
        if cfg_file.exists():
            import json as _json

            data = _json.loads(cfg_file.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get(field):
                return str(data[field]).strip()
    except Exception:
        pass
    return fallback


# Cloudflare Browser Run — 无头浏览器渲染提取 Markdown（Step 2 外链兜底）
CF_ACCOUNT_ID = _resolve_cf_account_id()
CF_BROWSER_API_TOKEN = _resolve_cf_browser_token()
CF_BROWSER_ENABLED = _optional_env("CF_BROWSER_ENABLED", "1").strip().lower() not in (
    "0",
    "false",
    "no",
)
CF_BROWSER_API_PATH = _optional_env("CF_BROWSER_API_PATH", "browser-rendering")
try:
    CF_BROWSER_MAX_CALLS_PER_RUN = int(
        _optional_env("CF_BROWSER_MAX_CALLS_PER_RUN", "20")
    )
except ValueError:
    CF_BROWSER_MAX_CALLS_PER_RUN = 20
try:
    # 默认每日安全预算 480,000ms（8 分钟），为免费层 10 分钟/天留出 2 分钟余量
    CF_BROWSER_DAILY_MS_BUDGET = int(
        _optional_env("CF_BROWSER_DAILY_MS_BUDGET", "480000")
    )
except ValueError:
    CF_BROWSER_DAILY_MS_BUDGET = 480000

# 成品文章最短正文字符数门槛（rewrite 写盘前校验与 upload_to_notion 共用）
try:
    ARTICLE_MIN_BODY_CHARS = int(_optional_env("ARTICLE_MIN_BODY_CHARS", "300"))
except ValueError:
    ARTICLE_MIN_BODY_CHARS = 300

# X 官方 bookmarks 对账（探测 rettiwt 漏抓；默认关闭，避免官方 API 按条计费）
# 成本口径：Owned Reads $0.001/条（24h UTC 去重），非 Owned Reads $0.005/条
# 禁止加 expansions（User/Media 会当额外资源计费）
OFFICIAL_RECONCILE_ENABLED = (
    _optional_env("OFFICIAL_RECONCILE_ENABLED", "0").strip() == "1"
)
try:
    OFFICIAL_RECONCILE_MAX_RESULTS = int(
        _optional_env("OFFICIAL_RECONCILE_MAX_RESULTS", "50")
    )
except ValueError:
    OFFICIAL_RECONCILE_MAX_RESULTS = 50
try:
    OFFICIAL_RECONCILE_MAX_PAGES = int(
        _optional_env("OFFICIAL_RECONCILE_MAX_PAGES", "1")
    )
except ValueError:
    OFFICIAL_RECONCILE_MAX_PAGES = 1
OFFICIAL_RECONCILE_USER_ID = _optional_env(
    "OFFICIAL_RECONCILE_USER_ID", _resolve_reconcile_default("user_id", "")
)
OFFICIAL_RECONCILE_XURL_APP = _optional_env(
    "OFFICIAL_RECONCILE_XURL_APP", _resolve_reconcile_default("xurl_app", "default")
)
OFFICIAL_RECONCILE_XURL_USER = _optional_env(
    "OFFICIAL_RECONCILE_XURL_USER", _resolve_reconcile_default("xurl_user", "")
)

# Article pipeline output directories
ARTICLE_FINAL_DIR = PROJECT_ROOT / _optional_env("ARTICLE_FINAL_DIR", "output/article-final")
ARTICLE_RESEARCH_DIR = PROJECT_ROOT / "output/article-research"
ARTICLE_PIPELINE_STATE = PROJECT_ROOT / "output" / ".article-pipeline-state.json"
