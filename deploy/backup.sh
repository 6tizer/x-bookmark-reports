#!/bin/bash
#
# 每日备份：把运行数据备份到 restic 仓库（Linux 服务器部署用，由 x-bookmark-reports-backup.timer 触发）。
#
# 备份内容:
#   - <base>/twitter_data/、<base>/.env.twitter、<base>/sync_bookmarks.sh
#   - output/（深度报告、成品文章、状态文件）、logs/、.env、cache/ 下的令牌文件
#   - systemd 用户级单元文件
#   - 暂存目录：校验过的状态文件副本、Dashboard 数据库的一致性副本、清单 MANIFEST.json
# 不备份: cache/ 的其余内容（可重新生成）、.venv、node_modules、.next、代码（在 Git 里）
#
# 配置文件（不入仓库，权限 0600），默认 ~/.config/xbr-backup/env，可用 XBR_BACKUP_CONFIG 指定:
#   RESTIC_REPOSITORY=<仓库地址>
#   RESTIC_PASSWORD_FILE=<仓库密码文件>
#   BACKUP_LOCK_WAIT_SECONDS=1800      # 可选：流水线正在跑时最多等多久，超时则本次跳过
#
# 用法:
#   bash deploy/backup.sh             # 备份一次
#   bash deploy/backup.sh --dry-run   # 演练：照常暂存与校验，restic 以 --dry-run 运行，不上传、不写状态文件
#
# 结果写入 output/backup_state.json，Dashboard 健康检查据此判断「超过 48 小时没有成功备份」。
# 密钥文件也在备份范围内：restic 在本机加密后才上传，仓库密码务必在机外另存一份。
# 恢复步骤见 README「Linux 服务器部署」一节。
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="$(cd "$REPO_DIR/.." && pwd)"
CONFIG_FILE="${XBR_BACKUP_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/xbr-backup/env}"
STAGING_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/xbr-backup/staging"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
STATE_FILE="$REPO_DIR/output/backup_state.json"
LOCK_DIR="$REPO_DIR/output/auto_run.lock"

DRY_RUN=false
case "${1:-}" in
    "") ;;
    --dry-run) DRY_RUN=true ;;
    -h|--help)
        # 打印文件头的用法说明：从第 2 行起连续的注释行，去掉开头的 "# "
        awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
        exit 0
        ;;
    *) echo "错误: 不认识的参数 $1（用 --help 查看用法）"; exit 2 ;;
esac

# 流水线统一用仓库虚拟环境的 python；这里只用标准库，没有虚拟环境时退回系统 python3
if [ -x "$REPO_DIR/.venv/bin/python3" ]; then
    PYTHON="$REPO_DIR/.venv/bin/python3"
else
    PYTHON="$(command -v python3 || true)"
fi

log() {
    # 带时区偏移，避免夏令时回拨的那一小时分不清先后
    echo "[$(date '+%F %T%z')] $*"
}

START_EPOCH="$(date +%s)"
STEP="init"
STATUS="failed"
ERROR_MSG=""
SUMMARY_FILE=""

write_state() {
    # 把本次结果写入状态文件；失败或跳过时保留上一次成功的时间与快照号
    [ "$DRY_RUN" = true ] && return 0
    [ -n "$PYTHON" ] || return 0
    mkdir -p "$(dirname "$STATE_FILE")"
    BACKUP_STATUS="$STATUS" BACKUP_ERROR="$ERROR_MSG" BACKUP_SUMMARY_FILE="$SUMMARY_FILE" \
    BACKUP_DURATION="$(( $(date +%s) - START_EPOCH ))" \
    "$PYTHON" - "$STATE_FILE" <<'PY' || true
import json, os, sys, tempfile
from datetime import datetime, timezone

state_path = sys.argv[1]
try:
    with open(state_path, encoding="utf-8") as f:
        prev = json.load(f)
except Exception:
    prev = {}

status = os.environ.get("BACKUP_STATUS", "failed")
now = datetime.now(timezone.utc).isoformat()
state = {
    "last_run": now,
    "status": status,
    "last_success": prev.get("last_success"),
    "snapshot_id": prev.get("snapshot_id"),
    "duration_sec": int(os.environ.get("BACKUP_DURATION") or 0),
    "error": os.environ.get("BACKUP_ERROR") or None,
}
if status == "success":
    state["last_success"] = now
    # restic --json 的最后一条 summary 消息里有快照号与统计
    summary = {}
    summary_file = os.environ.get("BACKUP_SUMMARY_FILE") or ""
    if summary_file and os.path.exists(summary_file):
        with open(summary_file, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if msg.get("message_type") == "summary":
                    summary = msg
    state["snapshot_id"] = summary.get("snapshot_id") or state.get("snapshot_id")
    state["files_total"] = summary.get("total_files_processed")
    state["bytes_total"] = summary.get("total_bytes_processed")
    state["bytes_added"] = summary.get("data_added")

# 先写临时文件再改名，Dashboard 不会读到写了一半的内容
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(state_path), suffix=".tmp")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(state, f, ensure_ascii=False, indent=2)
os.replace(tmp, state_path)
PY
}

