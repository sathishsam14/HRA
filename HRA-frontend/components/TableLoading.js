"use client";

import { Loader2 } from "lucide-react";
import { formatUpdatedTime } from "@/lib/clientCache";

export function TableProgressBar({ active }) {
  if (!active) return null;
  return (
    <div
      className="absolute top-0 inset-x-0 z-30 h-[3px] w-full overflow-hidden bg-blue-100 pointer-events-none"
      role="progressbar"
      aria-busy="true"
    >
      <div className="h-full w-1/3 bg-[#2563EB] hra-progress-bar rounded-full" />
    </div>
  );
}

export function TableUpdatedBadge({ refreshing, updatedAt }) {
  if (!refreshing || !updatedAt) return null;
  const timeText = formatUpdatedTime(updatedAt);
  if (!timeText) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 whitespace-nowrap">
      <Loader2 className="w-3 h-3 animate-spin text-[#2563EB]" />
      <span>Updated {timeText}</span>
    </span>
  );
}

export function TableLoadingOverlay({
  message = "Loading...",
  topOffset = "var(--hra-table-header-h)",
}) {
  return (
    <div
      className="absolute inset-x-0 z-20 flex items-center justify-center bg-white/80 pointer-events-none"
      style={{ top: topOffset, bottom: "var(--hra-table-scrollbar-h)" }}
      data-testid="table-loading-overlay"
    >
      <div className="inline-flex items-center gap-2.5 px-4 py-2.5 rounded-lg bg-white border border-[#E2E8F0] shadow-xs text-xs font-medium text-slate-700">
        <Loader2 className="w-4 h-4 animate-spin text-[#12306B] shrink-0" />
        <span>{message}</span>
      </div>
    </div>
  );
}

const SKELETON_WIDTHS = ["w-16", "w-24", "w-32", "w-20", "w-24", "flex-1"];

export function TableLoadingRows({ colSpan, rows = 3 }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <tr key={rowIdx} className="h-[var(--hra-table-row-h)] border-b border-[#EEF2F6]">
          <td colSpan={colSpan} className="px-4 py-2">
            <div className="flex items-center gap-4">
              {SKELETON_WIDTHS.map((widthClass, colIdx) => (
                <div
                  key={colIdx}
                  className={`h-3 rounded bg-slate-200/70 animate-pulse ${widthClass}`}
                />
              ))}
            </div>
          </td>
        </tr>
      ))}
    </>
  );
}

export function TableEmptyRows({ colSpan, rows = 3 }) {
  return (
    <>
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <tr key={rowIdx} aria-hidden="true" className="h-[var(--hra-table-row-h)]">
          <td colSpan={colSpan} />
        </tr>
      ))}
    </>
  );
}

export function TableEmptyOverlay({
  children,
  topOffset = "var(--hra-table-header-h)",
}) {
  return (
    <div
      className="absolute inset-x-0 z-10 flex items-center justify-center px-5 py-4 bg-white overflow-y-auto text-center text-slate-500"
      style={{ top: topOffset, bottom: "var(--hra-table-scrollbar-h)" }}
      data-testid="table-empty-overlay"
    >
      <div className="max-w-2xl">{children}</div>
    </div>
  );
}
