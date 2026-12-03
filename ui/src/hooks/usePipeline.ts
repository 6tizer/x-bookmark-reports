"use client";

import { useCallback, useState } from "react";
import type { LogComponent, PipelineOperation, PipelineOperationType } from "@/types/api";

/** 触发失败的原因（接口返回的 error，或网络异常）；由页面负责本地化显示 */
export interface PipelineTriggerError {
  type: PipelineOperationType;
  /** 接口 error.code（如 PIPELINE_BUSY），网络异常时为 NETWORK_ERROR */
  code: string;
  message: string;
  detail?: string;
}

interface UsePipelineReturn {
  currentOperation: PipelineOperation | null;
  isRunning: boolean;
  /** 最近一次触发失败的原因；新触发或手动 clear 时清空 */
  triggerError: PipelineTriggerError | null;

  triggerSyncBookmarks: (opts?: {
    limit?: number;
    resume?: boolean;
  }) => Promise<void>;
  triggerArticlePipeline: (opts?: {
    mode?: "one" | "batch";
    tweetId?: string;
    limit?: number;
    resume?: boolean;
    model?: string;
  }) => Promise<void>;
  triggerNotionUpload: (opts?: {
    ids?: string;
    file?: string;
    limit?: number;
  }) => Promise<void>;
  // spawn 后保留 currentOperation 让 SyncTerminal 持续订阅 SSE；
  // 用户手动 clear 或新 trigger 时才清空
  clearCurrentOperation: () => void;
  clearTriggerError: () => void;
}

export function usePipeline(): UsePipelineReturn {
  const [currentOperation, setCurrentOperation] =
    useState<PipelineOperation | null>(null);
  const [triggerError, setTriggerError] = useState<PipelineTriggerError | null>(null);

  // 手动清除 currentOperation（让 SyncTerminal 关闭 SSE）
  const clearCurrentOperation = useCallback(() => {
    setCurrentOperation(null);
  }, []);

  const clearTriggerError = useCallback(() => {
    setTriggerError(null);
  }, []);

  const runTrigger = useCallback(
    async (
      type: PipelineOperationType,
      component: LogComponent,
      endpoint: string,
      body: Record<string, unknown>
    ) => {
      const op: PipelineOperation = {
        type,
        startedAt: new Date().toISOString(),
        status: "running",
        command: [],
        component,
      };
      setTriggerError(null);
      setCurrentOperation(op);

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = await res.json();

        if (!json.success) {
          setCurrentOperation(null);
          setTriggerError({
            type,
            code: json.error?.code ?? `HTTP_${res.status}`,
            message: json.error?.message ?? res.statusText,
            detail: json.error?.detail,
          });
          return;
        }

        // 保留 currentOperation 让 SyncTerminal 持续订阅 SSE 直到用户手动 clear
        setCurrentOperation({
          ...op,
          pid: json.data?.pid,
          command: json.data?.command ?? [],
        });
      } catch (err) {
        setCurrentOperation(null);
        setTriggerError({
          type,
          code: "NETWORK_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
    []
  );

  const triggerSyncBookmarks = useCallback(
    (opts?: { limit?: number; resume?: boolean }) =>
      runTrigger("sync_bookmarks", "coordinator", "/api/pipeline/coordinator", {
        limit: opts?.limit,
        resume: opts?.resume,
      }),
    [runTrigger]
  );

  const triggerArticlePipeline = useCallback(
    (opts?: {
      mode?: "one" | "batch";
      tweetId?: string;
      limit?: number;
      resume?: boolean;
      model?: string;
    }) =>
      runTrigger("article_pipeline", "article_pipeline", "/api/article-pipeline/run", {
        mode: opts?.mode,
        tweetId: opts?.tweetId,
        limit: opts?.limit,
        resume: opts?.resume,
        model: opts?.model,
      }),
    [runTrigger]
  );

  const triggerNotionUpload = useCallback(
    (opts?: { ids?: string; file?: string; limit?: number }) =>
      runTrigger("notion_upload", "notion_upload", "/api/pipeline/notion-upload", {
        ids: opts?.ids,
        file: opts?.file,
        limit: opts?.limit,
      }),
    [runTrigger]
  );

  return {
    currentOperation,
    isRunning: currentOperation !== null,
    triggerError,
    triggerSyncBookmarks,
    triggerArticlePipeline,
    triggerNotionUpload,
    clearCurrentOperation,
    clearTriggerError,
  };
}
