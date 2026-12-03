"use client";

/**
 * PipelineActions — 3 action cards; each runs via a Run button with an in-card confirm step
 */

import { useState } from "react";
import {
  RefreshCw,
  PenTool,
  CloudUpload,
  ChevronDown,
  Loader2,
  Play,
} from "lucide-react";
import type { PipelineOperationType } from "@/types/api";
import { useT } from "@/lib/i18n";

interface PipelineActionsProps {
  onTriggerSyncBookmarks: (opts?: {
    limit?: number;
    resume?: boolean;
  }) => Promise<void>;
  onTriggerArticlePipeline: (opts?: {
    mode?: "one" | "batch";
    tweetId?: string;
    limit?: number;
    resume?: boolean;
    model?: string;
  }) => Promise<void>;
  onTriggerNotionUpload: (opts?: {
    ids?: string;
    file?: string;
    limit?: number;
  }) => Promise<void>;
  isRunning: boolean;
  currentType: PipelineOperationType | null;
}

function ActionCard({
  label,
  icon,
  type,
  currentType,
  isRunning,
  onTrigger,
  children,
}: {
  label: string;
  icon: React.ReactNode;
  type: PipelineOperationType;
  currentType: PipelineOperationType | null;
  isRunning: boolean;
  onTrigger: () => void;
  children: React.ReactNode;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  // 两步确认：第一次点「运行」只进入待确认状态，避免误触真实运行
  const [confirming, setConfirming] = useState(false);
  const active = isRunning && currentType === type;

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <div className="flex items-center justify-between p-3">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          {active ? (
            <Loader2 size={16} className="animate-spin" />
          ) : (
            icon
          )}
          {active ? `${label}...` : label}
        </span>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          title={t("sync.actions.toggleOptions")}
          aria-label={t("sync.actions.toggleOptions")}
          aria-expanded={expanded}
          className="text-muted-foreground hover:text-foreground transition-colors"
        >
          <ChevronDown
            size={14}
            className={`transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      </div>
      {expanded && (
        <div className="border-t border-border p-3 space-y-2">
          {children}
          {confirming ? (
            <div className="space-y-2">
              <p className="text-[11px] text-muted-foreground">{t("sync.actions.confirmHint")}</p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    setConfirming(false);
                    onTrigger();
                  }}
                  className="rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50 transition-colors"
                >
                  {t("sync.actions.confirmRun")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  className="rounded-md border border-border bg-background px-3 py-1 text-xs font-medium hover:bg-muted transition-colors"
                >
                  {t("sync.actions.cancelRun")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={isRunning}
              onClick={() => setConfirming(true)}
              className="flex items-center gap-1 rounded-md border border-border bg-background px-3 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50 transition-colors"
            >
              <Play size={12} />
              {t("sync.actions.run")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function PipelineActions({
  onTriggerSyncBookmarks,
  onTriggerArticlePipeline,
  onTriggerNotionUpload,
  isRunning,
  currentType,
}: PipelineActionsProps) {
  const t = useT();
  const [syncLimit, setSyncLimit] = useState("");

  const [pipelineLimit, setPipelineLimit] = useState("");
  const [pipelineResume, setPipelineResume] = useState(true);
  const [pipelineModel, setPipelineModel] = useState("");

  const [notionIds, setNotionIds] = useState("");

  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold text-foreground">{t("sync.actions.title")}</h2>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {/* Sync Bookmarks */}
        <ActionCard
          label={t("sync.actions.syncBookmarks")}
          icon={<RefreshCw size={16} />}
          type="sync_bookmarks"
          currentType={currentType}
          isRunning={isRunning}
          onTrigger={() =>
            onTriggerSyncBookmarks({
              limit: syncLimit ? Number(syncLimit) : undefined,
            })
          }
        >
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              {t("sync.actions.limit")}
              <input
                type="number"
                min={1}
                value={syncLimit}
                onChange={(e) => setSyncLimit(e.target.value)}
                placeholder={t("sync.actions.limitAll")}
                className="w-20 rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
          </div>
        </ActionCard>

        {/* Run Pipeline */}
        <ActionCard
          label={t("sync.actions.runPipeline")}
          icon={<PenTool size={16} />}
          type="article_pipeline"
          currentType={currentType}
          isRunning={isRunning}
          onTrigger={() =>
            onTriggerArticlePipeline({
              mode: "batch",
              limit: pipelineLimit ? Number(pipelineLimit) : undefined,
              resume: pipelineResume,
              model: pipelineModel || undefined,
            })
          }
        >
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              {t("sync.actions.limit")}
              <input
                type="number"
                min={1}
                value={pipelineLimit}
                onChange={(e) => setPipelineLimit(e.target.value)}
                placeholder={t("sync.actions.limitAll")}
                className="w-20 rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
            <label
              className="flex items-center gap-2 text-xs text-muted-foreground"
              title={t("sync.actions.resumeTitle")}
            >
              <input
                type="checkbox"
                checked={pipelineResume}
                onChange={(e) => setPipelineResume(e.target.checked)}
                className="rounded"
              />
              {t("sync.actions.resume")}
            </label>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              {t("sync.actions.model")}
              <input
                type="text"
                value={pipelineModel}
                onChange={(e) => setPipelineModel(e.target.value)}
                placeholder={t("sync.actions.modelDefault")}
                className="w-24 rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
          </div>
        </ActionCard>

        {/* Upload to Notion */}
        <ActionCard
          label={t("sync.actions.uploadNotion")}
          icon={<CloudUpload size={16} />}
          type="notion_upload"
          currentType={currentType}
          isRunning={isRunning}
          onTrigger={() =>
            onTriggerNotionUpload({
              ids: notionIds || undefined,
            })
          }
        >
          <div className="space-y-2">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t("sync.actions.tweetIds")}
              <input
                type="text"
                value={notionIds}
                onChange={(e) => setNotionIds(e.target.value)}
                placeholder={t("sync.actions.tweetIdsPlaceholder")}
                className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
              />
            </label>
          </div>
        </ActionCard>
      </div>
    </div>
  );
}
