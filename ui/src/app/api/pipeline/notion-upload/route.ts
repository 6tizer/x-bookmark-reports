/**
 * POST /api/pipeline/notion-upload
 * Spawns bin/upload_to_notion.py and pipes stdout/stderr to UI Logger.
 * Holds output/auto_run.lock for the whole run; returns 409 PIPELINE_BUSY if another run holds it.
 */

import { NextResponse } from "next/server";
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { getRepoRoot } from "@/lib/repo-root";
import { getChildProcessEnv } from "@/lib/config";
import { pipeOutputToLogger } from "@/lib/pipe-output-to-logger";
import { updateRunState } from "@/lib/fs-data";
import { getPipelineLockStatus, tryAcquirePipelineLock } from "@/lib/run-guard";
import type { ApiResponse } from "@/types/api";

interface NotionUploadRunResponse {
  pid: number | undefined;
  startedAt: string;
  command: string[];
}

interface NotionUploadBody {
  ids?: string;
  file?: string;
  limit?: number;
}

function resolvePython(repoRoot: string): string {
  const venvPy = path.join(repoRoot, ".venv", "bin", "python3");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function pipelineBusyResponse(): NextResponse<ApiResponse<NotionUploadRunResponse>> {
  const status = getPipelineLockStatus();
  const holder = `${status.owner ?? "unknown"} (pid ${status.pid ?? "?"})`;
  return NextResponse.json(
    {
      success: false,
      data: null,
      error: {
        code: "PIPELINE_BUSY",
        message: `Another pipeline run is in progress: ${holder}`,
        detail: holder,
      },
    },
    { status: 409 }
  );
}

export async function POST(
  request: Request
): Promise<NextResponse<ApiResponse<NotionUploadRunResponse>>> {
  try {
    const body = (await request.json()) as NotionUploadBody;
    const repoRoot = getRepoRoot();
    const script = path.join(repoRoot, "bin", "upload_to_notion.py");
    if (!fs.existsSync(script)) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "NOT_FOUND", message: "upload_to_notion.py not found" },
        },
        { status: 500 }
      );
    }

    const py = resolvePython(repoRoot);
    // 不带 --live / --dry-run：由 .env 的 NOTION_UPLOAD_LIVE 决定是否真实上传（设置页开关）
    const baseArgs: string[] = [script, "--mode", "finished"];
    if (body.limit && body.limit > 0) {
      baseArgs.push("--limit", String(body.limit));
    }

    // upload_to_notion.py 没有 --ids，只有单文件 --file；按 ID 上传时逐个换成 article-final 下的成品文件，
    // 且只允许指向 article-final 目录内，防止把服务器上任意文件传成 Notion 页面
    const finalDir = path.join(repoRoot, "output", "article-final");
    const targets: string[] = [];
    const invalid: string[] = [];
    const rawIds = (body.ids ?? "").split(/[\s,，]+/).filter(Boolean);
    if (body.file) rawIds.push(path.basename(body.file).replace(/\.md$/i, ""));
    for (const id of rawIds) {
      const filePath = path.join(finalDir, `${id}.md`);
      if (!/^\d{5,25}$/.test(id) || !fs.existsSync(filePath)) invalid.push(id);
      else if (!targets.includes(filePath)) targets.push(filePath);
    }
    if (invalid.length > 0) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: "BAD_REQUEST",
            message: `No finished article for: ${invalid.join(", ")}`,
            detail: invalid.join(","),
          },
        },
        { status: 400 }
      );
    }

    // 多个文件时用 bash 逐个调用；bash 命令行含脚本路径，run-guard / auto_run.sh 能把它识别为锁持有者
    const PER_FILE_SCRIPT =
      'py="$1"; shift; script="$1"; shift; rc=0; for f in "$@"; do "$py" "$script" --mode finished --file "$f" || rc=1; done; exit $rc';
    const cmd = targets.length > 1 ? "bash" : py;
    const args: string[] =
      targets.length > 1
        ? ["-c", PER_FILE_SCRIPT, "bash", py, script, ...targets]
        : targets.length === 1
          ? [...baseArgs, "--file", targets[0]]
          : baseArgs;

    const lock = tryAcquirePipelineLock("dashboard:notion_upload");
    if (!lock) return pipelineBusyResponse();

    const startedAt = new Date().toISOString();
    // Stage 4：spawn 后立即写 last_run_started（保留原 uploaded 数组不变）
    const notionFinishedStatePath = path.join(repoRoot, "output", ".notion-finished-state.json");

    let child: ChildProcess;
    try {
      updateRunState(notionFinishedStatePath, {
        last_run_started: startedAt,
        last_run_status: "running",
      });
      child = spawn(cmd, args, {
        cwd: repoRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: getChildProcessEnv(),
      });
    } catch (spawnErr) {
      lock.release();
      throw spawnErr;
    }
    if (child.pid) lock.setPid(child.pid);

    pipeOutputToLogger(child, "notion_upload");

    // Stage 4：监听 exit / error 事件，写 last_run_finished + last_run_status
    child.on("exit", (code: number | null) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(notionFinishedStatePath, {
        last_run_finished: finishedAt,
        last_run_status: code === 0 ? "success" : "failed",
      });
    });
    child.on("error", (err: Error) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(notionFinishedStatePath, {
        last_run_finished: finishedAt,
        last_run_status: "failed",
        last_run_error: err.message,
      });
    });

    child.unref();

    return NextResponse.json({
      success: true,
      data: {
        pid: child.pid,
        startedAt,
        command: [cmd, ...args],
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      {
        success: false,
        data: null,
        error: { code: "INTERNAL_ERROR", message, detail: String(err) },
      },
      { status: 500 }
    );
  }
}
