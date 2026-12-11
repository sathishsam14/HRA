"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  LayoutDashboard,
  Cpu,
  BarChart3,
  History,
  LogOut,
  X,
} from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { canPerform, formatRoleLabel, ROLES } from "@/lib/permissions";
import Pill from "@/components/Pill";

const MENU_ITEMS = [
  {
    name: "Dashboard",
    href: "/dashboard",
    icon: LayoutDashboard,
    permission: "VIEW_DASHBOARD",
  },
  {
    name: "Rating Engine",
    href: "/rating-engine",
    icon: Cpu,
    permission: "VIEW_RATING_ENGINE",
  },
  {
    name: "MIS Report",
    href: "/mis",
    icon: BarChart3,
    permission: "VIEW_MIS",
  },
  {
    name: "Audit Trail",
    href: "/audit",
    icon: History,
    permission: "VIEW_AUDIT",
  },
];

export default function Sidebar({ isOpen = false, onClose }) {
  const pathname = usePathname();
  const { user, logout } = useAuth();

  useEffect(() => {
    onClose?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  const handleLogout = async () => {
    await logout();
  };

  return (
    <>
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/40 xl:hidden"
          onClick={() => onClose?.()}
          aria-hidden="true"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-[240px] flex-shrink-0 bg-[#12306B] text-white flex flex-col min-h-screen transition-transform duration-200 ease-out xl:static xl:z-30 xl:translate-x-0 xl:transition-none ${
          isOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="relative pt-6 px-6 pb-6 flex flex-col items-center border-b border-white/10">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close navigation menu"
              className="xl:hidden absolute top-2 right-2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-white/80 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          )}
          <div className="w-12 h-12 rounded-lg bg-white p-1.5 flex items-center justify-center shadow-xs">
          <img
            src="/logo.png"
            alt="Bangalore Turf Club"
            className="w-full h-full object-contain"
          />
        </div>
        <span className="text-[11px] font-semibold text-white/90 tracking-widest uppercase mt-3 text-center">
          HORSE RATING AUTOMATION
        </span>
      </div>

      {/* Navigation */}
      <nav className="flex-1 py-4">
        {MENU_ITEMS.filter((item) => !item.permission || canPerform(user?.role, item.permission)).map((item) => {
          const Icon = item.icon;
          const isActive =
            pathname === item.href || pathname.startsWith(`${item.href}/`);

          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={() => onClose?.()}
              className={`relative flex items-center gap-3.5 px-6 h-[44px] text-sm font-normal transition-colors ${
                isActive
                  ? "bg-white/10 text-white font-medium"
                  : "text-white/80 hover:bg-white/5 hover:text-white"
              }`}
            >
              {isActive && (
                <span className="absolute left-0 top-0 bottom-0 w-[3px] bg-[#2563EB]" />
              )}
              <Icon className="w-5 h-5 flex-shrink-0" />
              <span>{item.name}</span>
            </Link>
          );
        })}
      </nav>

      {/* User Block at bottom */}
      <div className="p-4 border-t border-white/10 bg-[#0E2554]/40">
        <div className="flex items-center justify-between mb-2">
          <div className="min-w-0 pr-2">
            <div className="text-xs font-semibold text-white truncate">
              {user?.name || "David Sterling"}
            </div>
            <div className="text-[11px] text-white/60 truncate">
              {user?.email || `${user?.username || "david.s"}@btc.in`}
            </div>
          </div>
          <Pill
            variant={user?.role === ROLES.ADMIN ? "navy" : "grey"}
            size="sm"
            className="!text-[10px] !px-2 !py-0.5 border-white/20 bg-white/15 text-white"
          >
            {formatRoleLabel(user?.role)}
          </Pill>
        </div>

        <button
          onClick={handleLogout}
          className="w-full h-[44px] xl:h-[36px] mt-2 flex items-center justify-center gap-2 rounded border border-white/20 text-xs text-white/90 hover:bg-white/10 transition-colors font-medium cursor-pointer"
        >
          <LogOut className="w-4 h-4" />
          <span>Logout</span>
        </button>
      </div>
    </aside>
    </>
  );
}
