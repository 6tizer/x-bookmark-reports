#!/bin/bash
#
# 书签自动化流水线：同步新书签 → 生成深度报告 → 撰写成品文章 → 上传到 Notion
#
# 用法:
#   bash auto_run.sh          # 正常运行（网络检测 + 增量同步 + 深度报告 + 成品文章 + Notion 上传）
#   bash auto_run.sh --force  # 跳过网络检测，沿用 cache/network_profile.json 上次结果
#
# 被 launchd（macOS）或 systemd timer（Linux，模板见 deploy/systemd/）定时调用。
# 运行状态写入 output/auto_run_state.json，日志写入 logs/bookmark-auto.log。
# 单实例锁（B-AUTO-RUN-NO-LOCK）：output/auto_run.lock；第二实例立即 SKIP 退出，不改 auto_run_state.json。
#
# 新管线流程（5 步 + 可选对账）:
#   Step 0: network_doctor.py      — 自动选择代理或直连，写入 cache/network_profile.json
#   Step 1: sync_bookmarks.sh      — 从 Twitter 拉取新书签
#   Step 1.5: reconcile_official_bookmarks.py — 官方 API 探测漏抓（默认关）
#   Step 2: coordinator.py         — 生成深度草稿（deep reports）
#   Step 3: article_pipeline.py    — 研究(SearXNG+Firecrawl+Exa) + 撰写成品文章
#   Step 4: upload_to_notion.py    — 上传成品文章到 Notion（finished 模式）
#

set -euo pipefail

# ========== 路径配置 ==========
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_FILE="$SCRIPT_DIR/output/auto_run_state.json"
LOG_FILE="$SCRIPT_DIR/logs/bookmark-auto.log"
SYNC_LOG="$PROJECT_ROOT/twitter_data/sync_log.txt"
# 代理不再写死：Step 0 由 bin/network_doctor.py 检测后决定（空串 = 直连），见 apply_proxy_env
PROXY_URL=""
# 默认用系统 python（macOS 上已装 requests / dotenv）；可用环境变量 AUTO_RUN_PYTHON3 指定别的解释器
PYTHON3="${AUTO_RUN_PYTHON3:-/usr/bin/python3}"
NETWORK_DOCTOR="$SCRIPT_DIR/bin/network_doctor.py"

# 让 Node 原生 fetch（rettiwt 的 x-client-transaction-id）读取 HTTPS_PROXY；详见 sync_bookmarks.sh 注释
export NODE_USE_ENV_PROXY=1
# 无条件追加 Tailscale 内网网段与 .env 中配置的 SEARXNG 主机到 NO_PROXY/no_proxy
# （launchd plist 的默认 NO_PROXY 会覆盖 :- 默认值语法），防止内网 SearXNG 请求被送进代理返回 502
_SEARXNG_HOST=""
if [ -f "$SCRIPT_DIR/.env" ]; then
    _SEARXNG_HOST="$(
        grep -E '^[[:space:]]*SEARXNG_BASE_URL=' "$SCRIPT_DIR/.env" 2>/dev/null \
        | tail -1 | sed -E 's|^[^=]+=||; s|["'\''[:space:]]||g; s|^https?://||; s|[:/].*$||' || true
    )"
fi
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost,::1}${_SEARXNG_HOST:+,$_SEARXNG_HOST},100.64.0.0/10,.ts.net"
export no_proxy="$NO_PROXY"
export PYTHONIOENCODING=utf-8
export LANG="${LANG:-en_US.UTF-8}"
export PATH="${HOME}/.local/bin:/usr/local/bin:/opt/homebrew/bin:${PATH:-/usr/bin:/bin}"
# article_pipeline.py 需要 openai 包，用 .venv 的 python
VENV_PYTHON3="$SCRIPT_DIR/.venv/bin/python3"
# Linux 服务器的系统 python 通常没有 requests / dotenv（PEP 668 也不允许全局 pip 安装），
# coordinator.py 会因缺依赖直接失败；检测到缺依赖且 .venv 存在时，自动改用 .venv 的解释器
if ! "$PYTHON3" -c 'import requests, dotenv' >/dev/null 2>&1 && [ -x "$VENV_PYTHON3" ]; then
    PYTHON3="$VENV_PYTHON3"
fi

# ========== 工具函数 ==========

