/**
 * POST /api/article-pipeline/run
 * Spawns bin/article_pipeline.py and pipes stdout/stderr to UI Logger.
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

export interface PipelineRunResponse {
  pid: number | undefined;
  startedAt: string;
  command: string[];
}

interface RunBody {
  mode?: "one" | "batch";
  tweetId?: string;
  model?: string;
  noResearch?: boolean;
  noWrite?: boolean;
  force?: boolean;
  limit?: number;
  resume?: boolean;
}

function resolvePython(repoRoot: string): string {
  const venvPy = path.join(repoRoot, ".venv", "bin", "python3");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function pipelineBusyResponse(): NextResponse<ApiResponse<PipelineRunResponse>> {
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
): Promise<NextResponse<ApiResponse<PipelineRunResponse>>> {
  try {
    const body = (await request.json()) as RunBody;
    const repoRoot = getRepoRoot();
    const script = path.join(repoRoot, "bin", "article_pipeline.py");
    if (!fs.existsSync(script)) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "NOT_FOUND", message: "article_pipeline.py not found" },
        },
        { status: 500 }
      );
    }

    const py = resolvePython(repoRoot);
    const args: string[] = [script];

    const mode = body.mode ?? (body.tweetId ? "one" : "batch");

    if (mode === "batch") {
      args.push("run-batch");
      if (body.limit && body.limit > 0) {
        args.push("--limit", String(body.limit));
      }
      // 未传时保持默认续跑；显式 false 才传 --no-resume（重跑已完成的文章）
      args.push(body.resume === false ? "--no-resume" : "--resume");
      if (body.force) args.push("--force");
      if (body.model) args.push("--model", body.model);
    } else {
      if (!body.tweetId) {
        return NextResponse.json(
          {
            success: false,
            data: null,
            error: { code: "BAD_REQUEST", message: "tweetId required for mode=one" },
          },
          { status: 400 }
        );
      }
      args.push("run-one", "--id", body.tweetId);
      if (body.force) args.push("--force");
      if (body.model) args.push("--model", body.model);
      if (body.noResearch) args.push("--no-research");
      if (body.noWrite) args.push("--no-write");
    }

    const lock = tryAcquirePipelineLock(`dashboard:article_pipeline:${mode}`);
    if (!lock) return pipelineBusyResponse();

    const startedAt = new Date().toISOString();
    // Stage 4：spawn 后立即写 last_run_started
    const articlePipelineStatePath = path.join(repoRoot, "output", ".article-pipeline-state.json");

    let child: ChildProcess;
    try {
      updateRunState(articlePipelineStatePath, {
        last_run_started: startedAt,
        last_run_status: "running",
      });
      child = spawn(py, args, {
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

    pipeOutputToLogger(child, "article_pipeline");

    // Stage 4：监听 exit / error 事件，写 last_run_finished + last_run_status
    child.on("exit", (code: number | null) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(articlePipelineStatePath, {
        last_run_finished: finishedAt,
        last_run_status: code === 0 ? "success" : "failed",
      });
    });
    child.on("error", (err: Error) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(articlePipelineStatePath, {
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
        command: [py, ...args],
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
