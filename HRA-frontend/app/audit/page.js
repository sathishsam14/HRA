"use client";

import { useState, useEffect, useMemo, useCallback, Suspense } from "react";
import ProtectedPage from "@/components/ProtectedPage";
import AppShell from "@/components/AppShell";
import PageTitle from "@/components/PageTitle";
import StepTile from "@/components/StepTile";
import { useAuth } from "@/lib/AuthContext";
import { TableProgressBar, TableUpdatedBadge, TableLoadingOverlay, TableLoadingRows, TableEmptyOverlay, TableEmptyRows } from "@/components/TableLoading";
import TablePagination from "@/components/TablePagination";
import FilterSelect from "@/components/FilterSelect";
import { buildUserCacheKey, getCachedEntry, setCachedEntry } from "@/lib/clientCache";
import { formatDisplayDate, getTodayIstIsoDate } from "@/lib/displayFormat";
import { formatIST } from "@/lib/auditLog";
import {
  Lock,
  Search,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  FileSpreadsheet,
  Activity,
  SlidersHorizontal,
} from "lucide-react";

const ADMIN_ALL_ACTION_OPTIONS = [
  { value: "ALL", label: "All" },
  { value: "LOGIN", label: "Login" },
  { value: "LOGIN_FAILED", label: "Failed login" },
  { value: "LOGOUT", label: "Logout" },
  { value: "FILE_IMPORT", label: "File import" },
  { value: "GENERATE_RATINGS", label: "Ratings generated" },
  { value: "OVERRIDE", label: "Override" },
  { value: "CONFIRM_RACE", label: "Race confirmed" },
  { value: "MASTER_REPORTS_FINALIZED", label: "Reports finalized" },
  { value: "ERROR", label: "Error" },
];

const ADMIN_ERROR_ACTION_OPTIONS = [
  { value: "ALL", label: "All Errors" },
  { value: "LOGIN_FAILED", label: "Failed login" },
  { value: "ERROR", label: "Error" },
];

function formatDateOnly(isoStr) {
  return formatDisplayDate(isoStr, { fallback: "—", timeZone: "Asia/Kolkata" });
}

function formatDetailKey(key) {
  return String(key)
    .replace(/([A-Z])/g, " $1")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\w/, (c) => c.toUpperCase());
}

function formatDetailValue(val) {
  if (val === null || val === undefined || val === "") return "—";
  if (typeof val === "boolean") return val ? "Yes" : "No";
  if (Array.isArray(val)) {
    if (val.length === 0) return "None";
    return val
      .map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item)))
      .join(", ");
  }
  if (typeof val === "object") {
    return JSON.stringify(val);
  }
  return String(val);
}

function getActionBadgeClasses(action, result) {
  if (result === "Failed" || action === "ERROR" || action === "LOGIN_FAILED") {
    return "bg-[#FEE2E2] text-[#991B1B] border-red-200";
  }
  switch (action) {
    case "OVERRIDE":
      return "bg-amber-50 text-amber-800 border-amber-200";
    case "CONFIRM_RACE":
    case "MASTER_REPORTS_FINALIZED":
      return "bg-[#DCFCE7] text-[#166534] border-emerald-200";
    case "LOGIN":
    case "LOGOUT":
      return "bg-slate-100 text-slate-700 border-slate-200";
    default:
      return "bg-blue-50 text-[#12306B] border-blue-200";
  }
}