write_state() {
    # write_state STATUS STEP SYNC_NEW PROCESS_NEW ARTICLE_NEW UPLOAD_NEW ERROR_MSG
    local status="$1"
    local step="$2"
    local sync_new="${3:-0}"
    local process_new="${4:-0}"
    local article_new="${5:-0}"
    local upload_new="${6:-0}"
    local error_msg="${7:-}"

    mkdir -p "$(dirname "$STATE_FILE")"
    if [ "$status" != "running" ]; then
        FINAL_STATE_WRITTEN=1
    fi

    "$PYTHON3" - "$status" "$step" "$sync_new" "$process_new" "$article_new" "$upload_new" "$error_msg" "$STATE_FILE" "$LOG_FILE" <<'PYEOF'
import sys, json, datetime
status, step, sync_new, process_new, article_new, upload_new, error_msg, state_file, log_file = sys.argv[1:]
s = {
    "last_run": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "status": status,
    "step": step,
    "sync_new_count": int(sync_new),
    "process_new_count": int(process_new),
    "article_new_count": int(article_new),
    "upload_new_count": int(upload_new),
    "error": error_msg if error_msg else None,
    "log_file": log_file,
}
with open(state_file, "w", encoding="utf-8") as f:
    json.dump(s, f, ensure_ascii=False, indent=2)
PYEOF
}

log() {
    local ts
    ts="$(date '+%Y-%m-%d %H:%M:%S')"
    # 当 launchd StandardOutPath 已指向 LOG_FILE 时，直接 echo 即可，避免 tee 造成每行重复写两遍（修复 B-LOG-DUPLICATE-NOISE）
    if [ "$STDOUT_IS_LOG" = 1 ]; then
        echo "[$ts] $*"
    else
        echo "[$ts] $*" | tee -a "$LOG_FILE"
    fi
}

# ========== 历史记录（PR-3 Commit 5）==========
# 每次运行结束追加一行 JSON 到 output/auto_run_history.jsonl
# 旋转保留最近 100 条
append_history() {
    # append_history STATUS STEP SYNC_NEW PROCESS_NEW ARTICLE_NEW UPLOAD_NEW ERROR_MSG
    local status="$1"
    local step="$2"
    local sync_new="${3:-0}"
    local process_new="${4:-0}"
    local article_new="${5:-0}"
    local upload_new="${6:-0}"
    local error_msg="${7:-}"
    local end_ts
    end_ts="$(date +%s)"
    local duration=$((end_ts - START_TS))
    local history_file="$SCRIPT_DIR/output/auto_run_history.jsonl"

    mkdir -p "$(dirname "$history_file")"

    local record
    record=$("$PYTHON3" - "$status" "$step" "$sync_new" "$process_new" "$article_new" "$upload_new" "$error_msg" "$duration" <<'PYEOF'
import sys, json, datetime
status, step, sync_new, process_new, article_new, upload_new, error_msg, duration = sys.argv[1:]
record = {
    "last_run": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "status": status,
    "step": step,
    "sync_new_count": int(sync_new),
    "process_new_count": int(process_new),
    "article_new_count": int(article_new),
    "upload_new_count": int(upload_new),
    "error": error_msg if error_msg else None,
    "duration_sec": int(duration),
}
print(json.dumps(record, ensure_ascii=False))
PYEOF
)

    # append（写入失败不影响主流程）
    if printf '%s\n' "$record" >> "$history_file" 2>/dev/null; then
        # 旋转保留最近 100 行
        local total
        total=$(wc -l < "$history_file" 2>/dev/null || echo 0)
        if [ "$total" -gt 100 ]; then
            # 保留最近 100 行（旧的 sed "100,$d" 写反了：会砍掉最新记录、留最旧的）
            tail -n 100 "$history_file" > "$history_file.tmp" 2>/dev/null \
                && mv "$history_file.tmp" "$history_file" 2>/dev/null || true
        fi
    fi
}

# ========== 代理环境 ==========
apply_proxy_env() {
    # apply_proxy_env PROXY_URL —— 非空则导出给 curl / Node / Python，空串则清掉所有代理变量走直连。
    # PROXY 也一并导出：python-dotenv 不覆盖已存在的环境变量，可压住 .env 里过期的 PROXY。
    local proxy="$1"
    if [ -n "$proxy" ]; then
        export HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" ALL_PROXY="$proxy"
        export http_proxy="$proxy" https_proxy="$proxy" all_proxy="$proxy"
    else
        unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
    fi
    export PROXY="$proxy"
}

