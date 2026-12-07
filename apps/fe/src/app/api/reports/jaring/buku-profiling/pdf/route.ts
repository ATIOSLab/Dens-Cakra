import React from "react";

import { type NextRequest, NextResponse } from "next/server";

import { renderToBuffer } from "@react-pdf/renderer";
import sharp from "sharp";

import { getJaringReportData } from "@/features/reports/jaring/api/get-jaring-report";
import { JaringReportDocument } from "@/features/reports/jaring/pdf/jaring-report-document";
import type { FormattedJaring, JaringReportData } from "@/features/reports/jaring/types/jaring-report.types";
import { getBackendInternalUrl } from "@/lib/auth/backend-url";
import { backendApi } from "@/server/backend-api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type AccessUrlResponse = {
  url: string;
};

// The production hostname is Cloudflare-proxied and Cloudflare aborts the origin at
// ~100s (Error 524). The synchronous export (fetch data -> resolve ~1366 photos ->
// render ~683 pages) must finish safely below that ceiling, otherwise the edge returns
// an HTML 524 page that surfaces to the user as a generic "Ekspor gagal" toast.
const EXPORT_MAX_TOTAL_MS = Number(process.env.JARING_EXPORT_MAX_TOTAL_MS ?? 80000) || 80000;
const PHOTO_PHASE_MAX_MS = Number(process.env.JARING_EXPORT_PHOTO_BUDGET_MS ?? 60000) || 60000;
const PHOTO_CONCURRENCY = Number(process.env.JARING_EXPORT_PHOTO_CONCURRENCY ?? 48) || 48;
const PHOTO_ITEM_TIMEOUT_MS = Number(process.env.JARING_EXPORT_PHOTO_TIMEOUT_MS ?? 8000) || 8000;
const RENDER_RESERVE_MS = 20000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

