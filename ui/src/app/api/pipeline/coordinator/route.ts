/**
 * POST /api/pipeline/coordinator
 * Sync Bookmarks: runs sync_bookmarks.sh first, then coordinator.py --deep-batch,
 * serialized inside one detached bash child.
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

export const dynamic = "force-dynamic";

interface CoordinatorRunResponse {
  pid: number | undefined;
  startedAt: string;
  command: string[];
}

interface CoordinatorBody {
  limit?: number;
  resume?: boolean;
  full?: boolean;
  skipSync?: boolean;
}

// 位置参数：$1 同步脚本工作目录，$2 sync_bookmarks.sh 路径（空串表示跳过），$3 仓库根，其余为 coordinator 命令。
// 同步失败只告警、继续跑 coordinator（与原 execSync 逻辑一致）；最后用 exec 让 coordinator 接管同一 pid，
// 锁里记录的 pid 在两个阶段的命令行都含流水线脚本名，run-guard 与 auto_run.sh 都能识别。
const CHAIN_SCRIPT = `
sync_dir="$1"; sync_script="$2"; repo_dir="$3"; shift 3
if [ -n "$sync_script" ]; then
  echo "[INFO] Running sync_bookmarks.sh to fetch new bookmarks..."
  if command -v timeout >/dev/null 2>&1; then
    (cd "$sync_dir" && timeout 120 bash "$sync_script") 2>&1
  else
    (cd "$sync_dir" && bash "$sync_script") 2>&1
  fi
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "[INFO] sync_bookmarks.sh completed successfully"
  else
    echo "[WARN] sync_bookmarks.sh failed (exit=$rc). Proceeding to coordinator anyway."
  fi
fi
cd "$repo_dir" || exit 1
exec "$@"
`;

function resolvePython(repoRoot: string): string {
  const venvPy = path.join(repoRoot, ".venv", "bin", "python3");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function pipelineBusyResponse(): NextResponse<ApiResponse<CoordinatorRunResponse>> {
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
): Promise<NextResponse<ApiResponse<CoordinatorRunResponse>>> {
  try {
    const body = (await request.json()) as CoordinatorBody;
    const repoRoot = getRepoRoot();
    const script = path.join(repoRoot, "bin", "coordinator.py");
    if (!fs.existsSync(script)) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "NOT_FOUND", message: "coordinator.py not found" },
        },
        { status: 500 }
      );
    }

    const py = resolvePython(repoRoot);
    const coordinatorArgs: string[] = [script, "--deep-batch"];
    if (body.limit && body.limit > 0) {
      coordinatorArgs.push("--limit", String(body.limit));
    }
    if (body.resume === false) coordinatorArgs.push("--no-resume");
    if (body.full) coordinatorArgs.push("--full");

    const parentDir = path.dirname(repoRoot);
    const syncScript = path.join(parentDir, "sync_bookmarks.sh");
    const skipSync = body.skipSync === true || !fs.existsSync(syncScript);

    const lock = tryAcquirePipelineLock("dashboard:coordinator");
    if (!lock) return pipelineBusyResponse();

    const startedAt = new Date().toISOString();
    // Stage 4：spawn 后立即写 last_run_started，解决 B-SYNC-DEEP-TIMESTAMP-MISLEADING
    // 即使 Next.js 进程随后重启，state 文件仍保留「started 但无 finished」的中断信号
    const deepRunStatePath = path.join(repoRoot, "output", ".deep-run-state.json");
    const bashArgs = [
      "-c",
      CHAIN_SCRIPT,
      "xbr-coordinator",
      parentDir,
      skipSync ? "" : syncScript,
      repoRoot,
      py,
      ...coordinatorArgs,
    ];

    let child: ChildProcess;
    try {
      updateRunState(deepRunStatePath, {
        last_run_started: startedAt,
        last_run_status: "running",
      });
      child = spawn("bash", bashArgs, {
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

    pipeOutputToLogger(child, "coordinator");

    // Stage 4：监听 exit / error 事件，写 last_run_finished + last_run_status
    // 注意：detached + unref 后事件回调仍可触发（Node.js detached child 不影响事件回调）
    // 但若 Next.js 进程在 child exit 前重启，回调丢失——可接受（state 残留 started 无 finished；
    // 锁里是子进程 pid，子进程退出后会被当作过期锁回收）
    child.on("exit", (code: number | null) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(deepRunStatePath, {
        last_run_finished: finishedAt,
        last_run_status: code === 0 ? "success" : "failed",
      });
    });
    child.on("error", (err: Error) => {
      lock.release();
      const finishedAt = new Date().toISOString();
      updateRunState(deepRunStatePath, {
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
        command: [py, ...coordinatorArgs],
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
