"use client";

/**
 * CommandPalette — Cmd+K global search + navigation
 * Uses cmdk library
 *
 * 书签 / 文章结果来自真实接口（/api/bookmarks、/api/articles 的 search 参数），
 * 输入防抖 300ms，新输入会取消上一轮未完成的请求；搜索框为空时只显示导航。
 */

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import { useUIStore } from "@/store/useUIStore";
import {
  LayoutDashboard,
  Bookmark,
  RefreshCw,
  Newspaper,
  Settings,
  Search,
  Loader2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useT, type MessageKey } from "@/lib/i18n";

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_LIMIT = 5;

interface BookmarkHit {
  id: string;
  href: string;
  text: string;
  authorName: string;
}

interface ArticleHit {
  id: string;
  title: string;
}

interface ListPayload<T> {
  success?: boolean;
  data?: { items?: T[] } | null;
}

async function fetchItems<T>(endpoint: string, query: string, signal: AbortSignal): Promise<T[]> {
  const qs = new URLSearchParams({ search: query, limit: String(SEARCH_LIMIT) });
  const res = await fetch(`${endpoint}?${qs.toString()}`, { signal });
  const body = (await res.json().catch(() => ({}))) as ListPayload<T>;
  if (!res.ok || !body.success) return [];
  return body.data?.items ?? [];
}

// /reports 路由已删除（PR-3 死代码清理），导航条不再展示 Reports
const pageNavItems: { labelKey: MessageKey; href: string; icon: typeof LayoutDashboard }[] = [
  { labelKey: "common.nav.dashboard", href: "/", icon: LayoutDashboard },
  { labelKey: "common.nav.bookmarks", href: "/bookmarks", icon: Bookmark },
  { labelKey: "common.nav.sync", href: "/sync", icon: RefreshCw },
  { labelKey: "common.nav.articles", href: "/articles", icon: Newspaper },
  { labelKey: "common.nav.settings", href: "/settings", icon: Settings },
];

export function CommandPalette() {
  const { commandPaletteOpen, setCommandPaletteOpen } = useUIStore();
  const [search, setSearch] = useState("");
  const router = useRouter();
  const t = useT();
  const [bookmarkHits, setBookmarkHits] = useState<BookmarkHit[]>([]);
  const [articleHits, setArticleHits] = useState<ArticleHit[]>([]);
  const [isSearching, setIsSearching] = useState(false);

  useEffect(() => {
    const q = search.trim();
    if (!commandPaletteOpen || !q) {
      setBookmarkHits([]);
      setArticleHits([]);
      setIsSearching(false);
      return;
    }

    const controller = new AbortController();
    setIsSearching(true);
    const timer = setTimeout(async () => {
      try {
        const [bookmarks, articles] = await Promise.all([
          fetchItems<{
            id: string;
            tweetId?: string;
            text?: string;
            author?: { name?: string };
          }>("/api/bookmarks", q, controller.signal),
          fetchItems<{ id: string; title?: string }>("/api/articles", q, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setBookmarkHits(
          bookmarks.map((b) => ({
            id: b.id,
            href: `/bookmarks/${b.tweetId ?? b.id}`,
            text: b.text ?? "",
            authorName: b.author?.name ?? "",
          }))
        );
        setArticleHits(articles.map((a) => ({ id: a.id, title: a.title || a.id })));
      } catch {
        if (controller.signal.aborted) return;
        setBookmarkHits([]);
        setArticleHits([]);
      } finally {
        if (!controller.signal.aborted) setIsSearching(false);
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, commandPaletteOpen]);

  // Keyboard shortcut: Cmd+K / Ctrl+K
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
      }
      if (e.key === "Escape") {
        setCommandPaletteOpen(false);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [commandPaletteOpen, setCommandPaletteOpen]);

  const handleSelect = (href: string) => {
    router.push(href);
    setCommandPaletteOpen(false);
    setSearch("");
  };

  if (!commandPaletteOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[15vh]">
      <div
        className="w-full max-w-xl overflow-hidden rounded-lg border border-border bg-background shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 结果已由服务端按正文/作者搜索、导航项手动过滤，关掉 cmdk 自带的前端模糊过滤，否则会按 value 再筛一遍把命中项藏掉 */}
        <Command
          className="[&_[cmdk-input-wrapper]]:border-b [&_[cmdk-input-wrapper]]:border-border"
          loop
          shouldFilter={false}
        >
          <div className="flex items-center gap-2 px-3 border-b border-border">
            <Search size={16} className="text-muted-foreground shrink-0" />
            <Command.Input
              value={search}
              onValueChange={setSearch}
              placeholder={t("layout.palette.placeholder")}
              className="flex-1 h-11 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              autoFocus
            />
            {isSearching && (
              <Loader2
                size={14}
                className="animate-spin text-muted-foreground shrink-0"
                aria-label={t("layout.palette.searching")}
              />
            )}
          </div>

          <Command.List className="max-h-[60vh] overflow-y-auto p-2">
            {!isSearching && (
              <Command.Empty className="py-6 text-center text-sm text-muted-foreground">
                {t("layout.palette.empty")}
              </Command.Empty>
            )}

            {/* Navigation */}
            <Command.Group heading={t("layout.palette.group.navigation")}>
              {pageNavItems
                .map((item) => ({ ...item, label: t(item.labelKey) }))
                .filter((item) => {
                  // 同时匹配当前语言的名称和路由路径，中文界面下输入英文也能跳转
                  const q = search.toLowerCase();
                  return item.label.toLowerCase().includes(q) || item.href.includes(q);
                })
                .map((item) => (
                  <Command.Item
                    key={item.href}
                    onSelect={() => handleSelect(item.href)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm cursor-pointer",
                      "data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                    )}
                  >
                    <item.icon size={16} className="shrink-0 text-muted-foreground" />
                    <span>{item.label}</span>
                  </Command.Item>
                ))}
            </Command.Group>

            {/* Bookmarks */}
            {bookmarkHits.length > 0 && (
              <Command.Group heading={t("layout.palette.group.bookmarks")}>
                {bookmarkHits.map((b) => (
                  <Command.Item
                    key={b.id}
                    value={`bookmark:${b.id}`}
                    onSelect={() => handleSelect(b.href)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm cursor-pointer",
                      "data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                    )}
                  >
                    <Bookmark size={14} className="shrink-0 text-twitter-blue" />
                    <span className="flex-1 truncate">
                      {b.text.length > 60 ? `${b.text.slice(0, 60)}...` : b.text}
                    </span>
                    <span className="text-xs text-muted-foreground">{b.authorName}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {/* Articles */}
            {articleHits.length > 0 && (
              <Command.Group heading={t("layout.palette.group.articles")}>
                {articleHits.map((a) => (
                  <Command.Item
                    key={a.id}
                    value={`article:${a.id}`}
                    onSelect={() => handleSelect(`/articles/${a.id}`)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm cursor-pointer",
                      "data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                    )}
                  >
                    <Newspaper size={14} className="shrink-0 text-muted-foreground" />
                    <span className="truncate">{a.title}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>

          <div className="flex items-center gap-3 border-t border-border bg-muted px-3 py-1.5 text-[10px] text-muted-foreground">
            <span className="flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1">↑↓</kbd> {t("layout.palette.hint.navigate")}
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1">↵</kbd> {t("layout.palette.hint.select")}
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded border border-border bg-background px-1">esc</kbd> {t("layout.palette.hint.close")}
            </span>
          </div>
        </Command>
      </div>
    </div>
  );
}