# ========== 单实例锁（B-AUTO-RUN-NO-LOCK）==========
# macOS 无 flock(1)，用 mkdir 原子建目录。锁必须在 write_state running 之前拿，
# 否则第二实例会把「running/init」盖掉正在跑的那份（09-01 18:00 事故）。
LOCK_DIR="$SCRIPT_DIR/output/auto_run.lock"
LOCK_HELD=0

release_lock() {
    # 只删自己拿到的锁，避免 SKIP 实例清掉正在跑的持有者
    if [ "$LOCK_HELD" = 1 ]; then
        rm -rf "$LOCK_DIR"
        LOCK_HELD=0
    fi
}

_lock_holder_alive() {
    # 持有者 PID 仍在，且命令行里能看到流水线脚本（避免 PID 回收误判）。
    # Dashboard 手动触发的任务也拿这把锁，pid 写的是 Python/bash 子进程，须与 ui/src/lib/run-guard.ts 同步
    local pid="$1"
    local cmd
    [ -n "$pid" ] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    case "$cmd" in
        *auto_run.sh*|*coordinator.py*|*article_pipeline.py*|*upload_to_notion.py*|*sync_bookmarks.sh*) return 0 ;;
    esac
    return 1
}

acquire_lock() {
    mkdir -p "$(dirname "$LOCK_DIR")"
    if mkdir "$LOCK_DIR" 2>/dev/null; then
        echo $$ > "$LOCK_DIR/pid"
        LOCK_HELD=1
        return 0
    fi
    local old_pid
    old_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if _lock_holder_alive "$old_pid"; then
        return 1
    fi
    # 过期锁（进程已死或 PID 已回收给无关进程）：清掉再抢
    rm -rf "$LOCK_DIR"
    if mkdir "$LOCK_DIR" 2>/dev/null; then
        echo $$ > "$LOCK_DIR/pid"
        LOCK_HELD=1
        return 0
    fi
    return 1
}

# ========== 主流程 ==========

# 确保日志目录存在
mkdir -p "$(dirname "$LOG_FILE")"
# macOS 上 /dev/stdout 的设备号来自 devfs，[ /dev/stdout -ef 文件 ] 恒为假，只能比 inode；
# $(...) 里的 stdout 是捕获管道，先把真正的 stdout 复制到 fd 3 再 stat
#
# 取 inode 的写法两个平台不同：GNU stat（Linux）用 -c，BSD stat（macOS）用 -f。
# 必须先试 GNU 写法：BSD stat 不认 -c 会直接报错，这时再退回 BSD 写法。
# 顺序反过来不行：GNU stat 的 -f 是「查看文件系统信息」，不报错但输出的不是 inode。
_file_inode() {
    stat -L -c '%i' "$1" 2>/dev/null || stat -L -f '%i' "$1" 2>/dev/null || true
}
STDOUT_IS_LOG=0
exec 3>&1
_STDOUT_INODE="$(_file_inode /dev/fd/3)"
exec 3>&-
if [ -n "$_STDOUT_INODE" ] && [ "$_STDOUT_INODE" = "$(_file_inode "$LOG_FILE")" ]; then
    STDOUT_IS_LOG=1
fi
# 记录开始时间用于历史 duration（PR-3 Commit 5）；SKIP 路径也要用
START_TS=$(date +%s)
# 当前所处步骤与「是否已写终态」：脚本意外退出时 on_exit 据此补写 failed，避免 state 永远停在 running
CURRENT_STEP="init"
FINAL_STATE_WRITTEN=0

on_exit() {
    local rc=$?
    if [ "$LOCK_HELD" = 1 ] && [ "$FINAL_STATE_WRITTEN" != 1 ]; then
        local reason="exit=${rc}"
        # 被信号终止时 EXIT trap 里的 $? 为 0
        [ "$rc" -eq 0 ] && reason="被中断"
        local err="auto_run.sh 在 ${CURRENT_STEP} 步骤意外退出（${reason}），查看日志: ${LOG_FILE}"
        log "ERROR: ${err}" || true
        write_state "failed" "$CURRENT_STEP" 0 0 0 0 "$err" || true
        append_history "failed" "$CURRENT_STEP" 0 0 0 0 "$err" || true
    fi
    release_lock
}

trap on_exit EXIT

