"use client";

/**
 * LLMSettings — DeepSeek, xAI, Search (SearXNG/Firecrawl), Exa
 */

import { useState, useEffect } from "react";
import { Save, Eye, EyeOff } from "lucide-react";
import type { Settings, UpdateSettingsRequest, ApiKeyName } from "@/types/api";
import { useT } from "@/lib/i18n";
import { renderRich } from "@/lib/i18n/rich";

interface LLMSettingsProps {
  settings: Settings | null;
  isLoading: boolean;
  isSaving: boolean;
  onSave: (request: UpdateSettingsRequest) => Promise<void>;
  onUpdateApiKey: (request: { keyName: ApiKeyName; apiKey: string }) => Promise<void>;
}

function ApiKeyField({
  label,
  maskedValue,
  keyName,
  onSave,
}: {
  label: string;
  maskedValue: string;
  keyName: ApiKeyName;
  onSave: (keyName: ApiKeyName, rawValue: string) => void;
}) {
  const t = useT();
  const [showKey, setShowKey] = useState(false);
  const [revealedValue, setRevealedValue] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [isEditing, setIsEditing] = useState(false);
  const [isRevealing, setIsRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);

  const handleToggleReveal = async () => {
    setRevealError(null);
    if (showKey) {
      setShowKey(false);
      setRevealedValue(null);
    } else {
      setIsRevealing(true);
      try {
        const res = await fetch(`/api/settings/api-key?keyName=${keyName}`);
        const data = await res.json().catch(() => ({}));
        if (data.success) {
          setRevealedValue(data.data.value);
          setShowKey(true);
        } else if (data.error?.code === "KEY_REVEAL_DISABLED") {
          setRevealError(t("settings.apiKey.revealDisabled"));
        } else if (data.error?.code === "FORBIDDEN_NON_LOOPBACK") {
          setRevealError(t("settings.apiKey.revealForbidden"));
        } else {
          setRevealError(
            t("settings.apiKey.revealFailed", { message: data.error?.message || `HTTP ${res.status}` })
          );
        }
      } catch (err) {
        setRevealError(
          t("settings.apiKey.revealFailed", { message: err instanceof Error ? err.message : String(err) })
        );
      } finally {
        setIsRevealing(false);
      }
    }
  };

  const handleStartEdit = () => {
    setEditValue("");
    setIsEditing(true);
    setShowKey(true);
  };

  const handleSave = () => {
    if (editValue && editValue.length >= 4) {
      const encoded = typeof window !== "undefined" ? btoa(editValue) : Buffer.from(editValue).toString("base64");
      onSave(keyName, encoded);
      setIsEditing(false);
      setEditValue("");
      setRevealedValue(null);
      setShowKey(false);
    }
  };

  const handleCancel = () => {
    setIsEditing(false);
    setEditValue("");
  };

  const displayValue = isEditing ? editValue : (showKey && revealedValue ? revealedValue : maskedValue);

  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      <div className="relative">
        <input
          type="text"
          value={displayValue}
          onChange={(e) => isEditing && setEditValue(e.target.value)}
          onFocus={handleStartEdit}
          readOnly={!isEditing}
          placeholder={t("settings.apiKey.placeholder")}
          className="w-full rounded-md border border-border bg-muted px-3 py-2 pr-8 text-sm font-mono outline-none focus:ring-1 focus:ring-ring"
        />
        <button
          type="button"
          onClick={isEditing ? () => setShowKey(!showKey) : handleToggleReveal}
          disabled={isRevealing}
          aria-label={showKey ? t("settings.apiKey.hide") : t("settings.apiKey.show")}
          className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
        >
          {isRevealing ? <span className="text-[10px]">...</span> : (showKey ? <EyeOff size={14} /> : <Eye size={14} />)}
        </button>
      </div>
      {revealError && !isEditing && (
        <p className="text-[11px] text-amber-600 dark:text-amber-400">{revealError}</p>
      )}
      {isEditing && (
        <div className="flex gap-2 mt-1">
          <button
            onClick={handleSave}
            disabled={!editValue || editValue.length < 4}
            className="rounded-md bg-primary px-2 py-1 text-[11px] text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {t("settings.apiKey.saveKey")}
          </button>
          <button
            onClick={handleCancel}
            className="rounded-md border border-border px-2 py-1 text-[11px] hover:bg-muted"
          >
            {t("common.action.cancel")}
          </button>
        </div>
      )}
    </div>
  );
}

const DEEPSEEK_MODEL_OPTIONS = ["deepseek-flash", "deepseek-v4-pro"];

