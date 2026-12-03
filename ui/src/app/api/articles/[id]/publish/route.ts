/**
 * POST /api/articles/[id]/publish
 * FS mode: spawns `bin/upload_to_notion.py --mode finished --file <article-final>`.
 * Already-uploaded articles return 409 ALREADY_UPLOADED (the script cannot update existing pages);
 * holds output/auto_run.lock while uploading, 409 PIPELINE_BUSY if another run holds it.
 */

import { NextResponse } from "next/server";
import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { isDbEmpty, publishArticle } from "@/lib/db";
import { getArticleFinalFilePath, getNotionFinishedSet } from "@/lib/fs-data";
import { getRepoRoot } from "@/lib/repo-root";
import { getChildProcessEnv } from "@/lib/config";
import { pipeOutputToLogger } from "@/lib/pipe-output-to-logger";
import { getPipelineLockStatus, tryAcquirePipelineLock } from "@/lib/run-guard";
import { getArticleById as getMockArticle } from "@/db/mock";
import { getLogger } from "@/lib/logger";
import type { ApiResponse, PublishRequest } from "@/types/api";

interface RouteParams {
  params: { id: string };
}

export interface ArticlePublishResult {
  url: string;
  pid?: number;
}

const logger = getLogger("agent");

function resolvePython(repoRoot: string): string {
  const venvPy = path.join(repoRoot, ".venv", "bin", "python3");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

export async function POST(
  request: Request,
  { params }: RouteParams
): Promise<NextResponse<ApiResponse<ArticlePublishResult>>> {
  try {
    const { id } = params;
    const body = (await request.json()) as PublishRequest;
    const format = body.format ?? "markdown";

    if (isDbEmpty()) {
      const finalPath = getArticleFinalFilePath(id);
      if (finalPath) {
        const repoRoot = getRepoRoot();
        const script = path.join(repoRoot, "bin", "upload_to_notion.py");
        if (!fs.existsSync(script)) {
          return NextResponse.json(
            {
              success: false,
              data: { url: "" },
              error: { code: "NOT_FOUND", message: "upload_to_notion.py not found" },
            },
            { status: 500 }
          );
        }
        // upload_to_notion.py 只会新建页面，已上传的会被跳过；不能谎报「已开始上传」
        if (getNotionFinishedSet().has(id)) {
          return NextResponse.json(
            {
              success: false,
              data: { url: "" },
              error: {
                code: "ALREADY_UPLOADED",
                message:
                  "Article is already uploaded to Notion; edits are not synced to the existing Notion page",
              },
            },
            { status: 409 }
          );
        }

        const py = resolvePython(repoRoot);
        const relFile = path.relative(repoRoot, finalPath);
        const args = [script, "--mode", "finished", "--file", relFile];

        const lock = tryAcquirePipelineLock("dashboard:notion_publish");
        if (!lock) {
          const status = getPipelineLockStatus();
          const holder = `${status.owner ?? "unknown"} (pid ${status.pid ?? "?"})`;
          return NextResponse.json(
            {
              success: false,
              data: { url: "" },
              error: {
                code: "PIPELINE_BUSY",
                message: `Another pipeline run is in progress: ${holder}`,
                detail: holder,
              },
            },
            { status: 409 }
          );
        }

        let child: ChildProcess;
        try {
          child = spawn(py, args, {
            cwd: repoRoot,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: getChildProcessEnv(),
          });
        } catch (spawnErr) {
          lock.release();
          throw spawnErr;
        }
        if (child.pid) lock.setPid(child.pid);
        pipeOutputToLogger(child, "notion_upload");
        child.on("exit", () => lock.release());
        child.on("error", (err: Error) => {
          lock.release();
          logger.error(`Notion finished upload for ${id} failed to start: ${err.message}`);
        });
        child.unref();
        logger.info(`Spawned Notion finished upload for ${id} pid=${child.pid}`);
        return NextResponse.json({
          success: true,
          data: {
            url: `/articles/${id}`,
            pid: child.pid,
          },
        });
      }

      const mock = getMockArticle(id);
      if (!mock) {
        return NextResponse.json(
          {
            success: false,
            data: { url: "" },
            error: {
              code: "ARTICLE_NOT_FOUND",
              message: "No article-final markdown for this id (and not in mock data)",
            },
          },
          { status: 404 }
        );
      }
      return NextResponse.json({
        success: true,
        data: {
          url: `/articles/${id}.${format === "wechat" ? "html" : format}`,
        },
      });
    }

    const article = publishArticle(id, format);
    if (!article) {
      return NextResponse.json(
        {
          success: false,
          data: { url: "" },
          error: { code: "ARTICLE_NOT_FOUND", message: "Article not found" },
        },
        { status: 404 }
      );
    }

    logger.info(`Published article ${id} in ${format} format (db)`);
    return NextResponse.json({
      success: true,
      data: { url: `/articles/${id}` },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      {
        success: false,
        data: { url: "" },
        error: { code: "INTERNAL_ERROR", message, detail: String(err) },
      },
      { status: 200 }
    );
  }
}
