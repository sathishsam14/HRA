"use client";

import { useAuth } from "@/lib/AuthContext";
import { formatRoleLabel } from "@/lib/permissions";
import { Calendar, User, Menu, LogOut } from "lucide-react";

export default function TopBar({ onOpenMenu }) {
  const { user, logout } = useAuth();

  // Format current date & BTC season dynamically (Winter: Nov-Apr, Summer: May-Oct)
  const { formattedDate, seasonLabel } = (() => {
    try {
      const d = new Date();
      const dateText = d.toLocaleDateString("en-GB", {
        weekday: "long",
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      const month = d.getMonth() + 1; // 1..12
      const year = d.getFullYear();
      const season = month >= 5 && month <= 10 ? "Summer Season" : "Winter Season";
      return {
        formattedDate: dateText,
        seasonLabel: `Bangalore Turf Club · ${season} ${year}`,
      };
    } catch {
      return {
        formattedDate: "",
        seasonLabel: "Bangalore Turf Club · Winter Season",
      };
    }
  })();

  return (
    <header className="h-16 flex-shrink-0 bg-white border-b border-[#E2E8F0] px-3 sm:px-6 xl:px-8 flex items-center justify-between gap-2 xl:gap-0 z-20">
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        {onOpenMenu && (
          <button
            type="button"
            onClick={onOpenMenu}
            aria-label="Open navigation menu"
            className="xl:hidden inline-flex items-center justify-center min-w-[44px] min-h-[44px] -ml-1 rounded-lg text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}
        <img
          src="/logo.png"
          alt="Bangalore Turf Club"
          className="w-7 h-7 object-contain shrink-0"
        />
        <span className="text-xs sm:text-sm font-semibold text-slate-900 tracking-tight truncate">
          Bangalore Turf Club · Racing Department
        </span>
      </div>

      <div className="flex items-center gap-2 xl:gap-3 shrink-0">
        <div className="hidden md:flex items-center gap-1.5 text-xs text-slate-600">
          <Calendar className="w-3.5 h-3.5 text-slate-400" />
          <span suppressHydrationWarning>{formattedDate}</span>
        </div>

        <div className="hidden xl:inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-xs font-medium text-slate-700">
          <span className="w-2 h-2 rounded-full bg-[#2563EB]" />
          <span suppressHydrationWarning>{seasonLabel}</span>
        </div>

        <div className="flex xl:hidden items-center gap-1.5">
          {user && (
            <div className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs">
              <span className="font-semibold text-slate-800 max-w-[110px] truncate">{user.name}</span>
              <span className="text-slate-400">·</span>
              <span className="text-[11px] font-medium text-slate-600">{formatRoleLabel(user.role)}</span>
            </div>
          )}
          <button
            type="button"
            onClick={() => logout()}
            aria-label="Logout"
            className="inline-flex items-center justify-center gap-1.5 min-w-[44px] min-h-[44px] px-2.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            <span className="hidden sm:inline">Logout</span>
          </button>
        </div>

        <div className="hidden xl:flex w-8 h-8 rounded-full bg-[#12306B] text-white items-center justify-center font-bold text-xs shadow-xs">
          <User className="w-4 h-4 text-white" />
        </div>
      </div>
    </header>
  );
}
