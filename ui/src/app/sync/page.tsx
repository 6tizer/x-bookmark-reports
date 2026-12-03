"use client";

/**
 * Sync page — Pipeline Control Center
 */

import { AlertTriangle, X } from "lucide-react";
import { ClientLayout } from "@/components/layout/ClientLayout";
import { PipelineOverview } from "@/components/sync/PipelineOverview";
import { PipelineActions } from "@/components/sync/PipelineActions";
import { SyncTerminal } from "@/components/sync/SyncTerminal";
import { PipelineHistory } from "@/components/sync/PipelineHistory";
import { usePipeline, type PipelineTriggerError } from "@/hooks/usePipeline";
import { useT, type TFunction } from "@/lib/i18n";
import type { PipelineOperationType } from "@/types/api";

const ACTION_LABEL_KEYS = {
  sync_bookmarks: "sync.actions.syncBookmarks",
  article_pipeline: "sync.actions.runPipeline",
  notion_upload: "sync.actions.uploadNotion",
} as const satisfies Record<PipelineOperationType, string>;

function triggerErrorText(err: PipelineTriggerError, t: TFunction): string {
  if (err.code === "PIPELINE_BUSY") {
    return t("sync.error.busy", { holder: err.detail ?? "?" });
  }
  return t("sync.error.triggerFailed", {
    action: t(ACTION_LABEL_KEYS[err.type]),
    message: err.message,
  });
}

export default function SyncPage() {
  const t = useT();
  const {
    currentOperation,
    isRunning,
    triggerError,
    triggerSyncBookmarks,
    triggerArticlePipeline,
    triggerNotionUpload,
    clearCurrentOperation,
    clearTriggerError,
  } = usePipeline();

  return (
    <ClientLayout>
      <div className="space-y-6 max-w-5xl">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold text-foreground">
            {t("sync.title")}
          </h1>
        </div>

        <PipelineOverview />

        {triggerError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
          >
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            <span className="flex-1 whitespace-pre-wrap">{triggerErrorText(triggerError, t)}</span>
            <button
              type="button"
              onClick={clearTriggerError}
              title={t("sync.error.dismiss")}
              aria-label={t("sync.error.dismiss")}
              className="shrink-0 opacity-70 hover:opacity-100"
            >
              <X size={14} />
            </button>
          </div>
        )}

        <PipelineActions
          onTriggerSyncBookmarks={triggerSyncBookmarks}
          onTriggerArticlePipeline={triggerArticlePipeline}
          onTriggerNotionUpload={triggerNotionUpload}
          isRunning={isRunning}
          currentType={currentOperation?.type ?? null}
        />

        <SyncTerminal
          component={currentOperation?.component}
          startedAt={currentOperation?.startedAt}
          title={currentOperation?.type}
          onStop={clearCurrentOperation}
        />

        <PipelineHistory />
      </div>
    </ClientLayout>
  );
}
