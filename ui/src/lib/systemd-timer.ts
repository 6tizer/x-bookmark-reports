/**
 * systemd timer 调度后端（Linux 服务器部署用）。
 *
 * macOS 上流水线由 launchd 定时触发，Linux 上改由 systemd timer 触发。
 * 本模块提供与 launchd 路由对等的三件事：读状态、切换预设、启用/停用，
 * 供 /api/health、/api/schedule/launchd、/api/schedule/status 在 Linux 上调用。
 *
 * 约定：
 * - 默认管理「用户级」单元（systemctl --user），配合 `loginctl enable-linger` 可在无人登录时运行；
 *   设 XBR_SYSTEMD_SCOPE=system 改为系统级单元（此时改调度需要 root，Dashboard 只能读状态）。
 * - 单元名默认 x-bookmark-reports.timer，可用 XBR_SYSTEMD_TIMER 覆盖。
 * - timer 文件里每个触发点写一行 `OnCalendar=*-*-* HH:MM:00 <时区>`，时区后缀与产品时区一致，
 *   这样触发时刻不受服务器本机时区影响（模板见 deploy/systemd/）。
 *
 * 只依赖 Node 内置模块，便于脱离 Next.js 单独测试。
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export type SchedulerKind = "launchd" | "systemd";

export interface TimerInterval {
  hour: number;
  minute: number;
}

export interface TimerSchedule {
  type: "calendar" | "interval" | "unknown";
  intervals?: TimerInterval[];
  seconds?: number;
}

export interface SystemdTimerStatus {
  /** timer 是否处于 active（已启用且在等待下一次触发），对应 launchd 的 loaded */
  loaded: boolean;
  unitPath: string;
  unitName: string;
  schedule: TimerSchedule;
}

/** 带错误码的异常，路由据此决定 HTTP 状态码与返回给前端的 code */
export class SystemdTimerError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SystemdTimerError";
    this.code = code;
  }
}

const DEFAULT_TIMER_UNIT = "x-bookmark-reports.timer";
// 单元名只允许 systemd 合法字符，防止环境变量被用来拼出别的参数
const TIMER_UNIT_RE = /^[A-Za-z0-9@._-]+\.timer$/;

/**
 * 当前部署用哪种定时器。
 * XBR_SCHEDULER 显式指定时优先（测试或特殊部署用），否则 Linux 用 systemd，其余平台用 launchd。
 */
export function getSchedulerKind(): SchedulerKind {
  const forced = (process.env.XBR_SCHEDULER || "").trim().toLowerCase();
  if (forced === "systemd" || forced === "launchd") return forced;
  return process.platform === "linux" ? "systemd" : "launchd";
}

export function getTimerUnitName(): string {
  const name = (process.env.XBR_SYSTEMD_TIMER || "").trim();
  return TIMER_UNIT_RE.test(name) ? name : DEFAULT_TIMER_UNIT;
}

function isUserScope(): boolean {
  return (process.env.XBR_SYSTEMD_SCOPE || "user").trim().toLowerCase() !== "system";
}

