"use client";

/**
 * Dashboard page — StatCards + Pipeline + ActivityFeed
 */

import { useCallback, useEffect, useState } from "react";
import { ClientLayout } from "@/components/layout/ClientLayout";
import { StatCards } from "@/components/dashboard/StatCards";
import { Pipeline } from "@/components/dashboard/Pipeline";
import { ActivityFeed } from "@/components/dashboard/ActivityFeed";
import {
  getDashboardStats,
  getDashboardActivity,
  getRettiwtStatus,
  getBatchProgress as fetchBatchProgress,
} from "@/lib/api";
import type { BatchProgress, DashboardStats, ActivityItem, RettiwtStatus } from "@/types/api";
import { useT } from "@/lib/i18n";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export default function DashboardPage() {
  const t = useT();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [rettiwtStatus, setRettiwtStatus] = useState<RettiwtStatus | null>(null);
  const [batchProgress, setBatchProgress] = useState<BatchProgress | null>(null);

  // 各区块独立加载：任一接口失败只影响自己的区块，并显示错误 + 重试（B-STATS-ERROR-AS-SKELETON）
  const loadStats = useCallback(async () => {
    setStatsLoading(true);
    setStatsError(null);
    try {
      setStats(await getDashboardStats());
    } catch (err) {
      setStatsError(errorText(err));
    } finally {
      setStatsLoading(false);
    }
  }, []);

  const loadActivity = useCallback(async () => {
    setActivityLoading(true);
    setActivityError(null);
    try {
      setActivities((await getDashboardActivity(10)).items);
    } catch (err) {
      setActivityError(errorText(err));
    } finally {
      setActivityLoading(false);
    }
  }, []);

  const loadProgress = useCallback(async () => {
    try {
      const p = await fetchBatchProgress();
      setBatchProgress(p);
    } catch {
      setBatchProgress(null);
    }
  }, []);

  useEffect(() => {
    void loadStats();
    void loadActivity();
    void loadProgress();
    getRettiwtStatus()
      .then(setRettiwtStatus)
      .catch(() => {
        /* 版本检查失败不影响首页 */
      });
  }, [loadStats, loadActivity, loadProgress]);

  useEffect(() => {
    if (!batchProgress?.isRunning) return;
    const timer = setInterval(() => {
      void loadProgress();
    }, 5000);
    return () => clearInterval(timer);
  }, [batchProgress?.isRunning, loadProgress]);

  return (
    <ClientLayout>
      <div className="space-y-6 max-w-6xl">
        <h1 className="text-xl font-bold text-foreground">{t("common.nav.dashboard")}</h1>

        <StatCards
          stats={stats}
          isLoading={statsLoading}
          rettiwt={rettiwtStatus}
          error={statsError}
          onRetry={loadStats}
        />

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <Pipeline
              pipeline={stats?.pipeline || null}
              batchProgress={batchProgress}
              isLoading={statsLoading}
              onRefreshProgress={loadProgress}
              error={statsError}
              onRetry={loadStats}
            />
          </div>
          <div>
            <ActivityFeed
              activities={activities}
              isLoading={activityLoading}
              error={activityError}
              onRetry={loadActivity}
            />
          </div>
        </div>
      </div>
    </ClientLayout>
  );
}