if ! acquire_lock; then
    # 不调用 write_state：避免把正在跑的那份 running 状态盖成 skipped
    SKIP_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || echo unknown)"
    log "SKIP: 另一份 auto_run.sh 正在运行 (pid=$SKIP_PID)，本实例退出以免抢 state"
    append_history "skipped" "lock" 0 0 0 0 "another auto_run.sh running (pid=$SKIP_PID)"
    exit 0
fi

# 日志轮转（超过 5MB 清空）——拿到锁之后才做，避免清空正在写的日志
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt $((5 * 1024 * 1024)) ]; then
    > "$LOG_FILE"
fi

log "===== 书签自动化流水线启动 ====="
write_state "running" "init" 0 0 0 0 ""

# ========== Step 0: 代理检测 ==========
FORCE_MODE=false
if [ "${1:-}" = "--force" ]; then
    FORCE_MODE=true
fi

CURRENT_STEP="proxy_check"
if [ "$FORCE_MODE" = false ]; then
    log "Step 0: 检测网络环境（.env 代理 → 上次可用 → 系统代理 → 本机常见代理端口 → 直连）..."
    NET_RC=0
    PROXY_URL="$("$PYTHON3" "$NETWORK_DOCTOR" --apply --print-proxy 2>>"$LOG_FILE")" || NET_RC=$?
    if [ "$NET_RC" -ne 0 ]; then
        ERR="网络不可用：直连和所有代理都无法访问 X / Notion，可在 Dashboard 设置页点「一键检测并修复网络」"
        log "ERROR: ${ERR}"
        write_state "failed" "proxy_check" 0 0 0 0 "$ERR"
        append_history "failed" "proxy_check" 0 0 0 0 "$ERR"
        exit 1
    fi
else
    # --force：不探测，沿用上次检测结果（没有档案则直连）
    PROXY_URL="$("$PYTHON3" "$NETWORK_DOCTOR" --cached --print-proxy 2>>"$LOG_FILE" || true)"
    log "Step 0: 已跳过网络检测（--force 模式），沿用上次结果"
fi
apply_proxy_env "$PROXY_URL"
if [ -n "$PROXY_URL" ]; then
    log "Step 0: 网络正常，使用代理 ${PROXY_URL}"
else
    log "Step 0: 网络正常，直连"
fi

# ========== Step 1: 同步新书签 ==========
CURRENT_STEP="sync"
log "Step 1: 同步新书签..."

# 记录同步前 sync_log.txt 末行，用于对比新增数
SYNC_LOG_BEFORE=""
if [ -f "$SYNC_LOG" ]; then
    SYNC_LOG_BEFORE="$(tail -1 "$SYNC_LOG" 2>/dev/null || true)"
fi

if ! bash "$PROJECT_ROOT/sync_bookmarks.sh" >> "$LOG_FILE" 2>&1; then
    ERR="sync_bookmarks.sh 执行失败，查看日志: $LOG_FILE"
    log "ERROR: $ERR"
    write_state "failed" "sync" 0 0 0 0 "$ERR"
    append_history "failed" "sync" 0 0 0 0 "$ERR"
    exit 1
fi

# 从 sync_log.txt 提取本次新增数（格式: "... | 新增: 5 | 总计: 364"）
SYNC_NEW=0
if [ -f "$SYNC_LOG" ]; then
    SYNC_LOG_AFTER="$(tail -1 "$SYNC_LOG" 2>/dev/null || true)"
    if [ "$SYNC_LOG_AFTER" != "$SYNC_LOG_BEFORE" ] && [ -n "$SYNC_LOG_AFTER" ]; then
        SYNC_NEW="$(echo "$SYNC_LOG_AFTER" | grep -oE '[0-9]+' | head -1 || echo 0)"
        # 更精确：取"新增: N"后的数字
        MAYBE="$(echo "$SYNC_LOG_AFTER" | grep -oE '新增: [0-9]+' | grep -oE '[0-9]+' || echo "")"
        [ -n "$MAYBE" ] && SYNC_NEW="$MAYBE"
    fi
fi
log "Step 1: 同步完成，本次新增 $SYNC_NEW 条书签"

