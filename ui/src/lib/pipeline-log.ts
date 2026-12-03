/**
 * pipeline-log — 子进程 stdout/stderr 日志级别解析
 * 避免 Python logging 行里 Stats 字典含 'errors':0 / 'deep_failed':0 被误判为 error
 */

import type { LogLevel } from "@/types/api";

function levelFromTag(tag: string): LogLevel | null {
  switch (tag.toUpperCase()) {
    case "ERROR":
    case "CRITICAL":
    case "FATAL":
    case "FAIL":
      return "error";
    case "WARNING":
    case "WARN":
    case "PARTIAL":
      return "warn";
    case "INFO":
    case "DEBUG":
    case "OK":
    case "SKIP":
      return "info";
    default:
      return null;
  }
}

const LEVEL_TAGS = "DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL|FATAL";

// 行首可选的 Python asctime：2026-12-03 12:36:20,844
const ASCTIME = String.raw`(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[,.]\d+)?\s+)?`;

/**
 * 只认行首位置的级别标记，消息正文里出现的 [ERROR] 不算：
 * - `2026-12-03 12:36:20,844 [INFO] lib.coordinator: ...`（coordinator.py / article_pipeline.py 的 basicConfig）
 * - `2026-12-03 12:36:20,844 - name - WARNING - ...`
 * - `WARNING:root:...`（logging 默认格式）
 * - `  [WARN] ...` / `  [FAIL] ...` / `  [PARTIAL] ...`（upload_to_notion.py 的 print(..., file=sys.stderr)）
 * - `ERROR: ...`
 */
const LINE_LEVEL_PATTERNS: RegExp[] = [
  new RegExp(String.raw`^\s*${ASCTIME}\[(${LEVEL_TAGS}|FAIL|PARTIAL|OK|SKIP)\]`, "i"),
  new RegExp(String.raw`^\s*${ASCTIME}(?:\S+\s+-\s+)?(${LEVEL_TAGS})\s+-\s`, "i"),
  new RegExp(String.raw`^\s*(${LEVEL_TAGS}):`),
];

/** 解析行首级别标记；没有可识别标记时返回 null */
export function parseLineLevelTag(line: string): LogLevel | null {
  for (const re of LINE_LEVEL_PATTERNS) {
    const m = line.match(re);
    if (m) {
      const level = levelFromTag(m[1]);
      if (level) return level;
    }
  }
  return null;
}

/** 从 Python logging 标准格式行解析真实级别，例如 `...,093 [INFO] lib.coordinator: ...` */
export function parseStdoutLogLevel(line: string): LogLevel {
  const bracketMatch = line.match(/\[(DEBUG|INFO|WARNING|WARN|ERROR|CRITICAL)\]/i);
  if (bracketMatch) {
    const tag = bracketMatch[1].toUpperCase();
    if (tag === "ERROR" || tag === "CRITICAL") return "error";
    if (tag === "WARNING" || tag === "WARN") return "warn";
    return "info";
  }
  // 无标准 logging 标签时，仅对明确的异常栈标 error（不用宽泛的 fail/error 子串匹配）
  if (/^Traceback\b|^\s*File "|Exception:|Error:/.test(line)) return "error";
  return "info";
}

/**
 * Python logging 默认写 stderr，所以 stderr 不能一律算 error。
 * 无级别标记的行：异常栈（Traceback / File "..." / XxxError: / XxxException）记 error，
 * 其余记 info——这类行多是 tqdm 进度条、第三方库提示，标 warn 会让筛选里全是噪音。
 */
export function parseStderrLogLevel(line: string): LogLevel {
  const tagged = parseLineLevelTag(line);
  if (tagged) return tagged;
  if (/^Traceback\b|^\s*File "|^\s*\w*(Error|Exception)\b|\b\w+(Error|Exception):/.test(line)) {
    return "error";
  }
  return "info";
}
