/**
 * GET /api/logs/stream
 * SSE endpoint — 推送 DB logs 表中自 since 以来的新增行给前端 SyncTerminal。
 * 每 1 秒轮询一次 listLogsSince，60 秒后自动关闭避免长连接堆积。
 *
 * Query params:
 *   component — 可选，过滤 logs.component（未提供则只推送 connected 帧）
 *   since     — 可选，ISO timestamp，默认 30s 前
 *   limit     — 可选，每次推送最多 N 条，默认 200
 *
 * 帧格式（标准 SSE，data 字段为 JSON）：
 *   data: {"type":"connected","since":"..."}             \n\n   启动时立即推送
 *   id: <timestamp>\ndata: {"type":"log","id":...,...}   \n\n   每条新日志
 *   id: <timestamp>\ndata: {"type":"closed",...}         \n\n   60s 到期
 *   data: {"type":"error","message":"..."}               \n\n   出错后关闭
 *
 * 断线续传：log / closed 帧的 SSE `id:` 是已推送到的日志 timestamp。EventSource 自动重连时
 * 会带 Last-Event-ID 请求头，服务端以它代替 URL 里的 since，避免把任务开始以来的日志重发一遍。
 * 续传按 timestamp >= Last-Event-ID 查询（同一毫秒可能有多条），重复的那几条由客户端按 id 去重。
 */

import { listLogsSince } from "@/lib/db";
import type { LogComponent, LogLevel } from "@/types/api";

// 必须用 Node.js runtime：SSE 长连接 + better-sqlite3 同步驱动需要 Node
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DEFAULT_SINCE_MS = 30_000; // 默认查询 30 秒以来的日志
const POLL_INTERVAL_MS = 1_000; // 每 1 秒轮询一次 DB
const MAX_LIFETIME_MS = 60_000; // 60 秒自动关闭，避免长连接堆积
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

interface SSEFrame {
  type: "connected" | "log" | "closed" | "error";
  // connected 帧
  since?: string;
  // log 帧
  id?: string;
  timestamp?: string;
  component?: string;
  level?: LogLevel;
  message?: string; // log 帧为日志内容；error 帧为错误描述
  detail?: string;
  // closed 帧
  reason?: string;
}

/** 把对象序列化为 SSE data: 行；eventId 会成为客户端的 lastEventId */
function serialize(frame: SSEFrame, eventId?: string): string {
  const idLine = eventId ? `id: ${eventId}\n` : "";
  return `${idLine}data: ${JSON.stringify(frame)}\n\n`;
}

/** 合法 ISO 时间才接受，防止任意字符串进 SQL 比较 */
function parseIso(value: string | null): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** 比 iso 早 1ms：listLogsSince 是严格大于，减 1ms 等价于 >= iso */
function oneMsBefore(iso: string): string {
  return new Date(Date.parse(iso) - 1).toISOString();
}

export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const componentRaw = searchParams.get("component");
  const component = (componentRaw as LogComponent | null) ?? undefined;
  const sinceParam = searchParams.get("since");
  const limitParam = parseInt(searchParams.get("limit") ?? String(DEFAULT_LIMIT), 10);
  const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : DEFAULT_LIMIT, 1), MAX_LIMIT);

  // 优先级：Last-Event-ID（自动重连续传）> since（客户端传 startedAt）> 30s 前
  const lastEventIso = parseIso(request.headers.get("last-event-id"));
  const initialSince = lastEventIso
    ? oneMsBefore(lastEventIso)
    : parseIso(sinceParam) ?? new Date(Date.now() - DEFAULT_SINCE_MS).toISOString();
  let sinceIso = initialSince;
  // 已推送且 timestamp 恰好等于 lastSentTs 的行 id；下一轮按 >= 查询时用来跳过它们
  let lastSentTs = lastEventIso ?? "";
  let sentAtLastTs = new Set<string>();

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let intervalId: ReturnType<typeof setInterval> | null = null;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const safeEnqueue = (chunk: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          // controller 已关闭或出错
          return false;
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (intervalId) clearInterval(intervalId);
        if (timeoutId) clearTimeout(timeoutId);
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      };

      // 1) 启动时立即推送 connected meta 帧
      safeEnqueue(serialize({ type: "connected", since: sinceIso }));

      // 2) 60 秒后自动关闭连接（客户端带 Last-Event-ID 重连续传）
      timeoutId = setTimeout(() => {
        safeEnqueue(serialize({ type: "closed", reason: "timeout_60s" }, lastSentTs || undefined));
        cleanup();
      }, MAX_LIFETIME_MS);

      // 3) 每 1 秒轮询 DB，推送新日志行
      intervalId = setInterval(() => {
        if (closed) return;
        // 没有 component 过滤则不查询（listLogsSince 必填 component）
        if (!component) return;

        try {
          const rows = listLogsSince(component, sinceIso, limit);
          if (rows.length === 0) return;

          // rows 按 id DESC 返回（最新在前），转成按 timestamp 正序推送
          const sorted = rows
            .slice()
            .reverse()
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
          for (const row of sorted) {
            if (row.timestamp === lastSentTs && sentAtLastTs.has(row.id)) continue;
            const ok = safeEnqueue(
              serialize(
                {
                  type: "log",
                  id: row.id,
                  timestamp: row.timestamp,
                  component: row.component,
                  level: row.level,
                  message: row.message,
                  detail: row.detail,
                },
                row.timestamp
              )
            );
            if (!ok) return;
            if (row.timestamp !== lastSentTs) {
              lastSentTs = row.timestamp;
              sentAtLastTs = new Set();
            }
            sentAtLastTs.add(row.id);
          }
          // 下一轮按 >= lastSentTs 查询：同一毫秒稍后写入的行不会因严格大于被漏掉
          if (lastSentTs) sinceIso = oneMsBefore(lastSentTs);
        } catch (err) {
          const message = err instanceof Error ? err.message : "Unknown error";
          safeEnqueue(serialize({ type: "error", message }));
          cleanup();
        }
      }, POLL_INTERVAL_MS);

      // 4) 客户端断开时清理 interval/timeout
      request.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      // 消费端取消（React 组件 unmount 时 EventSource.close() 触发）
      // ReadableStream cancel 由框架调用，无需在此额外清理（start 里的 abort 会处理）
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // 防止中间代理缓冲 SSE
    },
  });
}