async function resolvePhotosInBatch(
  items: FormattedJaring[],
  cookieHeader: string | null,
  budgetMs: number,
): Promise<void> {
  const photoMap = new Map<string, string>();
  const uniqueFileIds = Array.from(
    new Set(
      items
        .filter((i) => !i.profilePhotoBase64 && Boolean(i.profilePhotoFileId))
        .map((i) => i.profilePhotoFileId as string),
    ),
  );

  if (uniqueFileIds.length === 0) {
    return;
  }

  const backendBaseUrl = getBackendInternalUrl();
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  let cursor = 0;
  let resolved = 0;

  // Bounded worker pool: workers pull file ids from a shared cursor until the queue is
  // drained or the phase budget is exhausted. A fixed-size batch loop (10 at a time)
  // cannot finish thousands of photos before the edge timeout.
  const worker = async () => {
    while (cursor < uniqueFileIds.length && Date.now() < deadline) {
      const fileId = uniqueFileIds[cursor++];

      try {
        const res = await withTimeout(
          backendApi<AccessUrlResponse>(`/files/${fileId}/access-url`, {
            cookie: cookieHeader,
            query: { ttlSeconds: 300, disposition: "inline" },
          }),
          PHOTO_ITEM_TIMEOUT_MS,
        );

        if (res?.url) {
          const fullUrl = res.url.startsWith("http") ? res.url : `${backendBaseUrl}${res.url}`;
          const imgRes = await withTimeout(fetch(fullUrl, { cache: "no-store" }), PHOTO_ITEM_TIMEOUT_MS);

          if (imgRes?.ok) {
            const arrayBuf = await withTimeout(imgRes.arrayBuffer(), PHOTO_ITEM_TIMEOUT_MS);

            if (arrayBuf) {
              const rawBuf = Buffer.from(arrayBuf);
              // Resize to standard avatar dimensions to keep PDF buffer memory efficient
              const resized = await sharp(rawBuf)
                .resize(160, 160, { fit: "cover" })
                .jpeg({ quality: 80 })
                .toBuffer();

              const dataUri = `data:image/jpeg;base64,${resized.toString("base64")}`;
              photoMap.set(fileId, dataUri);
              resolved += 1;
            }
          }
        }
      } catch {
        // Photo is optional: skip files that fail or exceed the per-item timeout.
      }
    }
  };

  const workerCount = Math.min(PHOTO_CONCURRENCY, uniqueFileIds.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  // Populate base64 data URIs into items
  for (const item of items) {
    if (!item.profilePhotoBase64 && item.profilePhotoFileId && photoMap.has(item.profilePhotoFileId)) {
      item.profilePhotoBase64 = photoMap.get(item.profilePhotoFileId);
    }
  }

  if (resolved < uniqueFileIds.length) {
    console.warn(
      `[jaring-export] photos resolved ${resolved}/${uniqueFileIds.length} in ${Date.now() - startedAt}ms (budget ${budgetMs}ms)`,
    );
  }
}

export async function GET(request: NextRequest) {
  const requestStartedAt = Date.now();
  const { searchParams } = new URL(request.url);

  // Feature flag / rollback mechanism support
  const renderer = searchParams.get("renderer") || process.env.PDF_RENDERER || "react-pdf";

  const query = {
    title: searchParams.get("title") || undefined,
    includeCover: searchParams.get("includeCover") !== "false",
    includeMap: searchParams.get("includeMap") !== "false",
    includeToc: searchParams.get("includeToc") !== "false",
    includeRecap: searchParams.get("includeRecap") !== "false",
    includeInfographic: searchParams.get("includeInfographic") !== "false",
    areaId: searchParams.get("areaId") || undefined,
    jaringIds: searchParams.get("jaringIds") || undefined,
    status: (searchParams.get("status") as "ACTIVE" | "INACTIVE") || undefined,
    activeDays: searchParams.get("activeDays") ? Number(searchParams.get("activeDays")) : undefined,
    activityStatus: searchParams.get("activityStatus") || undefined,
    search: searchParams.get("search") || undefined,
    fieldOfficerAssignmentId: searchParams.get("fieldOfficerAssignmentId") || undefined,
    registrationStatus: searchParams.get("registrationStatus") || "APPROVED",
  };

  const cookieHeader = request.headers.get("cookie");

  // Fallback to legacy PDFKit if explicitly requested
  if (renderer === "legacy") {
    try {
      const backendQuery: Record<string, string> = {};
      for (const [key, value] of searchParams.entries()) {
        if (key !== "renderer") {
          backendQuery[key] = value;
        }
      }

      const legacyStream = await backendApi<Response>("/jaring/export/pdf", {
        cookie: cookieHeader,
        query: backendQuery,
      });

      return legacyStream;
    } catch (error) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: "LEGACY_EXPORT_FAILED",
            message: "Gagal mengekspor laporan dengan renderer PDFKit legacy.",
            detail: error instanceof Error ? error.message : String(error),
          },
        },
        { status: 502 },
      );
    }
  }

  // Next.js + React PDF Pipeline
  let reportData: JaringReportData;
  try {
    reportData = await getJaringReportData(query);
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "BACKEND_REPORT_FETCH_FAILED",
          message: "Gagal mengambil data laporan dari server backend.",
          detail: error instanceof Error ? error.message : String(error),
        },
      },
      { status: 502 },
    );
  }

  const dataMs = Date.now() - requestStartedAt;

  // Resolve avatars/photos in items before rendering. The budget is derived from the
  // remaining wall-clock allowance so data fetch + photo resolution + render stay below
  // the ~100s edge ceiling even when the backend is slow.
  try {
    const photoBudgetMs = Math.max(
      15000,
      Math.min(PHOTO_PHASE_MAX_MS, EXPORT_MAX_TOTAL_MS - dataMs - RENDER_RESERVE_MS),
    );

    await resolvePhotosInBatch(reportData.items, cookieHeader, photoBudgetMs);

    for (const prov of reportData.groups) {
      for (const city of prov.cities) {
        for (const item of city.items) {
          if (!item.profilePhotoBase64) {
            const matched = reportData.items.find((i) => i.id === item.id);
            if (matched?.profilePhotoBase64) {
              item.profilePhotoBase64 = matched.profilePhotoBase64;
            }
          }
        }
      }
    }
  } catch {
    // Photos are optional, proceed even if resolution has issues
  }

  const photosMs = Date.now() - requestStartedAt - dataMs;

  try {
    const renderStartedAt = Date.now();
    const pdfBuffer = await renderToBuffer(
      React.createElement(JaringReportDocument, {
        data: reportData,
      }) as unknown as React.ReactElement<import("@react-pdf/renderer").DocumentProps>,
    );
    const renderMs = Date.now() - renderStartedAt;

    const safeTitle = (reportData.meta.title || "buku-profiling-jaring").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `${safeTitle}-${dateStr}.pdf`;

    console.log(
      `[jaring-export] items=${reportData.items.length} data=${dataMs}ms photos=${photosMs}ms render=${renderMs}ms total=${Date.now() - requestStartedAt}ms bytes=${pdfBuffer.length}`,
    );

    return new NextResponse(new Uint8Array(pdfBuffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(pdfBuffer.length),
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "PDF_RENDER_FAILED",
          message: "Gagal me-render dokumen PDF menggunakan React PDF.",
          detail: error instanceof Error ? error.message : String(error),
        },
      },
      { status: 500 },
    );
  }
}
