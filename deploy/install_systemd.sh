#!/bin/bash
#
# 把 deploy/systemd/ 下的模板渲染成本机的 systemd「用户级」单元并安装（Linux 服务器部署用）。
#
# 用法:
#   bash deploy/install_systemd.sh                      # 只安装单元文件，不启用任何服务
#   bash deploy/install_systemd.sh --enable-dashboard   # 安装，并启用 + 启动 Dashboard
#   bash deploy/install_systemd.sh --enable-timer       # 安装，并启用流水线定时器
#   bash deploy/install_systemd.sh --enable-backup      # 安装，并启用每日备份定时器（先按 deploy/backup.sh 文件头配好仓库）
#   bash deploy/install_systemd.sh --force              # 覆盖已安装的单元文件（会先备份）
#   bash deploy/install_systemd.sh --out-dir DIR        # 只把渲染结果写到 DIR，不碰 systemd（预览 / 测试用）
#
# 可用环境变量覆盖的值:
#   APP_TIMEZONE    定时器触发时刻所用时区，默认取 .env 里的 APP_TIMEZONE，没有则 Asia/Singapore
#   NODE_BIN        node 可执行文件，默认取 PATH 里的 node
#   DASHBOARD_HOST  Dashboard 监听地址，默认 127.0.0.1
#   DASHBOARD_PORT  Dashboard 端口，默认 3001
#
# 注意:
# - 定时器默认不启用。迁移时两台机器不能同时跑流水线（会抢同一份 Notion 库与状态），
#   切换当天确认旧机器已停后再加 --enable-timer。
# - 用户级单元要在没人登录时也运行，需要管理员执行一次: sudo loginctl enable-linger <用户名>
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TEMPLATE_DIR="$SCRIPT_DIR/systemd"
UNITS=(
    x-bookmark-reports.service
    x-bookmark-reports.timer
    x-bookmark-reports-dashboard.service
    x-bookmark-reports-backup.service
    x-bookmark-reports-backup.timer
)

ENABLE_DASHBOARD=false
ENABLE_TIMER=false
ENABLE_BACKUP=false
FORCE=false
OUT_DIR=""

while [ $# -gt 0 ]; do
    case "$1" in
        --enable-dashboard) ENABLE_DASHBOARD=true ;;
        --enable-timer) ENABLE_TIMER=true ;;
        --enable-backup) ENABLE_BACKUP=true ;;
        --force) FORCE=true ;;
        --out-dir)
            shift
            OUT_DIR="${1:-}"
            [ -n "$OUT_DIR" ] || { echo "错误: --out-dir 需要一个目录参数"; exit 2; }
            ;;
        -h|--help)
            # 打印文件头的用法说明：从第 2 行起连续的注释行，去掉开头的 "# "
            awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
            exit 0
            ;;
        *) echo "错误: 不认识的参数 $1（用 --help 查看用法）"; exit 2 ;;
    esac
    shift
done

# ========== 取值与校验 ==========

# systemd 单元文件里的路径不能可靠地带空格，服务器上请把仓库放在不含空格的目录
case "$REPO_DIR" in
    *[[:space:]]*)
        # 变量后面紧跟全角字符时必须写成 ${VAR}：macOS 自带的 bash 3.2 在 UTF-8 下
        # 会把全角字符的首字节当成变量名的一部分，报 unbound variable（见 B-AUTO-RUN-PROXY-BASH32）
        echo "错误: 仓库路径含空格（${REPO_DIR}），systemd 单元无法可靠处理。请把仓库放到不含空格的目录后重试。"
        exit 1
        ;;
esac

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
    echo "错误: 找不到 node。请先安装 Node.js，或用 NODE_BIN=/path/to/node 指定。"
    exit 1
fi
NODE_DIR="$(cd "$(dirname "$NODE_BIN")" && pwd)"

# 时区：环境变量优先，其次 .env 里未注释的 APP_TIMEZONE，最后用产品默认值
if [ -z "${APP_TIMEZONE:-}" ] && [ -f "$REPO_DIR/.env" ]; then
    APP_TIMEZONE="$(
        grep -E '^[[:space:]]*APP_TIMEZONE=' "$REPO_DIR/.env" 2>/dev/null \
        | tail -1 | cut -d= -f2- | tr -d '[:space:]' | tr -d '"' | tr -d "'" || true
    )"
fi
APP_TIMEZONE="${APP_TIMEZONE:-Asia/Singapore}"
# 只允许 IANA 时区名的字符，避免把奇怪的内容写进 OnCalendar
case "$APP_TIMEZONE" in
    *[!A-Za-z0-9/_+-]*) echo "错误: APP_TIMEZONE 的值不像时区名: $APP_TIMEZONE"; exit 1 ;;
esac

DASHBOARD_HOST="${DASHBOARD_HOST:-127.0.0.1}"
DASHBOARD_PORT="${DASHBOARD_PORT:-3001}"
case "$DASHBOARD_PORT" in
    ''|*[!0-9]*) echo "错误: DASHBOARD_PORT 必须是数字: $DASHBOARD_PORT"; exit 1 ;;
esac

# ========== 渲染模板 ==========