# ========== Step 1.5: 官方 API 对账（可选，默认关，避免按条计费）==========
# auto_run.sh 本身不 source .env（Python 侧靠 dotenv）；此处只抽开关，沿用 grep 以免污染代理变量。
_OFFICIAL_RECONCILE_ENABLED="${OFFICIAL_RECONCILE_ENABLED:-}"
if [ -z "$_OFFICIAL_RECONCILE_ENABLED" ] && [ -f "$SCRIPT_DIR/.env" ]; then
    _OFFICIAL_RECONCILE_ENABLED="$(
        grep -E '^[[:space:]]*OFFICIAL_RECONCILE_ENABLED=' "$SCRIPT_DIR/.env" 2>/dev/null \
        | tail -1 | cut -d= -f2- | tr -d '[:space:]' | tr -d '"' | tr -d "'" || true
    )"
fi
if [ "$_OFFICIAL_RECONCILE_ENABLED" = "1" ]; then
    log "Step 1.5: 官方书签对账（OFFICIAL_RECONCILE_ENABLED=1）..."
    if ! "$PYTHON3" "$SCRIPT_DIR/bin/reconcile_official_bookmarks.py" >> "$LOG_FILE" 2>&1; then
        # 脚本本身 fail-soft 退出 0；非零只可能是语法/导入崩溃，仍不阻断后续步骤
        log "WARN: 官方书签对账异常退出（fail-soft，不阻断后续步骤）"
    else
        log "Step 1.5: 官方书签对账完成"
    fi
else
    log "Step 1.5: 跳过官方书签对账（OFFICIAL_RECONCILE_ENABLED!=1）"
fi

# ========== Step 2: 批量生成深度报告 ==========
CURRENT_STEP="process"
log "Step 2: 批量生成深度报告..."

# 记录处理前已完成报告数
DEEP_STATE="$SCRIPT_DIR/output/.deep-run-state.json"
COMPLETED_BEFORE=0
if [ -f "$DEEP_STATE" ]; then
    COMPLETED_BEFORE="$("$PYTHON3" -c "
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(len(d.get('completed_ids') or []))
except Exception:
    print(0)
" "$DEEP_STATE")"
fi

cd "$SCRIPT_DIR"
if ! "$PYTHON3" bin/coordinator.py --deep-batch >> "$LOG_FILE" 2>&1; then
    ERR="coordinator.py --deep-batch 执行失败，查看日志: $LOG_FILE"
    log "ERROR: $ERR"
    write_state "failed" "process" "$SYNC_NEW" 0 0 0 "$ERR"
    append_history "failed" "process" "$SYNC_NEW" 0 0 0 "$ERR"
    exit 1
fi

# 计算本次新增报告数
COMPLETED_AFTER=0
if [ -f "$DEEP_STATE" ]; then
    COMPLETED_AFTER="$("$PYTHON3" -c "
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(len(d.get('completed_ids') or []))
except Exception:
    print(0)
" "$DEEP_STATE")"
fi
PROCESS_NEW=$((COMPLETED_AFTER - COMPLETED_BEFORE))
[ "$PROCESS_NEW" -lt 0 ] && PROCESS_NEW=0
log "Step 2: 处理完成，本次新增 $PROCESS_NEW 篇报告"

# ========== Step 3: 撰写成品文章（article pipeline）==========
CURRENT_STEP="article"
log "Step 3: 运行 Article Pipeline（研究 + 撰写成品文章）..."

ARTICLE_STATE="$SCRIPT_DIR/output/.article-pipeline-state.json"
ARTICLE_WRITTEN_BEFORE=0
if [ -f "$ARTICLE_STATE" ]; then
    ARTICLE_WRITTEN_BEFORE="$("$PYTHON3" -c "
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    arts = d.get('articles', {})
    print(sum(1 for e in arts.values() if e.get('status') == 'written'))
except Exception:
    print(0)
" "$ARTICLE_STATE")"
fi

# PR-5 Commit 2：Step 3 fail-soft——article_pipeline 部分/全部失败也继续 Step 4，
# 上传已 written 的积压文章，避免单篇失败阻塞整条流水线（7-4~7-7 事故教训）
ARTICLE_EXIT=0
"$VENV_PYTHON3" bin/article_pipeline.py run-batch >> "$LOG_FILE" 2>&1 || ARTICLE_EXIT=$?

if [ "$ARTICLE_EXIT" -ne 0 ]; then
    WARN="article_pipeline.py run-batch 失败（exit=${ARTICLE_EXIT}），继续 Step 4 上传已 written 文章"
    log "WARN: $WARN"
