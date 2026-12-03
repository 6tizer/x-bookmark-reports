/**
 * 流水线单实例锁：与 auto_run.sh 共用 output/auto_run.lock（mkdir 原子建目录）。
 *
 * 目录内文件：
 *   pid   — 持有者进程号（Dashboard 发起的任务写子进程 pid）
 *   owner — 持有者标识（auto_run.sh 不写，视为 "auto_run"；Dashboard 写 "dashboard:<任务类型>"）
 *
 * 持有者判定必须与 auto_run.sh 的 _lock_holder_alive 保持一致：
 * pid 存活，且命令行里能看到流水线脚本名（防止 pid 回收误判）。
 */

import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { getRepoRoot } from "@/lib/repo-root";

const PIPELINE_CMD_PATTERN =
  /auto_run\.sh|coordinator\.py|article_pipeline\.py|upload_to_notion\.py|sync_bookmarks\.sh/;

export interface PipelineLockStatus {
  held: boolean;
  pid?: number;
  owner?: string;
}

export interface PipelineLockHandle {
  /** 子进程启动后把锁的 pid 换成子进程 pid，Dashboard 重启后锁仍能被正确判定 */
  setPid: (pid: number) => void;
  /** 只释放自己持有的锁；重复调用无副作用 */
  release: () => void;
}

export function getPipelineLockDir(): string {
  return path.join(getRepoRoot(), "output", "auto_run.lock");
}

function readProcessCommand(pid: number): string {
  // Linux 读 /proc，macOS 没有 /proc 时退回 ps
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").replace(/\0/g, " ");
  } catch {
    /* 非 Linux 或进程已退出 */
  }
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf-8",
      timeout: 3000,
    });
  } catch {
    return "";
  }
}

function isHolderAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return PIPELINE_CMD_PATTERN.test(readProcessCommand(pid));
}

function readLockFile(dir: string, name: string): string {
  try {
    return fs.readFileSync(path.join(dir, name), "utf-8").trim();
  } catch {
    return "";
  }
}

// mkdir 与写入子进程 pid 之间有空窗（pid 文件缺失，或暂时是 next-server 自身），刚建的锁一律视为被持有
const LOCK_STARTUP_GRACE_MS = 10_000;

export function getPipelineLockStatus(): PipelineLockStatus {
  const dir = getPipelineLockDir();
  let ageMs: number;
  try {
    ageMs = Date.now() - fs.statSync(dir).mtimeMs;
  } catch {
    return { held: false };
  }
  const pidText = readLockFile(dir, "pid");
  const pid = parseInt(pidText, 10);
  const owner = readLockFile(dir, "owner") || "auto_run";
  if (isHolderAlive(pid)) return { held: true, pid, owner };
  if (ageMs < LOCK_STARTUP_GRACE_MS) {
    return { held: true, pid: Number.isNaN(pid) ? undefined : pid, owner };
  }
  return { held: false };
}

export function isPipelineBusy(): boolean {
  return getPipelineLockStatus().held;
}

/**
 * 尝试拿锁。被有效持有时返回 null（调用方应返回 409）；
 * 锁目录存在但持有者已死（过期锁）时清掉再抢，与 auto_run.sh 的 acquire_lock 一致。
 */
export function tryAcquirePipelineLock(owner: string): PipelineLockHandle | null {
  const dir = getPipelineLockDir();
  fs.mkdirSync(path.dirname(dir), { recursive: true });

  const take = (): boolean => {
    try {
      fs.mkdirSync(dir);
      return true;
    } catch {
      return false;
    }
  };

  if (!take()) {
    if (isPipelineBusy()) return null;
    fs.rmSync(dir, { recursive: true, force: true });
    if (!take()) return null;
  }

  let currentPid = process.pid;
  let released = false;
  fs.writeFileSync(path.join(dir, "owner"), owner);
  fs.writeFileSync(path.join(dir, "pid"), String(currentPid));

  return {
    setPid(pid: number) {
      if (released) return;
      currentPid = pid;
      fs.writeFileSync(path.join(dir, "pid"), String(pid));
    },
    release() {
      if (released) return;
      released = true;
      // 锁已被别人（过期回收后）重新拿走时不能删
      if (parseInt(readLockFile(dir, "pid"), 10) !== currentPid) return;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