on_exit() {
    local rc=$?
    if [ "$STATUS" = "failed" ] && [ -z "$ERROR_MSG" ]; then
        # 变量后面紧跟全角字符时写成 ${VAR}（见 B-AUTO-RUN-PROXY-BASH32）
        ERROR_MSG="在 ${STEP} 步骤意外退出（退出码 ${rc}）"
    fi
    write_state
    [ -n "$SUMMARY_FILE" ] && rm -f "$SUMMARY_FILE"
    # 暂存目录里有状态文件和数据库的副本，备份完就清掉
    rm -rf "$STAGING_DIR"
    case "$STATUS" in
        success)
            if [ "$DRY_RUN" = true ]; then
                log "===== 演练完成（没有上传，没有写状态文件） ====="
            else
                log "===== 备份完成 ====="
            fi
            ;;
        skipped) log "===== 本次跳过: ${ERROR_MSG} =====" ;;
        *) log "===== 备份失败: ${ERROR_MSG} =====" ;;
    esac
}
trap on_exit EXIT

fail() {
    ERROR_MSG="$1"
    exit 1
}

log "===== 备份开始$([ "$DRY_RUN" = true ] && echo '（演练）' || true) ====="

# ========== 前置检查 ==========

STEP="config"
[ -n "$PYTHON" ] || fail "找不到 python3"
command -v restic >/dev/null 2>&1 || fail "找不到 restic，请先安装（Debian / Ubuntu: sudo apt install restic）"
[ -f "$CONFIG_FILE" ] || fail "找不到配置文件 ${CONFIG_FILE}"
# 配置文件由本用户自己维护，直接按 shell 语法读入
set -a
# shellcheck disable=SC1090
. "$CONFIG_FILE"
set +a
[ -n "${RESTIC_REPOSITORY:-}" ] || fail "配置文件里缺少 RESTIC_REPOSITORY"
[ -n "${RESTIC_PASSWORD_FILE:-}" ] || fail "配置文件里缺少 RESTIC_PASSWORD_FILE"
[ -r "$RESTIC_PASSWORD_FILE" ] || fail "读不到仓库密码文件 ${RESTIC_PASSWORD_FILE}"
[ -f "$DATA_DIR/twitter_data/bookmarks.json" ] || fail "找不到 ${DATA_DIR}/twitter_data/bookmarks.json，目录结构不对"

# ========== 等流水线跑完 ==========
# 流水线运行期间状态文件在变，等它结束再备份；一直不结束就跳过这一次，下次再来

STEP="wait_pipeline"
LOCK_WAIT="${BACKUP_LOCK_WAIT_SECONDS:-1800}"
waited=0
while [ -e "$LOCK_DIR" ]; do
    if [ "$waited" -ge "$LOCK_WAIT" ]; then
        STATUS="skipped"
        ERROR_MSG="流水线运行超过 ${LOCK_WAIT} 秒未结束"
        exit 0
    fi
    [ "$waited" -eq 0 ] && log "流水线正在运行，等待结束..."
    sleep 30
    waited=$((waited + 30))
done

# ========== 暂存：状态文件副本 + 数据库副本 + 清单 ==========

STEP="staging"
rm -rf "$STAGING_DIR"
mkdir -p "$STAGING_DIR"
chmod 700 "$STAGING_DIR"

"$PYTHON" - "$REPO_DIR" "$DATA_DIR" "$STAGING_DIR" <<'PY' || fail "状态文件暂存或校验失败（见上面的输出）"
import glob, hashlib, json, os, shutil, socket, sqlite3, subprocess, sys, time
from datetime import datetime, timezone

repo_dir, data_dir, staging = sys.argv[1], sys.argv[2], sys.argv[3]
state_dir = os.path.join(staging, "state")
db_dir = os.path.join(staging, "db")
os.makedirs(state_dir)
os.makedirs(db_dir)

# (来源路径, 是否必须存在, 格式)
STATE_FILES = [
    (os.path.join(data_dir, "twitter_data", "bookmarks.json"), True, "json"),
    (os.path.join(repo_dir, "output", ".deep-run-state.json"), False, "json"),
    (os.path.join(repo_dir, "output", ".article-pipeline-state.json"), False, "json"),
    (os.path.join(repo_dir, "output", ".notion-finished-state.json"), False, "json"),
    (os.path.join(repo_dir, "output", ".notion-upload-state.json"), False, "json"),
    (os.path.join(repo_dir, "output", "auto_run_state.json"), False, "json"),
    (os.path.join(repo_dir, "output", "auto_run_history.jsonl"), False, "jsonl"),
]


def parse(raw: bytes, fmt: str):
    """校验内容是完整的 JSON / JSONL，返回解析结果；写了一半的文件会在这里报错。"""
    text = raw.decode("utf-8")
    if fmt == "json":
        return json.loads(text)
    return [json.loads(line) for line in text.splitlines() if line.strip()]