fi

ARTICLE_WRITTEN_AFTER=0
if [ -f "$ARTICLE_STATE" ]; then
    ARTICLE_WRITTEN_AFTER="$("$PYTHON3" -c "
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    arts = d.get('articles', {})
    print(sum(1 for e in arts.values() if e.get('status') == 'written'))
except Exception:
    print(0)
" "$ARTICLE_STATE")"
fi
ARTICLE_NEW=$((ARTICLE_WRITTEN_AFTER - ARTICLE_WRITTEN_BEFORE))
[ "$ARTICLE_NEW" -lt 0 ] && ARTICLE_NEW=0
log "Step 3: Article Pipeline 完成，本次新增 $ARTICLE_NEW 篇成品文章"

# ========== Step 4: 上传成品文章到 Notion ==========
CURRENT_STEP="upload"
log "Step 4: 上传成品文章到 Notion（finished 模式）..."

UPLOAD_OUTPUT=""
UPLOAD_NEW=0
UPLOAD_ERRORS=0
UPLOAD_EXIT=0
# 不带 --live / --dry-run：由 .env 的 NOTION_UPLOAD_LIVE 决定是否真实上传（与设置页开关一致）
UPLOAD_OUTPUT="$("$VENV_PYTHON3" bin/upload_to_notion.py --mode finished 2>&1)" || UPLOAD_EXIT=$?

# 打印 upload 输出到主日志
echo "$UPLOAD_OUTPUT" >> "$LOG_FILE"

# 从输出末行提取 "uploaded: N" 和 "errors: N"
UPLOAD_NEW="$(echo "$UPLOAD_OUTPUT" | grep -oE 'uploaded: [0-9]+' | grep -oE '[0-9]+' | tail -1 || echo 0)"
[ -z "$UPLOAD_NEW" ] && UPLOAD_NEW=0
UPLOAD_ERRORS="$(echo "$UPLOAD_OUTPUT" | grep -oE 'errors: [0-9]+' | grep -oE '[0-9]+' | tail -1 || echo 0)"
[ -z "$UPLOAD_ERRORS" ] && UPLOAD_ERRORS=0

if [ "$UPLOAD_EXIT" -ne 0 ] && [ "$UPLOAD_NEW" -eq 0 ]; then
    ERR="upload_to_notion.py 全部失败（errors: ${UPLOAD_ERRORS}），查看日志: $LOG_FILE"
    log "ERROR: $ERR"
    write_state "failed" "upload" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" 0 "$ERR"
    append_history "failed" "upload" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" 0 "$ERR"
    exit 1
elif [ "$UPLOAD_EXIT" -ne 0 ] && [ "$UPLOAD_NEW" -gt 0 ]; then
    WARN="Notion 上传部分完成（新增 $UPLOAD_NEW 篇，告警 $UPLOAD_ERRORS 篇；partial 文件已写入 state 不会重试）"
    log "WARN: $WARN"
    write_state "partial" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" "$WARN"
    append_history "partial" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" "$WARN"
    log "===== 流水线完成（同步 +$SYNC_NEW 条，报告 +$PROCESS_NEW 篇，成品 +$ARTICLE_NEW 篇，Notion +$UPLOAD_NEW 篇，失败 $UPLOAD_ERRORS 篇）====="
    exit 0
fi

log "Step 4: Notion 上传完成，本次新增 $UPLOAD_NEW 篇"

# ========== 写入成功状态 ==========
if [ "$ARTICLE_EXIT" -ne 0 ]; then
    WARN="article 步骤部分失败（exit=${ARTICLE_EXIT}），但 Notion 上传成功"
    write_state "partial" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" "$WARN"
    append_history "partial" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" "$WARN"
    log "===== 流水线完成（同步 +$SYNC_NEW 条，报告 +$PROCESS_NEW 篇，成品 +$ARTICLE_NEW 篇，Notion +$UPLOAD_NEW 篇；article 步骤有失败）====="
else
    write_state "success" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" ""
    append_history "success" "done" "$SYNC_NEW" "$PROCESS_NEW" "$ARTICLE_NEW" "$UPLOAD_NEW" ""
    log "===== 流水线完成（同步 +$SYNC_NEW 条，报告 +$PROCESS_NEW 篇，成品 +$ARTICLE_NEW 篇，Notion +$UPLOAD_NEW 篇）====="
fi