render_unit() {
    # render_unit 模板文件 —— 把占位符换成实际值，输出到 stdout。
    # 用 bash 的字符串替换而不是 sed，路径里的 / & 等字符不需要转义。
    local content
    content="$(cat "$1")"
    content="${content//@REPO_DIR@/$REPO_DIR}"
    content="${content//@NODE_BIN@/$NODE_BIN}"
    content="${content//@NODE_DIR@/$NODE_DIR}"
    content="${content//@APP_TIMEZONE@/$APP_TIMEZONE}"
    content="${content//@DASHBOARD_HOST@/$DASHBOARD_HOST}"
    content="${content//@DASHBOARD_PORT@/$DASHBOARD_PORT}"
    printf '%s\n' "$content"
}

if [ -n "$OUT_DIR" ]; then
    TARGET_DIR="$OUT_DIR"
else
    if [ "$(uname -s)" != "Linux" ]; then
        echo "错误: 只有 Linux 才能安装 systemd 单元。在其他系统上想预览渲染结果，请加 --out-dir DIR。"
        exit 1
    fi
    command -v systemctl >/dev/null 2>&1 || { echo "错误: 找不到 systemctl"; exit 1; }
    TARGET_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
fi
mkdir -p "$TARGET_DIR"

STAMP="$(date '+%Y%m%d%H%M%S')"
for unit in "${UNITS[@]}"; do
    src="$TEMPLATE_DIR/$unit"
    dst="$TARGET_DIR/$unit"
    [ -f "$src" ] || { echo "错误: 缺少模板 $src"; exit 1; }
    rendered="$(render_unit "$src")"
    # 渲染后（注释行除外）还残留 @XXX@，说明模板里有本脚本不认识的占位符。
    # 这里特意用 here-string 而不是管道：grep -q 命中后提前退出会让上游收到 SIGPIPE，
    # 在 set -o pipefail 下整条管道算失败，检查会被悄悄跳过（与 B-SYNC-DEDUP-PIPEFAIL 同一类问题）。
    uncommented="$(grep -vE '^[[:space:]]*#' <<< "$rendered" || true)"
    if grep -qE '@[A-Z_]+@' <<< "$uncommented"; then
        echo "错误: $unit 渲染后仍有未替换的占位符"
        exit 1
    fi
    if [ -f "$dst" ]; then
        if [ "$FORCE" = true ]; then
            cp -p "$dst" "$dst.bak-$STAMP"
            echo "已备份旧文件: $dst.bak-$STAMP"
        else
            # 已安装的定时器可能被 Dashboard 改过触发时刻，默认不覆盖
            echo "跳过（已存在，加 --force 才覆盖）: $dst"
            continue
        fi
    fi
    printf '%s\n' "$rendered" > "$dst"
    echo "已写入: $dst"
done

# 日志与输出目录必须先存在，否则 StandardOutput=append: 会让服务启动失败
mkdir -p "$REPO_DIR/logs" "$REPO_DIR/output"

if [ -n "$OUT_DIR" ]; then
    echo "只渲染模式（--out-dir），没有改动 systemd。"
    exit 0
fi

# ========== 让 systemd 读到新单元 ==========

systemctl --user daemon-reload
echo "systemd 已重新加载用户级单元。"

# 没开 linger 时，用户退出登录后用户级服务会被全部停掉，流水线就不跑了
LINGER="$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)"
if [ "$LINGER" != "yes" ]; then
    echo ""
    echo "警告: 当前用户没有开启 linger，退出登录或重启后定时器不会运行。"
    echo "      请管理员执行一次: sudo loginctl enable-linger $(id -un)"
fi

if [ "$ENABLE_DASHBOARD" = true ]; then
    systemctl --user enable --now x-bookmark-reports-dashboard.service
    echo "Dashboard 已启用: http://$DASHBOARD_HOST:$DASHBOARD_PORT"
fi

if [ "$ENABLE_TIMER" = true ]; then
    systemctl --user enable --now x-bookmark-reports.timer
    echo "流水线定时器已启用。下一次触发时间:"
    systemctl --user list-timers x-bookmark-reports.timer --no-pager || true
elif systemctl --user is-enabled --quiet x-bookmark-reports.timer 2>/dev/null; then
    # 已经在运行的机器上重跑本脚本（比如只为了装新单元）时，不再提示「尚未启用」
    echo "流水线定时器保持启用状态，未改动。"
else
    echo ""
    echo "流水线定时器尚未启用。确认旧机器上的定时任务已停、状态核对通过后，再执行:"
    echo "  python3 bin/migration_preflight.py --verify output/.migration-snapshot.json"
    echo "  bash deploy/install_systemd.sh --enable-timer"
fi

if [ "$ENABLE_BACKUP" = true ]; then
    # 没配好仓库就启用，定时器每天都会失败；先把前置条件查清楚
    BACKUP_CONFIG="${XBR_BACKUP_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/xbr-backup/env}"
    command -v restic >/dev/null 2>&1 || { echo "错误: 找不到 restic，请先安装（sudo apt install restic）"; exit 1; }
    [ -f "$BACKUP_CONFIG" ] || { echo "错误: 找不到备份配置 ${BACKUP_CONFIG}（格式见 deploy/backup.sh 文件头）"; exit 1; }
    systemctl --user enable --now x-bookmark-reports-backup.timer
    echo "备份定时器已启用。下一次触发时间:"
    systemctl --user list-timers x-bookmark-reports-backup.timer --no-pager || true
fi
