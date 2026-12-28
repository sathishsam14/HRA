"use client";

import { Suspense, useState, useEffect, useRef } from "react";
import Link from "next/link";
import ProtectedPage from "@/components/ProtectedPage";
import AppShell from "@/components/AppShell";
import { useAuth } from "@/lib/AuthContext";
import { FileText, AlertTriangle, Activity } from "lucide-react";
import { TableProgressBar, TableUpdatedBadge, TableLoadingOverlay, TableLoadingRows, TableEmptyOverlay, TableEmptyRows } from "@/components/TableLoading";
import { buildUserCacheKey, getCachedEntry, setCachedEntry } from "@/lib/clientCache";
import { formatDisplayDate } from "@/lib/displayFormat";

function DashboardContent() {
  const { user } = useAuth();
  const isAdmin = user?.role === "ADMIN";
  const cacheKey = buildUserCacheKey(user, "dashboard");
  const initialCached = getCachedEntry(cacheKey);
  const [data, setData] = useState(initialCached?.data ?? null);
  const [loading, setLoading] = useState(!initialCached?.data);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(initialCached?.updatedAt ?? null);
  const isFetchingRef = useRef(false);

  const loadStats = async ({ background = false, silent = false } = {}) => {
    if (!cacheKey) return;
    if ((silent || background) && isFetchingRef.current) return;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);
    isFetchingRef.current = true;
    if (background && !silent) {
      setRefreshing(true);
    }
    try {
      const res = await fetch("/api/dashboard/stats", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) return;
      const json = await res.json();
      if (!silent || (json?.stats?.racesAwaitingReview ?? 0) > 0) {
        setData(json);
        const ts = setCachedEntry(cacheKey, json);
        setLastUpdatedAt(ts);
      }
    } catch (err) {
      if (!silent && !background) {
        console.error("Dashboard data load error:", err);
      }
    } finally {
      clearTimeout(timeoutId);
      isFetchingRef.current = false;
      if (!silent) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  useEffect(() => {
    if (!cacheKey) {
      setData(null);
      setLoading(false);
      return;
    }
    const cached = getCachedEntry(cacheKey);
    if (cached?.data) {
      setData(cached.data);
      setLastUpdatedAt(cached.updatedAt);
      setLoading(false);
      loadStats({ background: true, silent: false });
    } else {
      setData(null);
      setLoading(true);
      loadStats({ background: false, silent: false });
    }
  }, [cacheKey]);

  const stats = data?.stats || {
    racesAwaitingReview: 0,
    racesReviewed: 0,
    horsesNeedingHandicapper: 0,
    overridesThisSeason: 0,
  };

  // Silent background check ONLY while no races are awaiting review (stops once open races load)
  useEffect(() => {
    if (loading || !data || stats.racesAwaitingReview > 0) return;

    const POLL_INTERVAL_MS = 15000;
    const runSilentCheck = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      loadStats({ background: true, silent: true });
    };

    const intervalId = setInterval(runSilentCheck, POLL_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        runSilentCheck();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [loading, data, stats.racesAwaitingReview]);

  const uploadedFiles = data?.lastUploadedFiles || [];
  const waitingRaces = data?.races || [];
  const recentOverrides = data?.recentOverrides || [];
  const accuracy = data?.patternAccuracy || null;

  return (
    <div className="space-y-6">
      {/* 4 KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* Card 1: Races awaiting review */}
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
          <div className="text-xs font-medium text-slate-500">
            Races awaiting review
          </div>
          <div className="text-3xl font-bold text-slate-900 mt-2">
            {loading ? "…" : stats.racesAwaitingReview}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-amber-500 inline-block" />
            Open for handicapper 
          </div>
        </div>

        {/* Card 2: Races reviewed */}
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
          <div className="text-xs font-medium text-slate-500">
            Races reviewed
          </div>
          <div className="text-3xl font-bold text-slate-900 mt-2">
            {loading ? "…" : stats.racesReviewed}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
            Finalized & locked (read-only)
          </div>
        </div>

        {/* Card 3: Horses needing Handicapper */}
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
          <div className="text-xs font-medium text-slate-500">
            Horses awaiting review
          </div>
          <div className="text-3xl font-bold text-slate-900 mt-2">
            {loading ? "…" : stats.horsesNeedingHandicapper}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-blue-500 inline-block" />
            Awaiting handicapper confirmation
          </div>
        </div>

        {/* Card 4: Overrides this season */}
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
          <div className="text-xs font-medium text-slate-500">
            Overrides this season
          </div>
          <div className="text-3xl font-bold text-slate-900 mt-2">
            {loading ? "…" : stats.overridesThisSeason}
          </div>
          <div className="text-xs text-slate-500 mt-2 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-violet-500 inline-block" />
            Handicapper adjustments applied
          </div>
        </div>
      </div>

      {/* Admin Model Validation Accuracy (btc_rating_model.validate() cached per rebuild) */}
      {isAdmin && accuracy && (
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-[#EEF2F6]">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Activity className="w-4 h-4 text-[#12306B]" />
                <h2 className="text-base font-semibold text-slate-900">
                  Model Accuracy (btc_rating_model.validate Hold-out)
                </h2>
                <span className="px-2 py-0.5 text-[10px] font-semibold bg-blue-50 text-blue-700 rounded-full border border-blue-200">
                  Admin View · v{accuracy.modelVersion ?? 1}
                </span>
                {accuracy.needsRebuild && (
                  <span className="px-2 py-0.5 text-[10px] font-semibold bg-amber-50 text-amber-800 rounded-full border border-amber-200">
                    Rebuild Pending
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Train &lt; {accuracy.testPeriod?.cutoffDate} ({accuracy.trainEntries?.toLocaleString()} rows) · Test &ge; {accuracy.testPeriod?.cutoffDate} ({accuracy.testedEntries?.toLocaleString()} rows)
                {accuracy.measuredAt ? ` · Measured ${new Date(accuracy.measuredAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true })} IST` : ""}
              </p>
            </div>
          </div>

          {accuracy.isWarning && (
            <div className="mt-4 p-3.5 rounded-lg bg-amber-50 border border-amber-300 text-xs font-semibold text-amber-900 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>
                Warning: Within ±1 accuracy ({accuracy.within1Pct}%) is below the 55% target threshold.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 mt-4">
            <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider block">
                Exact Match
              </span>
              <div className="text-2xl font-bold text-slate-900 mt-1">
                {accuracy.exactPct}%
              </div>
              <span className="text-xs text-slate-500 mt-1 block">
                {accuracy.exactCount?.toLocaleString()} of {accuracy.testedEntries?.toLocaleString()} exact
              </span>
            </div>

            <div
              className={`p-4 rounded-lg border ${
                accuracy.isWarning
                  ? "bg-amber-50 border-amber-300"
                  : "bg-emerald-50/70 border-emerald-200"
              }`}
            >
              <span
                className={`text-[11px] font-semibold uppercase tracking-wider block ${
                  accuracy.isWarning ? "text-amber-800" : "text-emerald-800"
                }`}
              >
                Within ±1 Point
              </span>
              <div
                className={`text-2xl font-bold mt-1 ${
                  accuracy.isWarning ? "text-amber-900" : "text-emerald-900"
                }`}
              >
                {accuracy.within1Pct}%
              </div>
              <span
                className={`text-xs mt-1 block ${
                  accuracy.isWarning ? "text-amber-700 font-medium" : "text-emerald-700"
                }`}
              >
                {accuracy.within1Count?.toLocaleString()} runs within 1 pt
              </span>
            </div>

            <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider block">
                Within ±2 Points
              </span>
              <div className="text-2xl font-bold text-slate-900 mt-1">
                {accuracy.within2Pct}%
              </div>
              <span className="text-xs text-slate-500 mt-1 block">
                {accuracy.within2Count?.toLocaleString()} runs within 2 pts
              </span>
            </div>

            <div className="p-4 rounded-lg bg-slate-50 border border-slate-200">
              <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider block">
                Mean Absolute Error
              </span>
              <div className="text-2xl font-bold text-slate-900 mt-1">
                {accuracy.avgError} pts
              </div>
              <span className="text-xs text-slate-500 mt-1 block">
                Hold-out MAE (validate)
              </span>
            </div>
          </div>

          {accuracy.benchmarks?.length > 0 && (
            <div className="mt-4 overflow-x-auto max-h-[280px] border border-slate-200 rounded-lg relative">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 z-20 bg-slate-50">
                  <tr className="bg-slate-50 border-b border-slate-200">
                    <th className="sticky left-0 z-30 bg-slate-50 px-4 py-2 font-semibold text-slate-600 whitespace-nowrap shadow-[1px_0_0_#E2E8F0]">btc_rating_model.validate() Benchmark</th>
                    <th className="px-4 py-2 font-semibold text-slate-600 text-right whitespace-nowrap">MAE</th>
                    <th className="px-4 py-2 font-semibold text-slate-600 text-right whitespace-nowrap">Exact</th>
                    <th className="px-4 py-2 font-semibold text-slate-600 text-right whitespace-nowrap">Within ±2</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {accuracy.benchmarks.map((b, i) => (
                    <tr key={i} className="group hover:bg-slate-50/70">
                      <td className="sticky left-0 z-10 bg-white group-hover:bg-slate-50 px-4 py-2 font-medium text-slate-800 whitespace-nowrap shadow-[1px_0_0_#E2E8F0]">{b.model}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-700 whitespace-nowrap">{b.mae ?? "—"}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-700 whitespace-nowrap">{b.exact_pct != null ? `${b.exact_pct}%` : "—"}</td>
                      <td className="px-4 py-2 text-right font-mono text-slate-700 whitespace-nowrap">{b.within2_pct != null ? `${b.within2_pct}%` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Main Grid: Left (Races waiting for review) & Right (Recent Overrides & Last 5 Files) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left Column (7 cols): Races waiting for review table */}
        <div className="xl:col-span-7 bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] overflow-hidden">
          <div className="px-4 sm:px-6 py-4 sm:py-5 flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0]">
            <h2 className="text-base font-semibold text-slate-900">
              Races waiting for review
            </h2>
            {refreshing && lastUpdatedAt ? (
              <div className="flex items-center gap-3">
                <TableUpdatedBadge refreshing={refreshing} updatedAt={lastUpdatedAt} />
                <Link
                  href="/rating-engine"
                  className="text-xs font-medium text-[#2563EB] hover:underline"
                >
                  View in Engine →
                </Link>
              </div>
            ) : (
              <Link
                href="/rating-engine"
                className="text-xs font-medium text-[#2563EB] hover:underline"
              >
                View in Engine →
              </Link>
            )}
          </div>

          <div className="relative z-0" style={{ "--hra-table-row-h": "48px" }}>
            <TableProgressBar active={loading || refreshing} />
            <div
              className={`hra-table-scroll relative ${
                !loading && waitingRaces.length >= 5 ? "hra-table-scroll-5rows" : ""
              }`}
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead className="sticky top-0 z-20 bg-[#F1F5F9]">
                  <tr className="bg-[#F1F5F9] border-b border-[#E2E8F0] h-[var(--hra-table-header-h)]">
                    <th className="sticky left-0 z-30 bg-[#F1F5F9] px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] whitespace-nowrap min-w-[105px] sm:min-w-[130px] shadow-[1px_0_0_#CBD5E1]">RACE</th>
                    <th className="px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] whitespace-nowrap">DATE</th>
                    <th className="px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] whitespace-nowrap">CATEGORY</th>
                    <th className="px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] whitespace-nowrap">DISTANCE</th>
                    <th className="px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] text-center whitespace-nowrap">RUNNERS</th>
                    <th className="px-5 py-2.5 font-semibold uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">ACTION</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EEF2F6]">
                  {loading ? (
                    <TableLoadingRows colSpan={6} rows={3} />
                  ) : waitingRaces.length === 0 ? (
                    <TableEmptyRows colSpan={6} rows={3} />
                  ) : (
                    waitingRaces.map((race) => (
                      <tr key={race.id} className="group h-[var(--hra-table-row-h)] hover:bg-[#F8FAFC] transition-colors">
                        <td className="sticky left-0 z-10 bg-white group-hover:bg-[#F8FAFC] px-5 py-3 font-bold text-slate-900 whitespace-nowrap shadow-[1px_0_0_#CBD5E1]">
                          {race.venue} Race {race.raceNo}
                        </td>
                        <td className="px-5 py-3 text-slate-600 whitespace-nowrap">{race.raceDateFormatted}</td>
                        <td className="px-5 py-3 text-slate-700 font-medium whitespace-nowrap">{race.category}</td>
                        <td className="px-5 py-3 text-slate-600 whitespace-nowrap">{race.distance} m</td>
                        <td className="px-5 py-3 text-slate-700 text-center font-semibold whitespace-nowrap">{race.runners}</td>
                        <td className="px-5 py-3 text-right whitespace-nowrap">
                          <Link
                            href={`/rating-engine?race=${race.id}`}
                            className="text-[#2563EB] hover:underline font-semibold"
                          >
                            Review →
                          </Link>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {loading && <TableLoadingOverlay message="Checking storage & loading races..." />}
            {!loading && waitingRaces.length === 0 && (
              <TableEmptyOverlay>
                <div className="flex flex-col items-center justify-center py-2">
                  <p className="text-sm font-semibold text-slate-700">No current races available.</p>
                  <p className="text-xs text-slate-400 mt-0.5">Incoming race cards awaiting handicapper review will appear here once ingested.</p>
                </div>
              </TableEmptyOverlay>
            )}
          </div>
        </div>

        {/* Right Column (5 cols): Recent Overrides & Last 5 Uploaded Files */}
        <div className="xl:col-span-5 space-y-6">
          {/* Card 1: Recent Overrides */}
          <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
            <div className="flex items-center justify-between pb-4 border-b border-[#E2E8F0]">
              <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider">
                Recent Overrides
              </h2>
              <Link href="/audit" className="text-xs text-[#2563EB] hover:underline font-semibold">
                Full Audit →
              </Link>
            </div>

            <div className="divide-y divide-slate-100 text-xs mt-2">
              {recentOverrides.length === 0 ? (
                <div className="py-6 text-center text-slate-400">
                  {loading ? "Loading overrides..." : "No overrides recorded yet"}
                </div>
              ) : (
                recentOverrides.map((item) => (
                  <div key={item.id} className="py-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-900">{item.horse}</span>
                      <span className="font-mono text-xs font-bold text-amber-700">
                        Final: {item.finalRating} ({item.finalChange > 0 ? `+${item.finalChange}` : item.finalChange})
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={item.reason}>
                      {item.reason}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Card 2: Last 5 Uploaded Files (Read-Only list, no upload buttons/inputs) */}
          <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-6">
            <div className="flex items-center justify-between pb-4 border-b border-[#E2E8F0]">
              <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider">
                Last 5 Uploaded Files
              </h2>
              <span className="text-xs text-slate-400 font-medium">
                System Ingestion
              </span>
            </div>

            <div className="divide-y divide-slate-100 text-xs mt-2">
              {uploadedFiles.length === 0 ? (
                <div className="py-6 text-center text-slate-400">
                  {loading ? "Loading files..." : "No uploaded files found"}
                </div>
              ) : (
                uploadedFiles.map((file) => (
                  <div key={file.id} className="py-2.5 flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <FileText className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                        <span className="font-semibold text-slate-900 truncate" title={file.name}>
                          {file.name}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5 ml-5">
                        {file.sizeKb} KB · {formatDisplayDate(file.uploadedAt)} · {file.fileType}
                      </div>
                    </div>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#DCFCE7] text-[#166534] border border-[#BBF7D0] flex-shrink-0">
                      {file.status === "PROCESSED" ? "Processed" : file.status}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function DashboardPage() {
  return (
    <ProtectedPage>
      <AppShell>
        <Suspense fallback={<div className="p-8 text-xs text-slate-400">Loading Dashboard...</div>}>
          <DashboardContent />
        </Suspense>
      </AppShell>
    </ProtectedPage>
  );
}
