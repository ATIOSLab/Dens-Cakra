"use client";

import { useState } from "react";

import { BookOpen, CheckCircle2, FileDown, Layers, Loader2, Settings2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DC_CONTROLS } from "@/lib/domain/visual-system";
import { cn } from "@/lib/utils";

export type JaringExportPdfDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filteredCount: number;
  totalApprovedCount: number;
  currentFilters: {
    search?: string;
    statusFilter?: string;
    activeStatusFilter?: string;
    singleMonthFilter?: string | null;
    multiMonthFilter?: string[];
    serverAreaId?: string;
    officerFilter?: string;
    areaSubtitle?: string;
  };
  filteredItemIds?: string[];
};

function getBrowserBackendUrl() {
  return (process.env.NEXT_PUBLIC_BROWSER_API_BASE_URL ?? "").replace(/\/$/, "");
}

function formatActiveStatusLabel(status: string): string {
  switch (status) {
    case "ACTIVE_TODAY":
      return "Aktif Hari Ini";
    case "ACTIVE_7":
      return "Aktif 7 Hari";
    case "ACTIVE_SINGLE_MONTH":
      return "Aktif (1 Bulan)";
    case "ACTIVE_MULTI_MONTH":
      return "Aktif (Kombinasi Bulan)";
    case "INACTIVE":
      return "Tidak Aktif";
    default:
      return status;
  }
}

