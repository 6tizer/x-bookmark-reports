/**
 * pipeOutputToLogger — 子进程 stdout/stderr 写入 DB logs 表（三处 route 共用）
 */

import { createInterface } from "readline";
import type { ChildProcess } from "child_process";
import { createLog } from "@/lib/db";
import { parseLineLevelTag, parseStdoutLogLevel, parseStderrLogLevel } from "@/lib/pipeline-log";

type LogComponent = "coordinator" | "article_pipeline" | "notion_upload";

/** 将子进程 stdout/stderr 按行写入 SQLite logs 表 */
export function pipeOutputToLogger(child: ChildProcess, component: LogComponent): void {
  if (child.stdout) {
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const level = parseStdoutLogLevel(trimmed);
      try {
        createLog(component, level, trimmed.slice(0, 500), trimmed.length > 500 ? trimmed : undefined);
      } catch {
        /* ignore if DB not ready */
      }
    });
  }
  if (child.stderr) {
    const rl = createInterface({ input: child.stderr });
    // 异常栈中间的代码行没有任何标记，靠状态把整段都记为 error
    let inTraceback = false;
    rl.on("line", (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let level = parseStderrLogLevel(trimmed);
      // 链式异常说明行出现在上一段栈收尾之后、下一段 Traceback 之前
      const chainNote =
        /^(During handling of the above exception|The above exception was the direct cause)/.test(trimmed);
      if (/^Traceback \(most recent call last\)/.test(trimmed) || chainNote) {
        level = "error";
        inTraceback = true;
      } else if (inTraceback) {
        const indented = /^\s/.test(line);
        if (!indented && parseLineLevelTag(trimmed)) {
          // 栈已结束，下一条正常日志按自身级别
          inTraceback = false;
        } else {
          level = "error";
          // 栈以不缩进的 "XxxError: ..." 行收尾
          if (!indented) inTraceback = false;
        }
      }
      try {
        createLog(component, level, trimmed.slice(0, 500), trimmed.length > 500 ? trimmed : undefined);
      } catch {
        /* ignore */
      }
    });
  }
}
