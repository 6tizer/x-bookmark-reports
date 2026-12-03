/**
 * GET /api/data/export
 * Exports output/, cache/, database, and .env (API keys masked) as a tar.gz download.
 *
 * 不打包：凭据点文件（cache/.cf_browser_token 等，见 lib/data-safety.ts）、
 * 上层目录的 .env.twitter（X 登录凭据，本来就不在打包范围内）。
 */

import { NextResponse } from "next/server";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import Database from "better-sqlite3";
import dotenv from "dotenv";
import { getRepoRoot, getUiPackageRoot } from "@/lib/repo-root";
import { getCfBrowserTokenFallback, getCfAccountIdFallback } from "@/lib/config";
import {
  collectSecretValues,
  isSecretDbColumn,
  isSecretFileName,
  REDACTED_PLACEHOLDER,
  sanitizeEnvContent,
} from "@/lib/data-safety";
// 导出文件名按产品时区（Asia/Singapore）取日期，而非 UTC
import { localDateStamp } from "@/lib/format-date";

export const dynamic = "force-dynamic";

/** cpSync 过滤器：跳过凭据文件（目录本身放行，交给递归逐个判断） */
const skipSecretFiles = (src: string): boolean => !isSecretFileName(path.basename(src));

export async function GET(): Promise<Response> {
  try {
    const repoRoot = getRepoRoot();
    const uiRoot = getUiPackageRoot();
    const tmpDir = fs.mkdtempSync("/tmp/xbr-export-");

    // 1. Copy .env with masked API keys
    const envPath = path.join(repoRoot, ".env");
    if (fs.existsSync(envPath)) {
      const envContent = fs.readFileSync(envPath, "utf-8");
      fs.writeFileSync(path.join(tmpDir, ".env"), sanitizeEnvContent(envContent));
    }

    // 2. Copy database
    const dbPath = path.join(uiRoot, "data", "x_bookmarks.db");
    if (fs.existsSync(dbPath)) {
      const dbCopyDir = path.join(tmpDir, "data");
      fs.mkdirSync(dbCopyDir, { recursive: true });
      const dbCopy = path.join(dbCopyDir, "x_bookmarks.db");
      fs.copyFileSync(dbPath, dbCopy);
      // 2.5 脱敏副本 DB；脱敏失败宁可不导出数据库，也不能带着明文密钥打包
      if (!redactSecretsInDb(dbCopy, repoRoot)) {
        fs.rmSync(dbCopyDir, { recursive: true, force: true });
      }
    }

    // 3. Copy output/ (excluding 归档)
    const outputDir = path.join(repoRoot, "output");
    if (fs.existsSync(outputDir)) {
      const outputCopy = path.join(tmpDir, "output");
      fs.mkdirSync(outputCopy, { recursive: true });
      const entries = fs.readdirSync(outputDir);
      for (const entry of entries) {
        if (entry === "归档") continue;
        const src = path.join(outputDir, entry);
        const dst = path.join(outputCopy, entry);
        try {
          fs.cpSync(src, dst, { recursive: true, filter: skipSecretFiles });
        } catch {
          // skip files that can't be copied
        }
      }
    }

    // 4. Copy cache/ if exists（凭据点文件不打包）
    const cacheDir = path.join(repoRoot, "cache");
    if (fs.existsSync(cacheDir)) {
      fs.cpSync(cacheDir, path.join(tmpDir, "cache"), { recursive: true, filter: skipSecretFiles });
    }

    // 5. Create tar.gz
    const tarFile = `/tmp/xbr-export-${Date.now()}.tar.gz`;
    execSync(`cd "${tmpDir}" && tar -czf "${tarFile}" .`, { timeout: 60000 });

    // 6. Cleanup temp dir
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // 7. Stream file back
    const stat = fs.statSync(tarFile);
    const stream = fs.createReadStream(tarFile);

    // Clean up tar file after streaming
    stream.on("close", () => {
      try { fs.unlinkSync(tarFile); } catch { /* ignore */ }
    });

    return new Response(stream as unknown as ReadableStream, {
      status: 200,
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="x-bookmark-reports-export-${localDateStamp()}.tar.gz"`,
        "Content-Length": String(stat.size),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      { success: false, error: { code: "EXPORT_ERROR", message } },
      { status: 500 }
    );
  }
}

/** 读取 env 文件为键值对；不存在或解析失败返回空对象（不写 process.env） */
function readEnvFileQuietly(filePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(filePath)) return {};
    return dotenv.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return {};
  }
}

/**
 * 在副本 DB 中抹掉密钥：
 * 1) 所有表里列名像密钥的列（如 settings.notion_token）整列置为 ***REDACTED***；
 * 2) logs / activities 文本里出现的密钥原文（.env、上层 .env.twitter、cache 凭据文件）替换掉。
 * 仅作用于传入的副本路径，原库不会被修改。返回 false 表示脱敏没有完成。
 */
function redactSecretsInDb(dbPath: string, repoRoot: string): boolean {
  if (!fs.existsSync(dbPath)) return true;

  const secrets = collectSecretValues({
    ...readEnvFileQuietly(path.join(repoRoot, "..", ".env.twitter")),
    ...readEnvFileQuietly(path.join(repoRoot, ".env")),
  });
  for (const extra of [getCfBrowserTokenFallback(), getCfAccountIdFallback()]) {
    if (extra && extra.length >= 8 && !secrets.includes(extra)) secrets.push(extra);
  }

  let db: Database.Database;
  try {
    db = new Database(dbPath);
  } catch {
    return false;
  }

  try {
    // 副本不带 -wal 文件，改回 DELETE 日志模式，保证 VACUUM 结果落在主文件里
    db.pragma("journal_mode = DELETE");
    // UPDATE 后旧值仍留在空闲页里，必须开 secure_delete 并在最后 VACUUM
    db.pragma("secure_delete = ON");

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    for (const { name: table } of tables) {
      try {
        const cols = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all() as Array<{
          name: string;
        }>;
        for (const { name: col } of cols) {
          if (!isSecretDbColumn(col)) continue;
          const t = table.replace(/"/g, '""');
          const c = col.replace(/"/g, '""');
          db.prepare(`UPDATE "${t}" SET "${c}" = ? WHERE "${c}" IS NOT NULL AND "${c}" != ''`).run(
            REDACTED_PLACEHOLDER
          );
        }
      } catch {
        /* 单表失败不影响其余表 */
      }
    }

    // logs 表：message + detail 列（detail 可为 NULL，REPLACE 对 NULL 返回 NULL）
    try {
      for (const secret of secrets) {
        db.prepare(
          "UPDATE logs SET message = REPLACE(message, ?, '***REDACTED***'), detail = REPLACE(detail, ?, '***REDACTED***')"
        ).run(secret, secret);
      }
    } catch {
      /* logs 表可能不存在 */
    }

    // activities 表：message + metadata 列（metadata 可为 NULL）
    try {
      for (const secret of secrets) {
        db.prepare(
          "UPDATE activities SET message = REPLACE(message, ?, '***REDACTED***'), metadata = REPLACE(metadata, ?, '***REDACTED***')"
        ).run(secret, secret);
      }
    } catch {
      /* activities 表可能不存在 */
    }

    db.exec("VACUUM");
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}