/** 调 systemctl（不经过 shell，参数不会被二次解析）；失败时抛出原始异常 */
function systemctl(args: string[], timeoutMs = 10000): string {
  const fullArgs = isUserScope() ? ["--user", ...args] : args;
  return execFileSync("systemctl", fullArgs, {
    timeout: timeoutMs,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function errorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    // execFileSync 失败时 stderr 里才是 systemctl 的真实报错
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
    if (Buffer.isBuffer(stderr) && stderr.length > 0) return stderr.toString("utf-8").trim();
  }
  return err instanceof Error ? err.message : fallback;
}

/** timer 单元文件的路径：先问 systemd（FragmentPath），问不到再按默认安装位置找 */
export function getTimerFilePath(): string | null {
  const unit = getTimerUnitName();
  try {
    const fragment = systemctl(["show", "-p", "FragmentPath", "--value", unit]).trim();
    if (fragment && fs.existsSync(fragment)) return fragment;
  } catch {
    /* systemctl 不可用或单元未加载时退回默认位置 */
  }
  const fallback = isUserScope()
    ? path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user", unit)
    : path.join("/etc/systemd/system", unit);
  return fs.existsSync(fallback) ? fallback : null;
}

export function isTimerActive(): boolean {
  try {
    systemctl(["is-active", "--quiet", getTimerUnitName()], 5000);
    return true;
  } catch {
    return false;
  }
}

// 每日备份的定时器（模板见 deploy/systemd/，脚本见 deploy/backup.sh）
const BACKUP_TIMER_UNIT = "x-bookmark-reports-backup.timer";

/**
 * 每日备份的定时器是否已启用（单元文件装了但没启用不算）。
 * 健康检查据此决定要不要检查备份是否过期：没启用备份的机器不告警。
 */
export function isBackupTimerEnabled(): boolean {
  try {
    systemctl(["is-enabled", "--quiet", BACKUP_TIMER_UNIT], 5000);
    return true;
  } catch {
    return false;
  }
}

/** 把 OnCalendar 的值拆成「日历表达式」和「可选的时区后缀」 */
function splitTimezone(value: string): { expr: string; timezone: string | null } {
  const parts = value.trim().split(/\s+/);
  const last = parts[parts.length - 1] || "";
  // 时区后缀形如 Asia/Singapore、UTC；日历表达式的最后一段一定含冒号或是 daily 这类关键字
  const looksLikeTz = parts.length > 1 && !last.includes(":") && (last.includes("/") || /^(UTC|GMT)$/i.test(last));
  if (looksLikeTz) return { expr: parts.slice(0, -1).join(" "), timezone: last };
  return { expr: parts.join(" "), timezone: null };
}

/** 解析小时字段：单值 3、列表 0,3,6、步进 0/3、通配 *；看不懂返回 null */
function parseHours(field: string): number[] | null {
  if (field === "*") return Array.from({ length: 24 }, (_, i) => i);
  const step = /^(\d{1,2})\/(\d{1,2})$/.exec(field);
  if (step) {
    const start = Number(step[1]);
    const every = Number(step[2]);
    if (start > 23 || every < 1) return null;
    const hours: number[] = [];
    for (let h = start; h <= 23; h += every) hours.push(h);
    return hours;
  }
  if (/^\d{1,2}(,\d{1,2})*$/.test(field)) {
    const hours = field.split(",").map(Number);
    return hours.every((h) => h <= 23) ? hours : null;
  }
  return null;
}

/**
 * 解析一条 OnCalendar 的值，只认「每天固定时刻」的写法：
 *   *-*-* 03:00:00 [时区] / 03:00 / *-*-* 0,3,6:00:00 / *-*-* 00/3:00:00 / daily / hourly
 * 其余写法（指定星期、日期等）返回 null，由调用方按「未识别」处理。
 */
export function parseOnCalendar(value: string): TimerInterval[] | null {
  const { expr } = splitTimezone(value);
  const lower = expr.toLowerCase();
  if (lower === "daily" || lower === "midnight") return [{ hour: 0, minute: 0 }];
  if (lower === "hourly") return Array.from({ length: 24 }, (_, hour) => ({ hour, minute: 0 }));

  const m = /^(?:\*-\*-\*\s+)?(\S+?):(\d{1,2})(?::(\d{1,2}))?$/.exec(expr);
  if (!m) return null;
  const hours = parseHours(m[1]);
  const minute = Number(m[2]);
  const second = m[3] === undefined ? 0 : Number(m[3]);
  if (!hours || minute > 59 || second !== 0) return null;
  return hours.map((hour) => ({ hour, minute }));
}

/** 取出 timer 文件里所有生效的 OnCalendar 行（忽略注释），返回行号与值 */
function findOnCalendarLines(lines: string[]): Array<{ index: number; value: string }> {
  const found: Array<{ index: number; value: string }> = [];
  lines.forEach((line, index) => {
    const m = /^\s*OnCalendar\s*=\s*(.*?)\s*$/.exec(line);
    if (m && m[1]) found.push({ index, value: m[1] });
  });
  return found;
}

function normalizeIntervals(intervals: TimerInterval[]): TimerInterval[] {
  const seen = new Set<string>();
  const out: TimerInterval[] = [];
  for (const iv of intervals) {
    const key = `${iv.hour}:${iv.minute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(iv);
  }
  return out.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
}

/** 从 timer 文件内容解析调度；有任何一行看不懂就整体返回 unknown，避免显示出残缺的触发点 */
export function parseTimerSchedule(content: string): TimerSchedule {
  const calendarLines = findOnCalendarLines(content.split("\n"));
  if (calendarLines.length === 0) return { type: "unknown" };
  const all: TimerInterval[] = [];
  for (const { value } of calendarLines) {
    const parsed = parseOnCalendar(value);
    if (!parsed) return { type: "unknown" };
    all.push(...parsed);
  }
  return { type: "calendar", intervals: normalizeIntervals(all) };
}

/** 读取当前 timer 的状态；找不到 timer 文件返回 null */
export function getSystemdTimerStatus(): SystemdTimerStatus | null {
  const unitPath = getTimerFilePath();
  if (!unitPath) return null;
  let schedule: TimerSchedule = { type: "unknown" };
  try {
    schedule = parseTimerSchedule(fs.readFileSync(unitPath, "utf-8"));
  } catch {
    /* 文件读不了时只影响触发点显示，loaded 状态照常返回 */
  }
  return { loaded: isTimerActive(), unitPath, unitName: getTimerUnitName(), schedule };
}

/**
 * 用新的触发点重写 timer 文件内容：
 * 删除原有 OnCalendar 行，在第一条原位置（没有则在 [Timer] 段开头）写入新行；
 * 其余设置（Persistent、Unit 等）与注释原样保留。时区后缀沿用原文件里的。
 */
export function renderTimerWithIntervals(content: string, intervals: TimerInterval[]): string {
  const lines = content.split("\n");
  const existing = findOnCalendarLines(lines);

  let timezone: string | null = null;
  for (const { value } of existing) {
    const tz = splitTimezone(value).timezone;
    if (tz) {
      timezone = tz;
      break;
    }
  }

  const newLines = normalizeIntervals(intervals).map((iv) => {
    const hh = String(iv.hour).padStart(2, "0");
    const mm = String(iv.minute).padStart(2, "0");
    return `OnCalendar=*-*-* ${hh}:${mm}:00${timezone ? ` ${timezone}` : ""}`;
  });

  const removeIdx = new Set(existing.map((e) => e.index));
  let insertAt = existing.length > 0 ? existing[0].index : -1;
  if (insertAt === -1) {
    const timerHeader = lines.findIndex((l) => /^\s*\[Timer\]\s*$/.test(l));
    if (timerHeader === -1) {
      throw new SystemdTimerError("TIMER_PARSE_ERROR", "timer 文件里没有 [Timer] 段");
    }
    insertAt = timerHeader + 1;
  }

  const out: string[] = [];
  lines.forEach((line, index) => {
    if (index === insertAt) out.push(...newLines);
    if (!removeIdx.has(index)) out.push(line);
  });
  // [Timer] 是文件最后一行时，插入点落在数组末尾之外
  if (insertAt >= lines.length) out.push(...newLines);
  return out.join("\n");
}

/** 让 systemd 重新读取单元文件，并确认 timer 能被正常解析 */
function reloadAndCheck(unit: string): void {
  systemctl(["daemon-reload"], 15000);
  const loadState = systemctl(["show", "-p", "LoadState", "--value", unit]).trim();
  if (loadState !== "loaded") {
    throw new Error(`timer 单元加载状态异常：${loadState || "unknown"}`);
  }
}

/**
 * 切换调度预设：备份 → 改写 timer 文件 → daemon-reload → 校验 → 重新启动 timer。
 * 任何一步失败都还原备份并再 reload 一次。原本未启用的 timer 不会被顺带启用。
 */
export function applySystemdIntervals(intervals: TimerInterval[]): SystemdTimerStatus {
  const unit = getTimerUnitName();
  const unitPath = getTimerFilePath();
  if (!unitPath) {
    throw new SystemdTimerError("TIMER_NOT_FOUND", `找不到 systemd timer 单元文件：${unit}`);
  }

  let original: string;
  try {
    original = fs.readFileSync(unitPath, "utf-8");
  } catch (err) {
    throw new SystemdTimerError("TIMER_READ_ERROR", errorMessage(err, "读取 timer 文件失败"));
  }
  const updated = renderTimerWithIntervals(original, intervals);

  const bakPath = `${unitPath}.bak`;
  const tmpPath = `${unitPath}.tmp`;
  try {
    fs.writeFileSync(bakPath, original, "utf-8");
    // 先写临时文件再改名，避免写到一半被 systemd 读到残缺内容
    fs.writeFileSync(tmpPath, updated, "utf-8");
    fs.renameSync(tmpPath, unitPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* 临时文件可能还没建出来 */
    }
    throw new SystemdTimerError("TIMER_WRITE_ERROR", errorMessage(err, "写入 timer 文件失败"));
  }

  const wasActive = isTimerActive();
  try {
    reloadAndCheck(unit);
    // 正在运行的 timer 需要重启才会按新时刻重新排期
    if (wasActive) systemctl(["restart", unit], 15000);
  } catch (err) {
    const message = errorMessage(err, "systemctl reload 失败");
    try {
      fs.writeFileSync(unitPath, original, "utf-8");
      // 原文件已写回，备份不再需要；放在 reload 之前删，reload 再失败也不会留下 .bak
      fs.unlinkSync(bakPath);
      systemctl(["daemon-reload"], 15000);
      if (wasActive) systemctl(["restart", unit], 15000);
    } catch {
      /* 回滚已尽力，原始报错更有价值，继续向上抛 */
    }
    throw new SystemdTimerError("RELOAD_ERROR", message);
  }

  try {
    fs.unlinkSync(bakPath);
  } catch {
    /* 备份清理失败不影响结果 */
  }

  return {
    loaded: isTimerActive(),
    unitPath,
    unitName: unit,
    schedule: parseTimerSchedule(updated),
  };
}

/** 启用并启动 / 停用并停止 timer，对应 launchd 的 load / unload */
export function setSystemdTimerEnabled(enabled: boolean): void {
  const unit = getTimerUnitName();
  if (!getTimerFilePath()) {
    throw new SystemdTimerError("TIMER_NOT_FOUND", `找不到 systemd timer 单元文件：${unit}`);
  }
  try {
    systemctl([enabled ? "enable" : "disable", "--now", unit], 15000);
  } catch (err) {
    throw new SystemdTimerError("SYSTEMCTL_ERROR", errorMessage(err, "systemctl 执行失败"));
  }
}
