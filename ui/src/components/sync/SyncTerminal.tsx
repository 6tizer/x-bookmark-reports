"use client";

/**
 * SyncTerminal — Terminal-style log output
 * 通过 SSE 订阅 /api/logs/stream?component=X&since=Y，渲染子进程实时输出。
 * 进程结束（component 变 undefined）时关闭 EventSource 并清空日志。
 */

import { useRef, useEffect, useState } from "react";
import { Copy, Check, Square } from "lucide-react";
import { useT } from "@/lib/i18n";
// 终端时间与其余页面一致，按产品时区显示
import { formatDateTime } from "@/lib/format-date";

interface SyncTerminalProps {
  /** 订阅哪个 component 的 SSE；未设置时只显示空状态 */
  component?: string;
  /** 进程开始时间 ISO，用作 SSE since 参数 */
  startedAt?: string;
  title?: string;
  /** 用户点 Stop 按钮时调用，由父组件清空 currentOperation 触发 SSE 关闭 */
  onStop?: () => void;
}

const MAX_LOGS = 200;

/** 把 SSE 推送的 log 帧格式化为终端展示行：[HH:MM:SS] [LEVEL] message */
function formatLogLine(entry: {
  timestamp?: string;
  level?: string;
  message?: string;
}): string {
  // formatDateTime 输出 "YYYY/MM/DD HH:MM:SS"，终端只取时分秒
  const ts = formatDateTime(entry.timestamp, "").slice(-8) || "--:--:--";
  const level = (entry.level ?? "info").toUpperCase();
  return `[${ts}] [${level}] ${entry.message ?? ""}`;
}

/** 按终端行内 [LEVEL] 标签着色，避免 message 里 errors:0 被误判为红色 */
function parseLogColor(log: string): React.ReactNode {
  const levelMatch = log.match(/^\[[^\]]+\] \[([A-Z]+)\]/);
  const level = levelMatch?.[1]?.toUpperCase();

  if (level === "ERROR") {
    return <span className="text-red-400">{log}</span>;
  }
  if (level === "WARN" || level === "WARNING") {
    return <span className="text-yellow-400">{log}</span>;
  }
  if (/完成|成功|COMPLETE/i.test(log)) {
    return <span className="text-green-400">{log}</span>;
  }
  return <span className="text-gray-300">{log}</span>;
}

export function SyncTerminal({ component, startedAt, title, onStop }: SyncTerminalProps) {
  const t = useT();
  const bottomRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  // 内部 state：保留最近 200 条滑动窗口
  const [logs, setLogs] = useState<string[]>([]);

  // 监听 component 变化：订阅 / 关闭 EventSource
  useEffect(() => {
    // 进程未启动：清空日志，不订阅
    if (!component) {
      setLogs([]);
      return;
    }

    // since 参数：用 startedAt，否则默认 30s 前
    const since = startedAt ?? new Date(Date.now() - 30_000).toISOString();
    const url = `/api/logs/stream?component=${encodeURIComponent(component)}&since=${encodeURIComponent(since)}`;

    // 切换 component 时重置日志窗口
    setLogs([]);

    // 服务端续传按 timestamp >= Last-Event-ID 查询，边界上的几条会重发，按日志行 id 去重
    const seenIds = new Set<string>();
    const seenOrder: string[] = [];

    let es: EventSource | null;
    try {
      es = new EventSource(url);
    } catch {
      return;
    }

    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data) as {
          type?: string;
          id?: string;
          timestamp?: string;
          level?: string;
          message?: string;
        };
        // 忽略 meta 帧（connected / closed / error），只渲染 log 帧
        if (data.type && data.type !== "log") return;
        if (data.id) {
          if (seenIds.has(data.id)) return;
          seenIds.add(data.id);
          seenOrder.push(data.id);
          if (seenOrder.length > MAX_LOGS * 5) seenIds.delete(seenOrder.shift()!);
        }
        const line = formatLogLine(data);
        setLogs((prev) => {
          const next = [...prev, line];
          // 滑动窗口：保留最近 200 条
          return next.length > MAX_LOGS ? next.slice(next.length - MAX_LOGS) : next;
        });
      } catch {
        /* JSON 解析失败则忽略该帧 */
      }
    };

    // onerror 不主动 close：EventSource 自动重连并带上 Last-Event-ID，服务端从断点续传

    return () => {
      // 进程结束或组件 unmount：关闭连接
      es?.close();
    };
  }, [component, startedAt]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs]);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(logs.join("\n"));
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const displayTitle = title ?? "sync.log";

  return (
    <div className="rounded-lg border border-border bg-[#1e1e1e] overflow-hidden">
      <div className="flex items-center justify-between border-b border-[#333] px-3 py-1.5">
        <span className="text-[11px] text-gray-400 font-mono">{displayTitle}</span>
        <div className="flex items-center gap-3">
          {onStop && component && (
            <button
              type="button"
              onClick={onStop}
              className="flex items-center gap-1 rounded border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[11px] font-medium text-red-400 hover:bg-red-500/20 transition-colors"
              title={t("sync.terminal.stopTitle")}
            >
              <Square size={11} fill="currentColor" />
              {t("sync.terminal.stop")}
            </button>
          )}
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 text-[11px] text-gray-400 hover:text-white transition-colors"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? t("common.action.copied") : t("common.action.copy")}
          </button>
        </div>
      </div>
      <div className="max-h-[300px] overflow-y-auto p-3 font-mono text-xs leading-relaxed space-y-0.5">
        {logs.length === 0 ? (
          <p className="text-gray-500 italic">{t("sync.terminal.waiting")}</p>
        ) : (
          logs.map((log, i) => (
            <div key={i} className="break-all">
              {parseLogColor(log)}
            </div>
          ))
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