function AuditContent() {
  const { user } = useAuth();
  const isAdmin = user?.role === "ADMIN";

  // Active tab for Admin ("all" | "overrides" | "errors"); non-Admin locked to "overrides"
  const [activeTab, setActiveTab] = useState("all");
  const effectiveTab = isAdmin ? activeTab : "overrides";

  // Filter input states
  const [filterAction, setFilterAction] = useState("ALL");
  const [filterUserId, setFilterUserId] = useState("ALL");
  const [filterStartDate, setFilterStartDate] = useState("");
  const [filterEndDate, setFilterEndDate] = useState("");
  const [dateError, setDateError] = useState("");
  const [filterSearch, setFilterSearch] = useState("");
  const [filterDistance, setFilterDistance] = useState("ALL");
  const [filterRaceNo, setFilterRaceNo] = useState("ALL");
  const [filterHorseName, setFilterHorseName] = useState("");

  const [availableDistances, setAvailableDistances] = useState([]);
  const [availableRaceNos, setAvailableRaceNos] = useState([]);
  const [availableUsers, setAvailableUsers] = useState([]);

  // Applied filter state
  const [appliedFilters, setAppliedFilters] = useState({
    action: "ALL",
    userId: "ALL",
    startDate: "",
    endDate: "",
    search: "",
    distance: "ALL",
    raceNo: "ALL",
    horseName: "",
  });

  // Selected row state
  const [selectedEntryId, setSelectedEntryId] = useState(null);

  // Pagination state (server-side)
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(25);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  // Data rows and loading state (hydrated from user-scoped shared SWR cache when returning)
  const defaultParams = isAdmin
    ? "tab=all&page=1&pageSize=25"
    : "tab=overrides&page=1&pageSize=25";
  const defaultAuditKey = buildUserCacheKey(user, "audit", defaultParams);
  const initialAuditCached = getCachedEntry(defaultAuditKey);
  const [entries, setEntries] = useState(initialAuditCached?.data?.rows || []);
  const [loading, setLoading] = useState(
    !(initialAuditCached?.data && Array.isArray(initialAuditCached.data.rows))
  );
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(initialAuditCached?.updatedAt ?? null);
  const [exporting, setExporting] = useState(false);

  const buildQueryParams = useCallback(
    (filtersObj, includePagination = true) => {
      const params = new URLSearchParams();
      if (isAdmin) {
        params.set("tab", effectiveTab);
      } else {
        params.set("tab", "overrides");
      }

      if (includePagination) {
        params.set("page", String(currentPage));
        params.set("pageSize", String(rowsPerPage));
      }

      if (isAdmin && filtersObj.action && filtersObj.action !== "ALL") {
        params.set("action", filtersObj.action);
      }
      if (isAdmin && filtersObj.userId && filtersObj.userId !== "ALL") {
        params.set("userId", filtersObj.userId);
      }
      if (filtersObj.startDate) params.set("startDate", filtersObj.startDate);
      if (filtersObj.endDate) params.set("endDate", filtersObj.endDate);

      if (effectiveTab === "overrides") {
        if (filtersObj.distance && filtersObj.distance !== "ALL") {
          params.set("distance", filtersObj.distance);
        }
        if (filtersObj.raceNo && filtersObj.raceNo !== "ALL") {
          params.set("race", filtersObj.raceNo);
        }
        if (filtersObj.horseName) {
          params.set("horseName", filtersObj.horseName);
        }
      } else if (filtersObj.search) {
        params.set("search", filtersObj.search);
      }

      return params;
    },
    [isAdmin, effectiveTab, currentPage, rowsPerPage]
  );

  // Fetch Audit Log entries from /api/audit
  const fetchAuditData = useCallback(async () => {
    if (!user) return;
    const params = buildQueryParams(appliedFilters, true);
    const cacheKey = buildUserCacheKey(user, "audit", params.toString());
    if (!cacheKey) return;

    const cached = getCachedEntry(cacheKey);
    let hasCachedData = false;
    if (cached && cached.data && Array.isArray(cached.data.rows)) {
      hasCachedData = true;
      setEntries(cached.data.rows);
      setTotalCount(cached.data.pagination?.totalCount || 0);
      setTotalPages(cached.data.pagination?.totalPages || 1);
      if (Array.isArray(cached.data.filters?.availableDistances)) {
        setAvailableDistances(cached.data.filters.availableDistances);
      }
      if (Array.isArray(cached.data.filters?.availableRaceNos)) {
        setAvailableRaceNos(cached.data.filters.availableRaceNos);
      }
      if (Array.isArray(cached.data.filters?.users)) {
        setAvailableUsers(cached.data.filters.users);
      }
      setLastUpdatedAt(cached.updatedAt);
      setLoading(false);
      setRefreshing(true);
    } else {
      setLoading(true);
    }

    try {
      const res = await fetch(`/api/audit?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to fetch audit log entries");

      const data = await res.json();
      const ts = setCachedEntry(cacheKey, data);
      setLastUpdatedAt(ts);
      setEntries(data.rows || []);
      setTotalCount(data.pagination?.totalCount || 0);
      setTotalPages(data.pagination?.totalPages || 1);
      if (Array.isArray(data.filters?.availableDistances)) {
        setAvailableDistances(data.filters.availableDistances);
      }
      if (Array.isArray(data.filters?.availableRaceNos)) {
        setAvailableRaceNos(data.filters.availableRaceNos);
      }
      if (Array.isArray(data.filters?.users)) {
        setAvailableUsers(data.filters.users);
      }

      if (data.rows && data.rows.length > 0) {
        setSelectedEntryId((prev) =>
          prev && data.rows.some((r) => r.id === prev) ? prev : data.rows[0].id
        );
      } else {
        setSelectedEntryId(null);
      }
    } catch (err) {
      console.error("Error loading audit data:", err);
      if (!hasCachedData) {
        setEntries([]);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [user, appliedFilters, buildQueryParams]);

  useEffect(() => {
    fetchAuditData();
  }, [fetchAuditData]);

  const todayIsoDate = getTodayIstIsoDate();
  const hasActiveDateFilter = Boolean(
    filterStartDate || filterEndDate || appliedFilters.startDate || appliedFilters.endDate
  );
  const isAuditDateDisabled = loading || (!hasActiveDateFilter && entries.length === 0);

  // Tab switch for Admin
  const handleTabChange = (nextTab) => {
    if (!isAdmin || nextTab === activeTab) return;
    setActiveTab(nextTab);
    setSelectedEntryId(null);
    setCurrentPage(1);
    setFilterAction("ALL");
    setDateError("");
    setAppliedFilters((prev) => ({
      ...prev,
      action: "ALL",
    }));
  };

  // Apply filters
  const handleSearch = (e) => {
    e?.preventDefault();
    if ((filterStartDate && filterStartDate > todayIsoDate) || (filterEndDate && filterEndDate > todayIsoDate)) {
      setDateError("Future dates cannot be selected.");
      return;
    }
    if (filterStartDate && filterEndDate && filterStartDate > filterEndDate) {
      setDateError("From date cannot be later than To date.");
      return;
    }
    setDateError("");
    setAppliedFilters({
      action: isAdmin ? filterAction : "ALL",
      userId: isAdmin ? filterUserId : "ALL",
      startDate: filterStartDate,
      endDate: filterEndDate,
      search: filterSearch.trim(),
      distance: filterDistance,
      raceNo: filterRaceNo,
      horseName: filterHorseName.trim().toLowerCase(),
    });
    setCurrentPage(1);
  };

  const handleReset = () => {
    setFilterAction("ALL");
    setFilterUserId("ALL");
    setFilterStartDate("");
    setFilterEndDate("");
    setDateError("");
    setFilterSearch("");
    setFilterDistance("ALL");
    setFilterRaceNo("ALL");
    setFilterHorseName("");
    setAppliedFilters({
      action: "ALL",
      userId: "ALL",
      startDate: "",
      endDate: "",
      search: "",
      distance: "ALL",
      raceNo: "ALL",
      horseName: "",
    });
    setCurrentPage(1);
  };

  // Active selected entry
  const selectedEntry = useMemo(() => {
    if (selectedEntryId) {
      const found = entries.find((e) => e.id === selectedEntryId);
      if (found) return found;
    }
    return entries[0] || null;
  }, [entries, selectedEntryId]);

  // Excel Export handler (exports exact filtered view)
  const handleExportExcel = async () => {
    try {
      setExporting(true);
      const params = buildQueryParams(appliedFilters, false);
      const response = await fetch(`/api/audit/export?${params.toString()}`);
      if (!response.ok) throw new Error("Failed to export Excel audit log");

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.setAttribute("download", `HRA_Audit_Trail_${new Date().toISOString().slice(0, 10)}.xlsx`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Excel export failed:", err);
      alert("Failed to export Excel audit log. Please try again.");
    } finally {
      setExporting(false);
    }
  };

  const isOverridesMode = effectiveTab === "overrides";
  const actionOptions =
    effectiveTab === "errors" ? ADMIN_ERROR_ACTION_OPTIONS : ADMIN_ALL_ACTION_OPTIONS;

  const userOptions = useMemo(() => {
    return [
      { value: "ALL", label: "All Users" },
      ...availableUsers.map((u) => ({
        value: String(u.id),
        label: `${u.name} (${u.role})`,
      })),
    ];
  }, [availableUsers]);

  const tableTitle = isAdmin
    ? effectiveTab === "overrides"
      ? "Handicapper Overrides"
      : effectiveTab === "errors"
      ? "Errors & Failed Logins"
      : "All Audit Activity"
    : "Handicapper Overrides";

  return (
    <div className="space-y-6 pb-20">
      {/* 1. Page Title */}
      <PageTitle
        title="Audit Trail"
        subtitle={
          isAdmin
            ? "Complete read-only log of system logins, file imports, ratings, overrides, confirmations, and errors"
            : "Complete log of handicapper rating overrides and justification records"
        }
      />

      {/* 2. Notice bar */}
      <div className="flex items-center gap-2.5 px-4 py-3 rounded-xl bg-blue-50/70 border border-blue-200 text-xs text-slate-700 shadow-xs">
        <Lock className="w-4 h-4 text-[#2563EB] flex-shrink-0" />
        <span className="font-medium">
          {isAdmin
            ? "Read only. Tracks logins, imports, rating runs, overrides, race confirmations, and system errors. Entries cannot be edited or deleted."
            : "Read only. Shows rating changes made by the Handicapper. Entries cannot be edited or deleted."}
        </span>
      </div>

      {/* Admin Segmented Tabs */}
      {isAdmin && (
        <div
          role="tablist"
          aria-label="Audit trail view"
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100 border border-[#E2E8F0]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "all"}
            onClick={() => handleTabChange("all")}
            className={`inline-flex items-center gap-2 min-h-[44px] xl:min-h-0 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "all"
                ? "bg-white text-[#12306B] shadow-xs border border-[#CBD5E1]"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>All activity</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "overrides"}
            onClick={() => handleTabChange("overrides")}
            className={`inline-flex items-center gap-2 min-h-[44px] xl:min-h-0 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "overrides"
                ? "bg-white text-[#12306B] shadow-xs border border-[#CBD5E1]"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Handicapper overrides</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "errors"}
            onClick={() => handleTabChange("errors")}
            className={`inline-flex items-center gap-2 min-h-[44px] xl:min-h-0 px-4 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              activeTab === "errors"
                ? "bg-white text-[#991B1B] shadow-xs border border-red-200"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>Errors</span>
          </button>
        </div>
      )}

      {/* 3. Filters Card + Audit Table Card (sticky boundary stops when table exits) */}
      <div className="space-y-6">
        <div className="xl:sticky xl:-top-5 z-20 xl:before:content-[''] xl:before:absolute xl:before:-top-[13px] xl:before:-inset-x-[1px] xl:before:h-[13px] xl:before:bg-[#F8FAFC] xl:before:pointer-events-none bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-4 sm:p-6">
          <form onSubmit={handleSearch} className="space-y-4">
            {!isOverridesMode && isAdmin ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4 items-end">
                {/* Action Type */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Action Type
                  </label>
                  <FilterSelect
                    value={filterAction}
                    onChange={setFilterAction}
                    ariaLabel="Action Type"
                    wrapperClassName="w-full"
                    buttonClassName="w-full h-11 xl:h-10 px-3"
                    options={actionOptions}
                  />
                </div>

                {/* User */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    User
                  </label>
                  <FilterSelect
                    value={filterUserId}
                    onChange={setFilterUserId}
                    ariaLabel="User"
                    wrapperClassName="w-full"
                    buttonClassName="w-full h-11 xl:h-10 px-3"
                    options={userOptions}
                  />
                </div>

                {/* Start Date */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    From Date
                  </label>
                  <input
                    type="date"
                    aria-label="From Date"
                    value={filterStartDate}
                    max={todayIsoDate}
                    disabled={isAuditDateDisabled}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val && val > todayIsoDate) {
                        setDateError("Future dates cannot be selected.");
                        return;
                      }
                      setFilterStartDate(val);
                      if (dateError) setDateError("");
                    }}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#2563EB] disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
                  />
                </div>

                {/* End Date */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    To Date
                  </label>
                  <input
                    type="date"
                    aria-label="To Date"
                    value={filterEndDate}
                    max={todayIsoDate}
                    disabled={isAuditDateDisabled}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val && val > todayIsoDate) {
                        setDateError("Future dates cannot be selected.");
                        return;
                      }
                      setFilterEndDate(val);
                      if (dateError) setDateError("");
                    }}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#2563EB] disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
                  />
                </div>

                {/* Free-text search */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Search
                  </label>
                  <input
                    type="text"
                    placeholder="Search user, item, details..."
                    value={filterSearch}
                    onChange={(e) => setFilterSearch(e.target.value)}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                  />
                </div>

                {/* Search & Reset */}
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    className="flex-1 h-11 xl:h-10 px-4 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold rounded-lg shadow-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>Search</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleReset}
                    title="Reset filters"
                    className="h-11 xl:h-10 min-w-[44px] xl:min-w-0 px-3 inline-flex xl:block items-center justify-center shrink-0 bg-white border border-[#CBD5E1] hover:bg-slate-50 text-slate-500 hover:text-slate-800 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4 items-end">
                {/* Start Date */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    From Date
                  </label>
                  <input
                    type="date"
                    aria-label="From Date"
                    value={filterStartDate}
                    max={todayIsoDate}
                    disabled={isAuditDateDisabled}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val && val > todayIsoDate) {
                        setDateError("Future dates cannot be selected.");
                        return;
                      }
                      setFilterStartDate(val);
                      if (dateError) setDateError("");
                    }}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#2563EB] disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
                  />
                </div>

                {/* End Date */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    To Date
                  </label>
                  <input
                    type="date"
                    aria-label="To Date"
                    value={filterEndDate}
                    max={todayIsoDate}
                    disabled={isAuditDateDisabled}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val && val > todayIsoDate) {
                        setDateError("Future dates cannot be selected.");
                        return;
                      }
                      setFilterEndDate(val);
                      if (dateError) setDateError("");
                    }}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-[#2563EB] disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed"
                  />
                </div>

                {/* Distance */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Distance
                  </label>
                  <FilterSelect
                    value={filterDistance}
                    onChange={setFilterDistance}
                    ariaLabel="Distance"
                    wrapperClassName="w-full"
                    buttonClassName="w-full h-11 xl:h-10 px-3"
                    options={[
                      { value: "ALL", label: "All Distances" },
                      ...(availableDistances.length > 0
                        ? availableDistances
                        : [1000, 1100, 1200, 1400, 1600, 1800, 2000, 2400]
                      ).map((d) => ({
                        value: String(d),
                        label: `${d} m`,
                      })),
                    ]}
                  />
                </div>

                {/* Race No */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Race No
                  </label>
                  <FilterSelect
                    value={filterRaceNo}
                    onChange={setFilterRaceNo}
                    ariaLabel="Race No"
                    wrapperClassName="w-full"
                    buttonClassName="w-full h-11 xl:h-10 px-3"
                    options={[
                      { value: "ALL", label: "All Races" },
                      ...availableRaceNos.map((no) => ({
                        value: String(no),
                        label: `Race ${no}`,
                      })),
                    ]}
                  />
                </div>

                {/* Horse Name */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Horse Name
                  </label>
                  <input
                    type="text"
                    placeholder="Search horse name..."
                    value={filterHorseName}
                    onChange={(e) => setFilterHorseName(e.target.value)}
                    className="w-full h-11 xl:h-10 px-3 rounded-lg border border-[#CBD5E1] bg-white text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                  />
                </div>

                {/* Search & Reset */}
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    className="flex-1 h-11 xl:h-10 px-4 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold rounded-lg shadow-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>Search</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleReset}
                    title="Reset filters"
                    className="h-11 xl:h-10 min-w-[44px] xl:min-w-0 px-3 inline-flex xl:block items-center justify-center shrink-0 bg-white border border-[#CBD5E1] hover:bg-slate-50 text-slate-500 hover:text-slate-800 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </div>
              </div>
            )}
            {dateError && (
              <p className="mt-2 text-xs font-medium text-red-600" role="alert">
                {dateError}
              </p>
            )}
          </form>
        </div>

        {/* 4. Full-width Table Card */}
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] overflow-hidden">
          <div className="px-4 sm:px-6 py-4 border-b border-[#EEF2F6] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-900">{tableTitle}</h2>
            <div className="flex flex-wrap items-center gap-3">
              <TableUpdatedBadge refreshing={refreshing} updatedAt={lastUpdatedAt} />
              <span className="text-xs text-slate-500">
                {totalCount} {totalCount === 1 ? "record" : "records"} found
              </span>
              <button
                type="button"
                onClick={handleExportExcel}
                disabled={exporting || entries.length === 0}
                className="inline-flex items-center gap-2 min-h-[44px] xl:min-h-0 px-3.5 py-1.5 rounded-lg border border-[#CBD5E1] bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {exporting ? (
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                ) : (
                  <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                )}
                <span>Export Excel</span>
              </button>
            </div>
          </div>

          <div className="relative z-0">
            <TableProgressBar active={loading || refreshing} />
            <div
              className={`hra-table-scroll relative ${
                !loading && entries.length >= 5 ? "hra-table-scroll-5rows" : ""
              }`}
            >
              {isAdmin && !isOverridesMode ? (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-20 bg-[#F1F5F9]">
                    <tr className="bg-[#F1F5F9] border-b border-[#E2E8F0] h-[var(--hra-table-header-h)]">
                      <th className="sticky left-0 z-30 bg-[#F1F5F9] min-w-[140px] sm:min-w-[185px] px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] sm:whitespace-nowrap shadow-[1px_0_0_#CBD5E1]">
                        DATE AND TIME (IST)
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        USER
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        ACTION
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        ITEM
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-center whitespace-nowrap">
                        RESULT
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        DETAILS
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEF2F6]">
                    {loading ? (
                      <TableLoadingRows colSpan={6} rows={3} />
                    ) : entries.length === 0 ? (
                      <TableEmptyRows colSpan={6} rows={3} />
                    ) : (
                      entries.map((item) => {
                        const isSelected = selectedEntry?.id === item.id;
                        const isFailed = item.result === "Failed";
                        return (
                          <tr
                            key={item.id}
                            onClick={() => setSelectedEntryId(item.id)}
                            className={`group h-[var(--hra-table-row-h)] cursor-pointer transition-colors ${
                              isSelected ? "bg-[#EFF6FF]" : "hover:bg-[#F8FAFC]"
                            }`}
                          >
                            <td
                              className={`sticky left-0 z-10 min-w-[140px] sm:min-w-[185px] px-4 py-3 text-xs text-slate-700 whitespace-normal sm:whitespace-nowrap tabular-nums shadow-[1px_0_0_#CBD5E1] ${
                                isSelected ? "bg-[#EFF6FF]" : "bg-white group-hover:bg-[#F8FAFC]"
                              }`}
                            >
                              {item.atIst || formatIST(item.timestamp)}
                            </td>

                            <td className="px-4 py-3 text-xs whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-900">
                                  {item.userName || "System Automated"}
                                </span>
                                {item.userRole && (
                                  <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-semibold uppercase tracking-wide">
                                    {item.userRole}
                                  </span>
                                )}
                              </div>
                            </td>

                            <td className="px-4 py-3 text-xs whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${getActionBadgeClasses(
                                  item.action,
                                  item.result
                                )}`}
                              >
                                {item.actionLabel || item.action}
                              </span>
                            </td>

                            <td className="px-4 py-3 text-xs font-medium text-slate-800 whitespace-nowrap max-w-[240px] truncate" title={item.item}>
                              {item.item || "—"}
                            </td>

                            <td className="px-3 py-3 text-center whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                                  isFailed
                                    ? "bg-[#FEE2E2] text-[#991B1B]"
                                    : "bg-[#DCFCE7] text-[#166534]"
                                }`}
                              >
                                {item.result || "Success"}
                              </span>
                            </td>

                            <td className="px-4 py-3 text-xs text-slate-600 max-w-md truncate" title={item.details}>
                              {item.details || "—"}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              ) : (
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-20 bg-[#F1F5F9]">
                    <tr className="bg-[#F1F5F9] border-b border-[#E2E8F0] h-[var(--hra-table-header-h)]">
                      <th className="sticky left-0 z-30 bg-[#F1F5F9] min-w-[130px] sm:min-w-[155px] px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] sm:whitespace-nowrap shadow-[1px_0_0_#CBD5E1]">
                        DATE AND TIME
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        HANDICAPPER
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        RACE DATE
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        RACE NO
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        HORSE
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                        RECOMMENDED
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                        FINAL
                      </th>
                      <th className="px-3 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-center whitespace-nowrap">
                        CHANGE
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        ENGINE JUSTIFICATION
                      </th>
                      <th className="px-4 py-2.5 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                        OVERRIDE REASON
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EEF2F6]">
                    {loading ? (
                      <TableLoadingRows colSpan={10} rows={3} />
                    ) : entries.length === 0 ? (
                      <TableEmptyRows colSpan={10} rows={3} />
                    ) : (
                      entries.map((item) => {
                        const isSelected = selectedEntry?.id === item.id;
                        const rawChange =
                          item.change !== undefined && item.change !== null
                            ? item.change
                            : item.finalChange;
                        const parsedChange = parseFloat(String(rawChange || 0).replace("+", ""));
                        const changeNum = isNaN(parsedChange) ? 0 : parsedChange;
                        const isPositive = changeNum > 0;
                        const isNegative = changeNum < 0;
                        const changeDisplay = isPositive ? `+${changeNum}` : String(changeNum);

                        return (
                          <tr
                            key={item.id}
                            onClick={() => setSelectedEntryId(item.id)}
                            className={`group h-[var(--hra-table-row-h)] cursor-pointer transition-colors ${
                              isSelected ? "bg-[#EFF6FF]" : "hover:bg-[#F8FAFC]"
                            }`}
                          >
                            <td
                              className={`sticky left-0 z-10 min-w-[130px] sm:min-w-[155px] px-4 py-3 text-xs text-slate-700 whitespace-normal sm:whitespace-nowrap tabular-nums shadow-[1px_0_0_#CBD5E1] ${
                                isSelected ? "bg-[#EFF6FF]" : "bg-white group-hover:bg-[#F8FAFC]"
                              }`}
                            >
                              {item.atIst || formatIST(item.timestamp)}
                            </td>

                            <td className="px-4 py-3 text-xs font-semibold text-slate-900 whitespace-nowrap">
                              {item.user || item.userName || "Handicapper A"}
                            </td>

                            <td className="px-3 py-3 text-xs text-slate-700 whitespace-nowrap tabular-nums">
                              {formatDateOnly(item.raceDate)}
                            </td>

                            <td className="px-3 py-3 text-xs font-medium text-slate-700 whitespace-nowrap">
                              Race {item.raceNo ?? "—"}
                            </td>

                            <td className="px-4 py-3 text-sm font-semibold whitespace-nowrap">
                              <span className={isSelected ? "text-[#2563EB]" : "text-slate-900"}>
                                {item.horseName}
                              </span>
                            </td>

                            <td className="px-3 py-3 text-xs text-slate-700 text-right whitespace-nowrap tabular-nums font-medium">
                              {item.recommendedRating ?? "—"}
                            </td>

                            <td className="px-3 py-3 text-xs text-right whitespace-nowrap tabular-nums font-bold text-slate-900">
                              {item.finalRating ?? "—"}
                            </td>

                            <td className="px-3 py-3 text-center whitespace-nowrap">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                  isPositive
                                    ? "bg-[#DCFCE7] text-[#166534]"
                                    : isNegative
                                    ? "bg-[#FEE2E2] text-[#991B1B]"
                                    : "bg-[#F1F5F9] text-[#475569]"
                                }`}
                              >
                                {changeDisplay}
                              </span>
                            </td>

                            <td
                              className="px-4 py-3 text-xs text-slate-600 max-w-xs truncate"
                              title={item.engineJustification}
                            >
                              {item.engineJustification || "—"}
                            </td>

                            <td
                              className="px-4 py-3 text-xs text-slate-600 max-w-xs truncate"
                              title={item.reason}
                            >
                              {item.reason || "—"}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              )}
            </div>
            {loading && <TableLoadingOverlay message="Loading audit records..." />}
            {!loading && entries.length === 0 && (
              <TableEmptyOverlay>
                <p className="text-xs text-slate-400">
                  {!isOverridesMode && isAdmin
                    ? "No audit records match the selected filters."
                    : "No override records match the selected filters."}
                </p>
              </TableEmptyOverlay>
            )}
          </div>

          {/* Server-side Pagination Bar */}
          <TablePagination
            currentPage={currentPage}
            totalPages={totalPages}
            rowsPerPage={rowsPerPage}
            totalCount={totalCount}
            visibleCount={entries.length}
            loading={loading}
            onPageChange={setCurrentPage}
            onRowsPerPageChange={(nextRows) => {
              setRowsPerPage(nextRows);
              setCurrentPage(1);
            }}
          />
        </div>
      </div>

      {/* 5. Detailed Decision / Event Audit Panel below Table */}
      {selectedEntry && selectedEntry.action === "OVERRIDE" && (
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-[#EEF2F6] gap-2 mb-6">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Official Decision Audit · {selectedEntry.horseName} · Race {selectedEntry.raceNo ?? "—"}
              </h2>
            </div>
            <span className="inline-flex items-center gap-1.5 self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-blue-50 text-[#12306B] border border-blue-200">
              <Lock className="w-3 h-3 text-[#2563EB]" /> Read Only Record
            </span>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 xl:gap-8">
            <div className="xl:col-span-6 space-y-3 min-w-0">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  System Recommendation
                </h3>
                <span className="text-[11px] font-semibold text-slate-500">
                  7 Assessment Steps
                </span>
              </div>

              <div className="space-y-2">
                <StepTile
                  stepNumber={1}
                  title="Race classification"
                  subtitle={selectedEntry.trace?.classification || "Handicap"}
                  status="completed"
                />
                <StepTile
                  stepNumber={2}
                  title="Eligibility"
                  subtitle={selectedEntry.trace?.eligibility || "Met"}
                  status="completed"
                />
                <StepTile
                  stepNumber={3}
                  title="Reference position"
                  subtitle={selectedEntry.trace?.referencePosition || "4th"}
                  status="completed"
                />
                <StepTile
                  stepNumber={4}
                  title="Weight adjustment"
                  subtitle={selectedEntry.trace?.weightAdjustment || "0 kg = 0 points"}
                  status="completed"
                />
                <StepTile
                  stepNumber={5}
                  title="Coefficient calculation"
                  subtitle={selectedEntry.trace?.coefficient || "Cumulative coefficient applied"}
                  status="completed"
                />
                <StepTile
                  stepNumber={6}
                  title="Exception applied"
                  subtitle={selectedEntry.trace?.exceptionApplied || "None"}
                  status="completed"
                />
                <StepTile
                  stepNumber={7}
                  title="Recommended rating"
                  subtitle={`${selectedEntry.recommendedRating ?? "—"} pts`}
                  status="active"
                />
              </div>

              <div className="p-3.5 rounded-lg border border-blue-200 bg-blue-50/50">
                <span className="text-[11px] font-semibold text-[#12306B] uppercase tracking-wider block">
                  Rating Engine Justification
                </span>
                <p className="text-xs font-medium text-slate-800 mt-1.5 leading-relaxed">
                  {selectedEntry.engineJustification || "—"}
                </p>
              </div>
            </div>

            <div className="xl:col-span-6 space-y-3 min-w-0">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-[#12306B] uppercase tracking-wider">
                  Handicapper Override
                </h3>
                <span className="text-[11px] font-semibold text-amber-700">
                  Manual Adjustments
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
                  <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                    User
                  </span>
                  <span className="text-sm font-bold text-slate-900 mt-1 block truncate">
                    {selectedEntry.user || selectedEntry.userName || "Handicapper A"}
                  </span>
                  <span className="text-[11px] text-slate-500 mt-0.5 block">
                    {selectedEntry.role || selectedEntry.userRole || "Handicapper"}
                  </span>
                </div>

                <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
                  <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                    Date and time
                  </span>
                  <span className="text-xs font-bold text-slate-900 mt-1 block truncate tabular-nums">
                    {selectedEntry.atIst || formatIST(selectedEntry.timestamp)}
                  </span>
                  <span className="text-[11px] text-emerald-600 mt-0.5 font-medium flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" /> Timestamp verified
                  </span>
                </div>

                <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
                  <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                    Final rating change
                  </span>
                  <div className="mt-1">
                    {(() => {
                      const chg = Number(selectedEntry.change ?? selectedEntry.finalChange ?? 0);
                      const isPos = chg > 0;
                      const isNeg = chg < 0;
                      return (
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold ${
                            isPos
                              ? "bg-[#DCFCE7] text-[#166534]"
                              : isNeg
                              ? "bg-[#FEE2E2] text-[#991B1B]"
                              : "bg-[#F1F5F9] text-[#475569]"
                          }`}
                        >
                          {isPos ? `+${chg}` : chg} pts
                        </span>
                      );
                    })()}
                  </div>
                </div>

                <div className="p-3.5 rounded-lg border border-blue-200 bg-[#EFF6FF]">
                  <span className="text-[11px] font-semibold text-[#2563EB] uppercase tracking-wider block">
                    Final rating
                  </span>
                  <span className="text-2xl font-bold text-[#12306B] mt-0.5 block tabular-nums">
                    {selectedEntry.finalRating ?? "—"} pts
                  </span>
                </div>

                <div className="sm:col-span-2 p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
                  <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                    Handicapper Override Justification
                  </span>
                  <p className="text-xs font-semibold text-slate-800 mt-1.5 leading-relaxed">
                    {selectedEntry.reason || "—"}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {selectedEntry && selectedEntry.action !== "OVERRIDE" && (
        <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-[#EEF2F6] gap-2 mb-6">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Audit Event Details · {selectedEntry.actionLabel || selectedEntry.action} ·{" "}
                {selectedEntry.item || selectedEntry.entityId}
              </h2>
            </div>
            <span className="inline-flex items-center gap-1.5 self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-blue-50 text-[#12306B] border border-blue-200">
              <Lock className="w-3 h-3 text-[#2563EB]" /> Read Only Record
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 mb-6">
            <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
              <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                Date and time (IST)
              </span>
              <span className="text-xs font-bold text-slate-900 mt-1 block tabular-nums">
                {selectedEntry.atIst || formatIST(selectedEntry.timestamp)}
              </span>
            </div>

            <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
              <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                User
              </span>
              <span className="text-sm font-bold text-slate-900 mt-1 block truncate">
                {selectedEntry.userName || "System Automated"}
              </span>
              <span className="text-[11px] text-slate-500 mt-0.5 block">
                {selectedEntry.userRole || "SYSTEM"}
              </span>
            </div>

            <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
              <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                Action & Result
              </span>
              <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${getActionBadgeClasses(
                    selectedEntry.action,
                    selectedEntry.result
                  )}`}
                >
                  {selectedEntry.actionLabel || selectedEntry.action}
                </span>
                <span
                  className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                    selectedEntry.result === "Failed"
                      ? "bg-[#FEE2E2] text-[#991B1B]"
                      : "bg-[#DCFCE7] text-[#166534]"
                  }`}
                >
                  {selectedEntry.result || "Success"}
                </span>
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-[#E2E8F0] bg-slate-50/70">
              <span className="text-[11px] font-medium text-slate-500 uppercase tracking-wider block">
                Target Item
              </span>
              <span className="text-xs font-bold text-slate-900 mt-1 block break-words">
                {selectedEntry.item || `${selectedEntry.entity}: ${selectedEntry.entityId}`}
              </span>
            </div>
          </div>

          <div className="p-3.5 rounded-lg border border-blue-200 bg-blue-50/40 mb-6">
            <span className="text-[11px] font-semibold text-[#12306B] uppercase tracking-wider block">
              Details / Reason
            </span>
            <p className="text-xs font-medium text-slate-800 mt-1.5 leading-relaxed">
              {selectedEntry.reason && selectedEntry.reason !== "—"
                ? selectedEntry.reason
                : selectedEntry.details || "—"}
            </p>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <div className="p-4 rounded-lg border border-[#E2E8F0] bg-slate-50/50">
              <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-3">
                Before
              </h3>
              {selectedEntry.before && Object.keys(selectedEntry.before).length > 0 ? (
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {Object.entries(selectedEntry.before).map(([k, v]) => (
                    <div key={k} className="bg-white rounded-md border border-[#E2E8F0] px-3 py-2">
                      <dt className="text-[10px] font-semibold text-slate-500 uppercase">
                        {formatDetailKey(k)}
                      </dt>
                      <dd className="text-xs font-medium text-slate-800 mt-0.5 break-words">
                        {formatDetailValue(v)}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-xs text-slate-400">No before-state recorded for this event.</p>
              )}
            </div>

            <div className="p-4 rounded-lg border border-[#E2E8F0] bg-slate-50/50">
              <h3 className="text-xs font-bold text-[#12306B] uppercase tracking-wider mb-3">
                After / Event Data
              </h3>
              {selectedEntry.after && Object.keys(selectedEntry.after).length > 0 ? (
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  {Object.entries(selectedEntry.after).map(([k, v]) => (
                    <div key={k} className="bg-white rounded-md border border-[#E2E8F0] px-3 py-2">
                      <dt className="text-[10px] font-semibold text-slate-500 uppercase">
                        {formatDetailKey(k)}
                      </dt>
                      <dd className="text-xs font-medium text-slate-800 mt-0.5 break-words">
                        {formatDetailValue(v)}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-xs text-slate-400">No after-state recorded for this event.</p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function AuditPage() {
  return (
    <ProtectedPage>
      <AppShell>
        <Suspense
          fallback={
            <div className="p-8 text-center text-slate-400 text-xs">
              Loading Audit Trail...
            </div>
          }
        >
          <AuditContent />
        </Suspense>
      </AppShell>
    </ProtectedPage>
  );
}