export function LLMSettings({ settings, isLoading, isSaving, onSave, onUpdateApiKey }: LLMSettingsProps) {
  const t = useT();
  const [deepseekBaseUrl, setDeepseekBaseUrl] = useState("https://api.deepseek.com/v1");
  const [deepseekModel, setDeepseekModel] = useState("deepseek-flash");
  const [xaiBaseUrl, setXaiBaseUrl] = useState("https://api.x.ai/v1");
  const [xaiModel, setXaiModel] = useState("grok-4.3");
  const [exaBaseUrl, setExaBaseUrl] = useState("https://api.exa.ai");
  const [searxngBaseUrl, setSearxngBaseUrl] = useState("");
  const [firecrawlBaseUrl, setFirecrawlBaseUrl] = useState("https://api.firecrawl.dev/v2");
  const [cfAccountId, setCfAccountId] = useState("");
  const [cfBrowserEnabled, setCfBrowserEnabled] = useState(true);

  useEffect(() => {
    if (settings) {
      setDeepseekBaseUrl(settings.deepseekBaseUrl || "https://api.deepseek.com/v1");
      setDeepseekModel(settings.deepseekModel || "deepseek-flash");
      setXaiBaseUrl(settings.xaiBaseUrl || "https://api.x.ai/v1");
      setXaiModel(settings.xaiModel || "grok-4.3");
      setExaBaseUrl(settings.exaBaseUrl || "https://api.exa.ai");
      setSearxngBaseUrl(settings.searxngBaseUrl || "");
      setFirecrawlBaseUrl(settings.firecrawlBaseUrl || "https://api.firecrawl.dev/v2");
      setCfAccountId(settings.cfAccountId || "");
      setCfBrowserEnabled(settings.cfBrowserEnabled ?? true);
    }
  }, [settings]);

  const handleSave = () => {
    onSave({
      deepseekBaseUrl,
      deepseekModel,
      xaiBaseUrl,
      xaiModel,
      exaBaseUrl,
      searxngBaseUrl,
      firecrawlBaseUrl,
      cfAccountId,
      cfBrowserEnabled,
    });
  };

  const handleApiKeySave = (keyName: ApiKeyName, encoded: string) => {
    onUpdateApiKey({ keyName, apiKey: encoded });
  };

  if (isLoading) {
    return (
      <div className="rounded-lg border border-border bg-card p-6 space-y-4">
        <div className="h-4 w-32 bg-muted rounded animate-pulse" />
        <div className="h-9 w-full bg-muted rounded animate-pulse" />
        <div className="h-9 w-full bg-muted rounded animate-pulse" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* DeepSeek */}
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <h3 className="text-sm font-semibold text-foreground">DeepSeek</h3>
        <ApiKeyField
          label={t("settings.llm.apiKey")}
          maskedValue={settings?.deepseekApiKey || "****"}
          keyName="DEEPSEEK_API_KEY"
          onSave={handleApiKeySave}
        />
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">{t("settings.llm.baseUrl")}</label>
          <input
            type="text"
            value={deepseekBaseUrl}
            onChange={(e) => setDeepseekBaseUrl(e.target.value)}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
          {/* DeepSeek 双兼容提示：SDK 会自动拼接 /chat/completions */}
          <p className="text-[10px] text-muted-foreground">
            {renderRich(t("settings.llm.deepseekBaseUrlHint"), {
              base: <code>https://api.deepseek.com</code>,
              v1: <code>.../v1</code>,
              path: <code>/chat/completions</code>,
            })}
          </p>
        </div>
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">
            {t("settings.llm.model")}
            <span className="ml-2 text-[10px] text-muted-foreground/70 font-normal">
              {renderRich(t("settings.llm.deepseekModelHint"), { env: <code>.env DEEPSEEK_MODEL</code> })}
            </span>
          </label>
          <select
            value={deepseekModel}
            onChange={(e) => setDeepseekModel(e.target.value)}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          >
            {/* .env 里是白名单外的值（如已退役的 deepseek-v4-flash）时必须单列，否则 select 会显示成第一项，
                再选第一项也不会触发 onChange，保存后值不变 */}
            {!DEEPSEEK_MODEL_OPTIONS.includes(deepseekModel) && (
              <option value={deepseekModel}>{t("settings.llm.modelLegacy", { model: deepseekModel })}</option>
            )}
            <option value="deepseek-flash">{t("settings.llm.modelFlash")}</option>
            <option value="deepseek-v4-pro">{t("settings.llm.modelPro")}</option>
          </select>
        </div>
      </div>

      {/* xAI */}
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <h3 className="text-sm font-semibold text-foreground">xAI (Grok)</h3>
        <ApiKeyField
          label={t("settings.llm.apiKey")}
          maskedValue={settings?.xaiApiKey || "****"}
          keyName="XAI_API_KEY"
          onSave={handleApiKeySave}
        />
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">{t("settings.llm.baseUrl")}</label>
          <input
            type="text"
            value={xaiBaseUrl}
            onChange={(e) => setXaiBaseUrl(e.target.value)}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">
            {t("settings.llm.researchModel")}
            <span className="ml-2 text-[10px] text-muted-foreground/70 font-normal">
              {renderRich(t("settings.llm.xaiModelHint"), { env: <code>.env XAI_MODEL</code> })}
            </span>
          </label>
          <input
            type="text"
            value={xaiModel}
            onChange={(e) => setXaiModel(e.target.value)}
            placeholder="grok-4.3"
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm font-mono outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      {/* Search (SearXNG 主 / Firecrawl 备) */}
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <h3 className="text-sm font-semibold text-foreground">{t("settings.llm.searchTitle")}</h3>
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">
            SearXNG Base URL
            <span className="ml-2 text-[10px] text-muted-foreground/70 font-normal">
              {t("settings.llm.searxngHint")}
            </span>
          </label>
          <input
            type="text"
            value={searxngBaseUrl}
            onChange={(e) => setSearxngBaseUrl(e.target.value)}
            placeholder={t("settings.llm.searxngPlaceholder")}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <ApiKeyField
          label={t("settings.llm.firecrawlApiKey")}
          maskedValue={settings?.firecrawlApiKey || ""}
          keyName="FIRECRAWL_API_KEY"
          onSave={handleApiKeySave}
        />
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">
            Firecrawl Base URL
            <span className="ml-2 text-[10px] text-muted-foreground/70 font-normal">
              {t("settings.llm.firecrawlHint")}
            </span>
          </label>
          <input
            type="text"
            value={firecrawlBaseUrl}
            onChange={(e) => setFirecrawlBaseUrl(e.target.value)}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      {/* Exa */}
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <h3 className="text-sm font-semibold text-foreground">{t("settings.llm.exaTitle")}</h3>
        <ApiKeyField
          label={t("settings.llm.apiKey")}
          maskedValue={settings?.exaApiKey || "****"}
          keyName="EXA_API_KEY"
          onSave={handleApiKeySave}
        />
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">{t("settings.llm.baseUrl")}</label>
          <input
            type="text"
            value={exaBaseUrl}
            onChange={(e) => setExaBaseUrl(e.target.value)}
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      {/* Cloudflare Browser Run (Markdown 渲染兜底) */}
      <div className="rounded-lg border border-border bg-card p-4 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t("settings.llm.cfTitle")}</h3>
            <p className="text-[11px] text-muted-foreground mt-0.5">{t("settings.llm.cfDesc")}</p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={cfBrowserEnabled}
              onChange={(e) => setCfBrowserEnabled(e.target.checked)}
              className="rounded border-border"
            />
            <span>{cfBrowserEnabled ? t("settings.llm.enabled") : t("settings.llm.disabled")}</span>
          </label>
        </div>

        <ApiKeyField
          label={t("settings.llm.cfToken")}
          maskedValue={settings?.cfBrowserApiKey || ""}
          keyName="CF_BROWSER_API_TOKEN"
          onSave={handleApiKeySave}
        />

        <div className="space-y-1.5">
          <label className="text-xs font-medium text-muted-foreground">{t("settings.llm.cfAccountId")}</label>
          <input
            type="text"
            value={cfAccountId}
            onChange={(e) => setCfAccountId(e.target.value)}
            placeholder="your_cloudflare_account_id"
            className="w-full rounded-md border border-border bg-muted px-3 py-2 text-sm font-mono outline-none focus:ring-1 focus:ring-ring"
          />
        </div>

        <div className="text-[11px] text-muted-foreground flex items-center justify-between pt-1 border-t border-border/60">
          <span>{t("settings.llm.cfUsageToday")}</span>
          <span className="font-mono">
            {t("settings.llm.cfBudget", {
              used: ((settings?.cfBrowserDailyUsedMs ?? 0) / 1000).toFixed(1),
              budget: ((settings?.cfBrowserDailyBudgetMs ?? 480000) / 1000).toFixed(0),
            })}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={handleSave}
          disabled={isSaving}
          className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 transition-colors"
        >
          <Save size={14} />
          {isSaving ? t("common.action.saving") : t("common.action.saveChanges")}
        </button>
      </div>
    </div>
  );
}
