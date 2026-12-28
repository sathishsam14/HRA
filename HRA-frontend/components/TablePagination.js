"use client";

import { useEffect, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

export default function TablePagination({
  currentPage,
  totalPages,
  rowsPerPage,
  totalCount,
  visibleCount,
  loading = false,
  onPageChange,
  onRowsPerPageChange,
}) {
  const paginationScrollRef = useRef(null);
  const safeTotalPages = Math.max(1, totalPages || 1);
  const safeCurrentPage = Math.min(Math.max(1, currentPage || 1), safeTotalPages);
  const startIndex = (safeCurrentPage - 1) * rowsPerPage;

  useEffect(() => {
    if (paginationScrollRef.current) {
      const container = paginationScrollRef.current;
      const activeBtn = container.querySelector(`[data-page="${safeCurrentPage}"]`);
      if (activeBtn) {
        const scrollTarget =
          activeBtn.offsetLeft -
          container.clientWidth / 2 +
          activeBtn.clientWidth / 2;
        container.scrollTo({
          left: Math.max(0, scrollTarget),
          behavior: "smooth",
        });
      }
    }
  }, [safeCurrentPage]);

  if (loading || !totalCount || totalCount <= 0) {
    return null;
  }

  return (
    <div className="px-4 sm:px-6 py-4 bg-white border-t border-[#E2E8F0] flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600">
      <div className="flex-shrink-0">
        Showing <strong>{visibleCount > 0 ? startIndex + 1 : 0}</strong> to{" "}
        <strong>{Math.min(startIndex + visibleCount, totalCount)}</strong> of{" "}
        <strong>{totalCount}</strong> entries
      </div>

      <div className="flex flex-wrap xl:flex-nowrap items-center justify-center sm:justify-end gap-3 sm:gap-4 w-full sm:w-auto flex-shrink-0">
        <div className="flex items-center gap-1.5 flex-shrink-0">
          <span>Rows per page:</span>
          <select
            value={rowsPerPage}
            onChange={(e) => {
              onRowsPerPageChange(Number(e.target.value));
            }}
            className="h-11 xl:h-8 px-2 bg-white border border-[#CBD5E1] rounded text-xs text-slate-800 focus:outline-none"
          >
            <option value={10}>10</option>
            <option value={25}>25</option>
            <option value={50}>50</option>
            <option value={75}>75</option>
            <option value={100}>100</option>
          </select>
        </div>

        <div className="flex items-center gap-1 flex-shrink-0">
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, safeCurrentPage - 1))}
            disabled={safeCurrentPage <= 1 || loading}
            className="flex-shrink-0 min-w-[44px] min-h-[44px] xl:min-w-0 xl:min-h-0 flex items-center justify-center p-1 rounded border border-slate-300 disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-50 cursor-pointer"
            title="Previous page"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <div
            ref={paginationScrollRef}
            onWheel={(e) => {
              if (paginationScrollRef.current && e.deltaY !== 0) {
                paginationScrollRef.current.scrollLeft += e.deltaY;
              }
            }}
            className="flex items-center gap-1 overflow-x-auto max-w-[168px] sm:max-w-[260px] md:max-w-[320px] py-1 px-1 scroll-smooth flex-shrink-0"
            style={{ scrollbarWidth: "thin", scrollbarColor: "#CBD5E1 transparent" }}
          >
            {Array.from({ length: safeTotalPages }, (_, i) => i + 1).map((pageNo) => (
              <button
                key={pageNo}
                data-page={pageNo}
                type="button"
                onClick={() => onPageChange(pageNo)}
                disabled={loading}
                className={`flex-shrink-0 min-w-[44px] h-11 xl:min-w-[28px] xl:h-7 px-1.5 rounded text-xs font-semibold transition-colors cursor-pointer ${
                  safeCurrentPage === pageNo
                    ? "bg-[#12306B] text-white"
                    : "border border-slate-300 text-slate-700 hover:bg-slate-50"
                }`}
              >
                {pageNo}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onPageChange(Math.min(safeTotalPages, safeCurrentPage + 1))}
            disabled={safeCurrentPage >= safeTotalPages || loading}
            className="flex-shrink-0 min-w-[44px] min-h-[44px] xl:min-w-0 xl:min-h-0 flex items-center justify-center p-1 rounded border border-slate-300 disabled:opacity-30 disabled:cursor-not-allowed hover:bg-slate-50 cursor-pointer"
            title="Next page"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
