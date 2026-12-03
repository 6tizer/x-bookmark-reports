"use client";

/**
 * LoadError — 数据加载失败时的占位：错误信息 + 重试按钮（替代永久骨架屏）
 */

import { AlertCircle, RotateCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

interface LoadErrorProps {
  message?: string | null;
  onRetry?: () => void;
  className?: string;
}

export function LoadError({ message, onRetry, className }: LoadErrorProps) {
  const t = useT();
  return (
    <div
      role="alert"
      className={cn(
        "flex items-center gap-3 rounded-lg border border-red-200 bg-card p-4 text-sm dark:border-red-900/50",
        className
      )}
    >
      <AlertCircle size={16} className="shrink-0 text-red-500" />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">{t("dashboard.error.loadFailed")}</p>
        {message && (
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground" title={message}>
            {message}
          </p>
        )}
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-border px-2 text-xs font-medium hover:bg-muted transition-colors"
        >
          <RotateCw size={12} />
          {t("common.action.retry")}
        </button>
      )}
    </div>
  );
}
