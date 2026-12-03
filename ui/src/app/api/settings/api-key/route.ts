/**
 * GET /api/settings/api-key — Returns plaintext value for a specific key (for reveal toggle)
 * PUT /api/settings/api-key — Updates any API key in .env
 */

import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { getEnvValue, updateEnv, decodeBase64ApiKey, maskApiKey } from "@/lib/config";
import { getLogger } from "@/lib/logger";
import { getRepoRoot } from "@/lib/repo-root";
import type { ApiResponse, UpdateApiKeyRequest, ApiKeyName } from "@/types/api";

const logger = getLogger("system");

const REVEAL_ENV_NAME = "DASHBOARD_ALLOW_KEY_REVEAL";

// 模块加载时固化：loadEnv() 会把 .env 灌进 process.env，而 .env 可被设置页写入，
// 只有启动时进程环境里的值才可信（systemd Environment= / 手工 export）。
const REVEAL_ENABLED_AT_BOOT = process.env[REVEAL_ENV_NAME] === "1";

/** .env 里出现该键说明有人想借 .env 打开开关，一律视为关闭 */
function envFileDeclaresRevealFlag(): boolean {
  try {
    const envPath = path.join(getRepoRoot(), ".env");
    if (!fs.existsSync(envPath)) return false;
    const parsed = dotenv.parse(fs.readFileSync(envPath, "utf-8"));
    return Object.prototype.hasOwnProperty.call(parsed, REVEAL_ENV_NAME);
  } catch {
    return true;
  }
}

function isKeyRevealEnabled(): boolean {
  return REVEAL_ENABLED_AT_BOOT && !envFileDeclaresRevealFlag();
}

const API_KEY_ENV_MAP: Record<ApiKeyName, string> = {
  TWITTER_API_IO_KEY: "TWITTER_API_IO_KEY",
  NOTION_TOKEN: "NOTION_TOKEN",
  DEEPSEEK_API_KEY: "DEEPSEEK_API_KEY",
  XAI_API_KEY: "XAI_API_KEY",
  EXA_API_KEY: "EXA_API_KEY",
  FIRECRAWL_API_KEY: "FIRECRAWL_API_KEY",
  CF_BROWSER_API_TOKEN: "CF_BROWSER_API_TOKEN",
};

/**
 * 校验请求是否来自本机回环地址（防止 Dashboard 监听 0.0.0.0 时局域网/tailnet 越权查看明文 API Key）。
 * Host / X-Forwarded-For 可被客户端伪造，经 tailscale serve --tcp 转发时连接也来自本机，
 * 所以这只是第二道关，第一道关是 isKeyRevealEnabled()。
 */
function isLoopbackRequest(request: Request): boolean {
  const url = new URL(request.url);
  const hostHeader = (request.headers.get("host") || url.hostname || "").toLowerCase();
  const hostname = hostHeader.split(":")[0];
  const isLocalHost =
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
  const xff = (request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  const xffOk = !xff || xff === "127.0.0.1" || xff === "::1" || xff === "::ffff:127.0.0.1";
  return isLocalHost && xffOk;
}

// ── GET: Reveal a single key's plaintext value ─────────────────────
export async function GET(
  request: Request
): Promise<NextResponse<ApiResponse<{ keyName: string; value: string }>>> {
  try {
    if (!isKeyRevealEnabled()) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: "KEY_REVEAL_DISABLED",
            message: `Plaintext API key reveal is disabled. Start the dashboard with ${REVEAL_ENV_NAME}=1 in its process environment to enable it, or read .env on the server.`,
          },
        },
        { status: 403 }
      );
    }

    if (!isLoopbackRequest(request)) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: "FORBIDDEN_NON_LOOPBACK",
            message: "Plaintext API key reveal is only allowed from localhost (127.0.0.1)",
          },
        },
        { status: 403 }
      );
    }

    const url = new URL(request.url);
    const keyName = url.searchParams.get("keyName") as ApiKeyName | null;

    if (!keyName || !API_KEY_ENV_MAP[keyName]) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: "SETTINGS_INVALID_KEY",
            message: `Invalid key name. Must be one of: ${Object.keys(API_KEY_ENV_MAP).join(", ")}`,
          },
        },
        { status: 400 }
      );
    }

    const envKey = API_KEY_ENV_MAP[keyName];
    const rawValue = getEnvValue(envKey as keyof import("@/lib/config").RawEnvConfig);

    return NextResponse.json({
      success: true,
      data: { keyName, value: rawValue || "" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      { success: false, data: null, error: { code: "SETTINGS_READ_ERROR", message } },
      { status: 500 }
    );
  }
}

// ── PUT: Update a key ────────────────────────────────────────────────
export async function PUT(
  request: Request
): Promise<NextResponse<ApiResponse<{ masked: string }>>> {
  try {
    const body = (await request.json()) as UpdateApiKeyRequest;

    if (!body.keyName || !API_KEY_ENV_MAP[body.keyName]) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: {
            code: "SETTINGS_INVALID_KEY",
            message: `Invalid key name. Must be one of: ${Object.keys(API_KEY_ENV_MAP).join(", ")}`,
          },
        },
        { status: 400 }
      );
    }

    if (!body.apiKey) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "SETTINGS_INVALID_KEY", message: "Missing API key value" },
        },
        { status: 400 }
      );
    }

    const decoded = decodeBase64ApiKey(body.apiKey);
    if (!decoded || decoded.length < 4) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "SETTINGS_INVALID_KEY", message: "API key too short or invalid" },
        },
        { status: 400 }
      );
    }

    const envKey = API_KEY_ENV_MAP[body.keyName];
    const ok = updateEnv({ [envKey]: decoded } as Record<string, string>);
    if (!ok) {
      return NextResponse.json(
        {
          success: false,
          data: null,
          error: { code: "SETTINGS_SAVE_ERROR", message: "Failed to write .env" },
        },
        { status: 500 }
      );
    }

    logger.info(`${body.keyName} updated`);
    return NextResponse.json({
      success: true,
      data: { masked: maskApiKey(decoded) },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      {
        success: false,
        data: null,
        error: { code: "SETTINGS_SAVE_ERROR", message, detail: String(err) },
      },
      { status: 500 }
    );
  }
}