export function JaringExportPdfDialog({
  open,
  onOpenChange,
  filteredCount,
  totalApprovedCount,
  currentFilters,
  filteredItemIds,
}: JaringExportPdfDialogProps) {
  const [title, setTitle] = useState("BUKU PROFILING DAN REKAPITULASI DATA JARING");
  const [exportScope, setExportScope] = useState<"filtered" | "approved">("filtered");
  const [includeCover, setIncludeCover] = useState(true);
  const [includeMap, setIncludeMap] = useState(true);
  const [includeToc, setIncludeToc] = useState(true);
  const [includeRecap, setIncludeRecap] = useState(true);
  const [includeInfographic, setIncludeInfographic] = useState(true);
  const [isDownloading, setIsDownloading] = useState(false);

  const selectedCount = exportScope === "filtered" ? filteredCount : totalApprovedCount;

  const handleDownloadPdf = async () => {
    if (selectedCount === 0) {
      toast.error("Tidak ada data Jaring yang dapat diekspor.");
      return;
    }

    setIsDownloading(true);
    try {
      const params = new URLSearchParams();
      if (title.trim()) {
        params.set("title", title.trim());
      }
      params.set("includeCover", String(includeCover));
      params.set("includeMap", String(includeMap));
      params.set("includeToc", String(includeToc));
      params.set("includeRecap", String(includeRecap));
      params.set("includeInfographic", String(includeInfographic));

      // Bila seluruh baris terfilter dipilih, daftar id bersifat redundan: filter yang sama
      // sudah dikirim dan backend mengembalikan himpunan identik. Mengirim 1366 UUID membuat
      // URL > 53 KB sehingga menembus batas panjang header HTTP (Node ~16 KB) - koneksi ke
      // origin diputus dan Cloudflare membalas 502 "Ekspor gagal diproses oleh server".
      // Id hanya dikirim saat pengguna benar-benar memilih subset baris.
      const filteredUsesUntransmittedFilter =
        currentFilters.activeStatusFilter === "ACTIVE_SINGLE_MONTH" ||
        currentFilters.activeStatusFilter === "ACTIVE_MULTI_MONTH";
      const allFilteredRowsSelected =
        filteredCount > 0 && !!filteredItemIds && filteredItemIds.length >= filteredCount;
      const omitJaringIds = allFilteredRowsSelected && !filteredUsesUntransmittedFilter;

      if (exportScope === "filtered") {
        if (currentFilters.search?.trim()) {
          params.set("search", currentFilters.search.trim());
        }
        if (currentFilters.activeStatusFilter && currentFilters.activeStatusFilter !== "ALL") {
          params.set("activityStatus", currentFilters.activeStatusFilter);
          if (currentFilters.activeStatusFilter === "ACTIVE_TODAY") {
            params.set("status", "ACTIVE");
            params.set("activeDays", "1");
          } else if (currentFilters.activeStatusFilter === "ACTIVE_7") {
            params.set("status", "ACTIVE");
            params.set("activeDays", "7");
          } else if (currentFilters.activeStatusFilter === "ACTIVE_SINGLE_MONTH") {
            params.set("status", "ACTIVE");
            if (currentFilters.singleMonthFilter) {
              params.set("singleMonth", currentFilters.singleMonthFilter);
            }
          } else if (currentFilters.activeStatusFilter === "ACTIVE_MULTI_MONTH") {
            params.set("status", "ACTIVE");
            if (currentFilters.multiMonthFilter && currentFilters.multiMonthFilter.length > 0) {
              params.set("multiMonths", currentFilters.multiMonthFilter.join(","));
            }
          } else if (currentFilters.activeStatusFilter === "INACTIVE") {
            params.set("status", "INACTIVE");
          }
        }
        if (currentFilters.serverAreaId) {
          params.set("areaId", currentFilters.serverAreaId);
        }
        if (!omitJaringIds && filteredItemIds && filteredItemIds.length > 0) {
          params.set("jaringIds", filteredItemIds.join(","));
        }
      }
      // Syarat mutlak: Dokumen ini hanya mengekspor data Jaring yang berstatus Terverifikasi
      params.set("registrationStatus", "APPROVED");

      // Pagar keselamatan: bila daftar id eksplisit masih terlalu panjang, batas panjang
      // header HTTP membuat request mati sebelum sampai server. Beri pesan yang jelas
      // alih-alih kegagalan generik "Ekspor gagal diproses oleh server".
      if ((params.get("jaringIds") ?? "").length > 12000) {
        toast.error(
          "Pilihan data terlalu banyak untuk dikirim sekaligus. Gunakan cakupan penuh atau persempit filter lebih dulu.",
        );
        setIsDownloading(false);
        return;
      }

      // Gunakan Next.js React PDF server pipeline
      let response = await fetch(`/api/reports/jaring/buku-profiling/pdf?${params.toString()}`);

      // Fallback ke backend PDFKit HANYA bila base URL backend browser dikonfigurasi.
      // Bila NEXT_PUBLIC_BROWSER_API_BASE_URL kosong, fallback lama membentuk URL relatif
      // yang menabrak origin sendiri lalu gagal non-JSON, sehingga error sebenarnya dari
      // route Next.js (mis. 502 BACKEND_REPORT_FETCH_FAILED) tertutup pesan generik.
      if (!response.ok && response.status >= 500) {
        const backendUrl = getBrowserBackendUrl();
        if (backendUrl) {
          const fallbackResponse = await fetch(`${backendUrl}/api/v1/jaring/export/pdf?${params.toString()}`, {
            credentials: "include",
          });
          if (fallbackResponse.ok) {
            response = fallbackResponse;
          }
        }
      }

      if (!response.ok) {
        const status = response.status;
        const contentType = response.headers.get("content-type") ?? "";
        const bodyText = await response.text().catch(() => "");
        let errDetail = "";

        if (bodyText && contentType.includes("application/json")) {
          try {
            const json = JSON.parse(bodyText) as { message?: string; error?: { message?: string } };
            errDetail = json.error?.message ?? json.message ?? "";
          } catch {
            // fall through to status-based message
          }
        }

        if (!errDetail && bodyText && !contentType.includes("html")) {
          errDetail = bodyText.replace(/\s+/g, " ").trim().slice(0, 200);
        }

        if (!errDetail) {
          errDetail =
            status === 502 || status === 504 || status === 524
              ? `Ekspor melebihi batas waktu server (HTTP ${status}). Persempit cakupan data atau coba lagi beberapa saat.`
              : `Ekspor gagal diproses oleh server (HTTP ${status}).`;
        }

        throw new Error(errDetail);
      }

      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const filenameMatch = disposition.match(/filename="?([^";]+)"?/);
      const filename = filenameMatch?.[1] ?? `buku-profiling-jaring-${new Date().toISOString().slice(0, 10)}.pdf`;

      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(blobUrl);

      toast.success("Dokumen PDF profiling Jaring berhasil diunduh.");
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Terjadi kendala saat mengunduh berkas PDF.");
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-full sm:max-w-[600px] gap-0 overflow-hidden border-slate-200/80 p-0 shadow-2xl dark:border-white/10">
        {/* Header with Dark Navy / Cyan Accent */}
        <div className="border-slate-800 border-b bg-slate-900 px-5 py-3 text-white">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-7 items-center justify-center rounded-lg bg-sky-500/20 text-sky-400 ring-1 ring-sky-500/30">
                <BookOpen className="size-3.5" />
              </div>
              <div>
                <DialogTitle className="font-semibold text-sm text-white tracking-tight">
                  Ekspor Dokumen PDF Buku Jaring
                </DialogTitle>
                <DialogDescription className="text-[11px] text-slate-400">
                  Format buku dossier lanskap A4 dengan foto, rekapitulasi wilayah berjenjang, dan daftar isi
                </DialogDescription>
              </div>
            </div>
            <Badge variant="outline" className="border-sky-500/40 bg-sky-500/10 font-mono text-[10px] text-sky-400">
              Lanskap A4
            </Badge>
          </div>
        </div>

        <div className="space-y-3 px-5 py-3.5">
          {/* Judul Dokumen */}
          <div className="space-y-1">
            <Label htmlFor="pdf-title" className="flex items-center gap-1.5 font-semibold text-foreground text-xs">
              <Settings2 className="size-3 text-primary" />
              Judul Dokumen di Halaman Utama
            </Label>
            <Input
              id="pdf-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Masukkan judul berkas laporan..."
              className={cn(DC_CONTROLS.input, "h-8 font-medium text-xs")}
            />
          </div>

          {/* Cakupan Data */}
          <div className="space-y-1">
            <Label className="flex items-center gap-1.5 font-semibold text-foreground text-xs">
              <Layers className="size-3 text-primary" />
              Cakupan Data Jaring yang Diekspor
            </Label>

            <div className="grid grid-cols-2 gap-2.5">
              {/* Option 1: Data Filter Saat Ini */}
              <button
                type="button"
                onClick={() => setExportScope("filtered")}
                className={cn(
                  "flex flex-col items-start rounded-lg border p-2.5 text-left transition-all",
                  exportScope === "filtered"
                    ? "border-sky-500 bg-sky-500/5 ring-1.5 ring-sky-500/40 dark:bg-sky-500/10"
                    : "border-border hover:bg-muted/50",
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="font-semibold text-foreground text-xs">Filter Aktif Saat Ini</span>
                  {exportScope === "filtered" && <CheckCircle2 className="size-3.5 text-sky-500" />}
                </div>
                <div className="mt-0.5 font-bold text-base text-sky-600 dark:text-sky-400">
                  {filteredCount} <span className="font-normal text-muted-foreground text-xs">Jaring</span>
                </div>
                <div className="flex flex-wrap items-center gap-1 mt-1">
                  {currentFilters.activeStatusFilter && currentFilters.activeStatusFilter !== "ALL" && (
                    <Badge variant="outline" className="h-4 px-1 text-[9px] font-mono border-primary/30 text-primary">
                      {formatActiveStatusLabel(currentFilters.activeStatusFilter)}
                    </Badge>
                  )}
                  <span className="line-clamp-1 text-[11px] text-muted-foreground">
                    {currentFilters.areaSubtitle ?? "Sesuai filter pencarian & wilayah"}
                  </span>
                </div>
              </button>

              {/* Option 2: Seluruh Data Terverifikasi */}
              <button
                type="button"
                onClick={() => setExportScope("approved")}
                className={cn(
                  "flex flex-col items-start rounded-lg border p-2.5 text-left transition-all",
                  exportScope === "approved"
                    ? "border-sky-500 bg-sky-500/5 ring-1.5 ring-sky-500/40 dark:bg-sky-500/10"
                    : "border-border hover:bg-muted/50",
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <span className="font-semibold text-foreground text-xs">Seluruh Terverifikasi</span>
                  {exportScope === "approved" && <CheckCircle2 className="size-3.5 text-sky-500" />}
                </div>
                <div className="mt-0.5 font-bold text-base text-emerald-600 dark:text-emerald-400">
                  {totalApprovedCount} <span className="font-normal text-muted-foreground text-xs">Jaring</span>
                </div>
                <span className="text-[11px] text-muted-foreground">Status Terverifikasi (APPROVED)</span>
              </button>
            </div>
          </div>

          {/* Bagian Dokumen (Checkboxes in a clean grid) */}
          <div className="space-y-1.5 rounded-lg border border-border/80 bg-slate-50/50 p-2.5 dark:bg-slate-900/30">
            <Label className="font-semibold text-foreground text-xs">Bagian Dokumen yang Disertakan</Label>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              <label
                htmlFor="include-cover"
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
              >
                <Checkbox
                  id="include-cover"
                  checked={includeCover}
                  onCheckedChange={(checked) => setIncludeCover(Boolean(checked))}
                />
                <span className="font-medium text-foreground text-xs">Halaman Cover</span>
              </label>

              <label
                htmlFor="include-map"
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
              >
                <Checkbox
                  id="include-map"
                  checked={includeMap}
                  onCheckedChange={(checked) => setIncludeMap(Boolean(checked))}
                />
                <span className="font-medium text-foreground text-xs">Peta Sebaran DKI</span>
              </label>

              <label
                htmlFor="include-infographic"
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
              >
                <Checkbox
                  id="include-infographic"
                  checked={includeInfographic}
                  onCheckedChange={(checked) => setIncludeInfographic(Boolean(checked))}
                />
                <span className="font-medium text-foreground text-xs">Infografis & Visualisasi Chart</span>
              </label>

              <label
                htmlFor="include-toc"
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
              >
                <Checkbox
                  id="include-toc"
                  checked={includeToc}
                  onCheckedChange={(checked) => setIncludeToc(Boolean(checked))}
                />
                <span className="font-medium text-foreground text-xs">Daftar Isi</span>
              </label>

              <label
                htmlFor="include-recap"
                className="flex items-center gap-2 rounded-md border border-border/60 bg-background/80 px-2.5 py-1.5 cursor-pointer hover:bg-muted/40 transition-colors"
              >
                <Checkbox
                  id="include-recap"
                  checked={includeRecap}
                  onCheckedChange={(checked) => setIncludeRecap(Boolean(checked))}
                />
                <span className="font-medium text-foreground text-xs">Rekap Wilayah & Profesi</span>
              </label>
            </div>
          </div>
        </div>

        <DialogFooter className="flex items-center justify-between border-border border-t bg-muted/40 px-5 py-2.5 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={isDownloading}
            className="h-8 text-xs"
          >
            Batal
          </Button>

          <Button
            type="button"
            size="sm"
            onClick={handleDownloadPdf}
            disabled={isDownloading || selectedCount === 0}
            className="h-8 gap-1.5 bg-sky-600 font-medium text-white text-xs hover:bg-sky-700"
          >
            {isDownloading ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                <span>Menyiapkan PDF...</span>
              </>
            ) : (
              <>
                <FileDown className="size-3.5" />
                <span>Unduh Dokumen PDF ({selectedCount})</span>
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
