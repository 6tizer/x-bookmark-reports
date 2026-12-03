/**
 * Notion DB Stats — query Notion database for article counts by status.
 * Reads NOTION_TOKEN / NOTION_DB_ID from REPO_ROOT/.env via fs.
 * 5-minute in-memory cache (stale-while-revalidate, coalesced in-flight queries, 60s failure backoff).
 */

import * as fs from "fs";
import * as path from "path";
import { getRepoRoot } from "@/lib/repo-root";

export interface NotionDbStats {
  totalRecords: number;       // DB total → Finished in Notion
  articlesWritten: number;    // 已发布 + 已完成 → Articles Written
  pendingRewrite: number;     // 待处理 + 已提取 → Pending Rewrite
}

// ─────────────────────────────────────────────
// Env parsing
// ─────────────────────────────────────────────

function parseEnv(): { notionToken: string; notionDbId: string } | null {
  const envPath = path.join(getRepoRoot(), ".env");
  if (!fs.existsSync(envPath)) return null;
  try {
    const raw = fs.readFileSync(envPath, "utf-8");
    let notionToken = "";
    let notionDbId = "";
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const eqIdx = trimmed.indexOf("=");
      const key = trimmed.slice(0, eqIdx).trim();
      // 剥离首尾引号（单/双引号都支持），避免 .env 用 KEY="value" 包裹时
      // 把引号一并发送给上游 API 导致 401
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key === "NOTION_TOKEN") notionToken = val;
      if (key === "NOTION_DB_ID") notionDbId = val;
    }
    if (!notionToken || !notionDbId) return null;
    return { notionToken, notionDbId };
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// Notion API query with pagination
// ─────────────────────────────────────────────

const CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 15 * 1000;
// 约 31 页，每页正常 1–2 秒；整体超出则放弃，避免首个请求被无限拖住
const QUERY_TOTAL_BUDGET_MS = 90 * 1000;

const STATUS_PROPERTY = "状态";

const STATUS_PUBLISHED = "已发布";
const STATUS_COMPLETED = "已完成";
const STATUS_PENDING = "待处理";
const STATUS_EXTRACTED = "已提取";

interface NotionPage {
  id: string;
  properties: Record<string, unknown>;
}

interface NotionQueryResponse {
  results: NotionPage[];
  has_more: boolean;
  next_cursor: string | null;
}

async function queryAllPages(
  notionToken: string,
  notionDbId: string,
  filter?: Record<string, unknown>
): Promise<NotionPage[]> {
  const url = `https://api.notion.com/v1/databases/${notionDbId}/query`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${notionToken}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };

  let allPages: NotionPage[] = [];
  let hasMore = true;
  let nextCursor: string | null = null;
  const deadline = Date.now() + QUERY_TOTAL_BUDGET_MS;

  while (hasMore) {
    if (Date.now() > deadline) {
      throw new Error(`Notion query exceeded ${QUERY_TOTAL_BUDGET_MS}ms after ${allPages.length} records`);
    }
    const body: Record<string, unknown> = { page_size: 100 };
    if (filter) body.filter = filter;
    if (nextCursor) body.start_cursor = nextCursor;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let data: NotionQueryResponse;
    try {
      // cache: "no-store" 必须加：Next.js 14 会把 Route Handler 里的 fetch 结果写进
      // .next/cache/fetch-cache（磁盘 Data Cache），跨构建/重启复用，导致 Dashboard 的
      // Notion 计数长期停在旧快照（B-DASHBOARD-STALE-BUILD 真因：不是旧构建，是 fetch 缓存）
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        cache: "no-store",
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Notion API ${res.status}: ${await res.text()}`);
      }

      data = (await res.json()) as NotionQueryResponse;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`Notion API request timed out after ${FETCH_TIMEOUT_MS}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    allPages = allPages.concat(data.results || []);
    hasMore = data.has_more;
    nextCursor = data.next_cursor;
  }

  return allPages;
}

function getStatusFromPage(page: NotionPage): string {
  const prop = page.properties[STATUS_PROPERTY];
  if (!prop || typeof prop !== "object") return "";
  const select = (prop as { select?: { name?: string } }).select;
  return select?.name ?? "";
}

// ─────────────────────────────────────────────
// Cache (5 minutes, stale-while-revalidate)
// ─────────────────────────────────────────────

let cachedStats: NotionDbStats | null = null;
let cachedAt = 0;
// 侧边栏与首页会同时请求统计接口，共用同一个在途查询，避免各自翻一遍 Notion
let inflight: Promise<NotionDbStats | null> | null = null;
let lastFailureAt = 0;

// fetchNotionDbStats 内部吞掉所有错误，后台刷新不会产生未处理的 rejection
function refreshNotionDbStats(): Promise<NotionDbStats | null> {
  if (!inflight) {
    inflight = fetchNotionDbStats().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/**
 * 有缓存时总是立即返回（过期则后台刷新）；无缓存时等待查询。
 * 查询失败后 FAILURE_TTL_MS 内不再重试，返回旧值或 null（null 表示数值未知）。
 */
export async function getNotionDbStats(): Promise<NotionDbStats | null> {
  const now = Date.now();
  const inFailureBackoff = now - lastFailureAt < FAILURE_TTL_MS;
  if (cachedStats) {
    if (now - cachedAt >= CACHE_TTL_MS && !inFailureBackoff) void refreshNotionDbStats();
    return cachedStats;
  }
  if (inFailureBackoff) return null;
  return refreshNotionDbStats();
}

async function fetchNotionDbStats(): Promise<NotionDbStats | null> {
  const env = parseEnv();
  if (!env) return null;

  try {
    const pages = await queryAllPages(env.notionToken, env.notionDbId);

    let articlesWritten = 0;
    let pendingRewrite = 0;

    for (const page of pages) {
      const status = getStatusFromPage(page);
      if (status === STATUS_PUBLISHED || status === STATUS_COMPLETED) {
        articlesWritten++;
      } else if (status === STATUS_PENDING || status === STATUS_EXTRACTED) {
        pendingRewrite++;
      }
    }

    const stats: NotionDbStats = {
      totalRecords: pages.length,
      articlesWritten,
      pendingRewrite,
    };

    cachedStats = stats;
    cachedAt = Date.now();
    lastFailureAt = 0;
    return stats;
  } catch (err) {
    // 之前 catch 静默吞错，导致 Dashboard totalArticlesNotion=0 难以排查
    console.error(
      "[notion-stats] queryAllPages failed:",
      err instanceof Error ? `${err.message}` : String(err)
    );
    lastFailureAt = Date.now();
    return null;
  }
}