parsed = {}
files = {}
for src, required, fmt in STATE_FILES:
    name = os.path.basename(src)
    if not os.path.exists(src):
        if required:
            sys.exit(f"缺少必需的文件: {src}")
        files[name] = {"present": False}
        continue
    last_error = None
    # 恰好读到写了一半的文件时重试几次
    for attempt in range(3):
        with open(src, "rb") as f:
            raw = f.read()
        try:
            parsed[name] = parse(raw, fmt)
            last_error = None
            break
        except ValueError as e:
            last_error = e
            time.sleep(2)
    if last_error is not None:
        sys.exit(f"状态文件内容不完整或已损坏: {src}: {last_error}")
    with open(os.path.join(state_dir, name), "wb") as f:
        f.write(raw)
    files[name] = {"present": True, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}

# Dashboard 数据库：用 SQLite 的在线备份接口导出，写入中途也能得到一致的副本
db_src = os.path.join(repo_dir, "ui", "data", "x_bookmarks.db")
db_info = {"present": False}
if os.path.exists(db_src):
    # 备份接口只读源库；不用只读模式打开，是因为 WAL 模式的库在只读模式下可能打不开
    src_conn = sqlite3.connect(db_src, timeout=30)
    dst_path = os.path.join(db_dir, "x_bookmarks.db")
    dst_conn = sqlite3.connect(dst_path)
    with dst_conn:
        src_conn.backup(dst_conn)
    dst_conn.close()
    src_conn.close()
    db_info = {"present": True, "bytes": os.path.getsize(dst_path)}


def count(d, key):
    v = d.get(key) if isinstance(d, dict) else None
    return len(v) if isinstance(v, (list, dict)) else None


article_states = {}
articles = (parsed.get(".article-pipeline-state.json") or {}).get("articles") or {}
for entry in articles.values():
    status = str((entry or {}).get("status") or "unknown")
    article_states[status] = article_states.get(status, 0) + 1

try:
    commit = subprocess.run(
        ["git", "-C", repo_dir, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=10
    ).stdout.strip() or None
except Exception:
    commit = None

manifest = {
    "created_at": datetime.now(timezone.utc).isoformat(),
    "hostname": socket.gethostname(),
    "repo_commit": commit,
    "counts": {
        "bookmarks": len(parsed.get("bookmarks.json") or []),
        "deep_completed": count(parsed.get(".deep-run-state.json"), "completed_ids"),
        "article_states": article_states,
        "notion_uploaded": count(parsed.get(".notion-finished-state.json"), "uploaded"),
        "deep_report_files": len(glob.glob(os.path.join(repo_dir, "output", "bookmark-deep-*.md"))),
        "article_final_files": len(glob.glob(os.path.join(repo_dir, "output", "article-final", "*.md"))),
    },
    "state_files": files,
    "dashboard_db": db_info,
}
with open(os.path.join(staging, "MANIFEST.json"), "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
print("暂存完成: " + json.dumps(manifest["counts"], ensure_ascii=False))
PY

# ========== 上传 ==========

STEP="restic_backup"
PATHS=()
add_path() {
    # 只加入实际存在的路径，缺哪个都不影响其余内容的备份
    if [ -e "$1" ]; then
        PATHS+=("$1")
    fi
}
add_path "$DATA_DIR/twitter_data"
add_path "$DATA_DIR/.env.twitter"
add_path "$DATA_DIR/sync_bookmarks.sh"
add_path "$REPO_DIR/output"
add_path "$REPO_DIR/logs"
add_path "$REPO_DIR/.env"
for name in .cf_browser_token .cf_account_id .official_reconcile_defaults.json; do
    add_path "$REPO_DIR/cache/$name"
done
for unit in "$UNIT_DIR"/x-bookmark-reports*; do
    add_path "$unit"
done
add_path "$STAGING_DIR"

RESTIC_ARGS=(backup --json --tag x-bookmark-reports --exclude "$LOCK_DIR" --exclude ".DS_Store")
if [ "$DRY_RUN" = true ]; then
    RESTIC_ARGS+=(--dry-run)
fi

SUMMARY_FILE="$(mktemp "${TMPDIR:-/tmp}/xbr-backup-summary.XXXXXX")"
log "开始上传（${#PATHS[@]} 个路径）..."
rc=0
restic "${RESTIC_ARGS[@]}" "${PATHS[@]}" > "$SUMMARY_FILE" || rc=$?
# 只把 summary 那一行打进日志，逐文件进度不留
grep '"message_type":"summary"' "$SUMMARY_FILE" | tail -1 || true
# 退出码 3 = 快照已生成，但有文件没读到（比如备份途中被删掉的临时文件）
if [ "$rc" -ne 0 ] && [ "$rc" -ne 3 ]; then
    fail "restic backup 失败（退出码 ${rc}）"
fi
if ! grep -q '"message_type":"summary"' "$SUMMARY_FILE"; then
    fail "restic 没有返回快照信息"
fi
if [ "$rc" -eq 3 ]; then
    log "提示: 有个别文件没读到（restic 退出码 3），快照已生成"
fi

STATUS="success"
