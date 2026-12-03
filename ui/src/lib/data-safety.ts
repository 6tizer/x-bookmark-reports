/**
 * 数据导出 / 清空共用的敏感信息判定规则。
 *
 * - 导出：.env 按键名模式脱敏，凭据点文件不打包，数据库副本按列名模式脱敏
 * - 清空：凭据点文件与流水线锁永远不删
 *
 * 规则用模式匹配而非固定名单：新增密钥时不用记得来这里补名单。
 */

import { maskApiKey } from "@/lib/config";

/** .env 键名：宁可多遮（如 AUTHOR_*），不能漏 */
const SECRET_ENV_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|COOKIE)/i;

/** 不符合上面模式、但同样不该外传的键 */
const SECRET_ENV_KEY_NAMES = new Set(["CF_ACCOUNT_ID"]);

/**
 * 数据库列名按下划线分段匹配：只用子串匹配会把 author_name 当成 AUTH 列。
 */
const SECRET_DB_COLUMN_SEGMENTS = new Set([
  "key",
  "token",
  "secret",
  "password",
  "passwd",
  "pass",
  "auth",
  "cookie",
  "cookies",
  "credential",
  "credentials",
]);

/** 已知的凭据文件（cache/ 下唯一副本，删了无法恢复） */
const SECRET_FILE_NAMES = new Set([".cf_browser_token", ".cf_account_id"]);

const SECRET_FILE_NAME_PATTERN = /(token|secret|key|cookie|credential|password|auth|account_id)/i;

/** output/ 下永远不能被清空接口删除的条目（auto_run.sh 与 Dashboard 共用的单实例锁） */
export const PROTECTED_OUTPUT_ENTRIES = new Set(["归档", "auto_run.lock"]);

export const REDACTED_PLACEHOLDER = "***REDACTED***";

export function isSecretEnvKey(name: string): boolean {
  return SECRET_ENV_KEY_NAMES.has(name) || SECRET_ENV_KEY_PATTERN.test(name);
}

export function isSecretDbColumn(name: string): boolean {
  return name
    .toLowerCase()
    .split(/[_\-.]/)
    .some((seg) => SECRET_DB_COLUMN_SEGMENTS.has(seg));
}

/** 按文件名判断是否凭据文件：已知名单 + 所有名字含 token/secret/key/cookie 等的点文件 + .env 系列 */
export function isSecretFileName(baseName: string): boolean {
  if (SECRET_FILE_NAMES.has(baseName)) return true;
  if (!baseName.startsWith(".")) return false;
  if (baseName === ".env" || baseName.startsWith(".env.")) return true;
  return SECRET_FILE_NAME_PATTERN.test(baseName);
}

/** 把 URL 里的 user:pass@ 换成 user:****@（PROXY 等非密钥键也可能带凭据） */
export function scrubUrlCredentials(value: string): string {
  return value.replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, "$1$2:****@");
}

function stripQuotes(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** .env 文本逐行脱敏：注释、空行、非密钥键原样保留（仅清掉 URL 内嵌凭据） */
export function sanitizeEnvContent(content: string): string {
  return content
    .split("\n")
    .map((line) => {
      const m = line.match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$/);
      if (!m) return line;
      const [, prefix, key, eq, rawVal] = m;
      if (isSecretEnvKey(key)) {
        const val = stripQuotes(rawVal);
        return `${prefix}${key}${eq}"${maskApiKey(val)}"`;
      }
      return `${prefix}${key}${eq}${scrubUrlCredentials(rawVal)}`;
    })
    .join("\n");
}

/** 从已解析的 env 键值里挑出需要在数据库副本中抹掉的密钥原文 */
export function collectSecretValues(env: Record<string, string | undefined>): string[] {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (!v || !isSecretEnvKey(k)) continue;
    const val = v.trim();
    if (val.length >= 8) out.add(val);
  }
  return Array.from(out);
}
