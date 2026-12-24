"use client";

import { Suspense, useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import ProtectedPage from "@/components/ProtectedPage";
import AppShell from "@/components/AppShell";
import OverrideDialog from "@/components/OverrideDialog";
import { TableProgressBar, TableUpdatedBadge, TableLoadingOverlay, TableLoadingRows } from "@/components/TableLoading";
import TablePagination from "@/components/TablePagination";
import FilterSelect from "@/components/FilterSelect";
import { buildUserCacheKey, getCachedEntry, setCachedEntry, invalidateAllScreenCaches } from "@/lib/clientCache";
import { useAuth } from "@/lib/AuthContext";
import { canPerform, ROLES } from "@/lib/permissions";
import {
  AlertTriangle,
  Lock,
  CheckCircle2,
  Loader2,
  Download,
  Sparkles,
} from "lucide-react";

function getOrdinal(n) {
  if (!n) return "";
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return s[(v - 20) % 10] || s[v] || s[0];
}

function formatDisplayDate(dateStr) {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return String(dateStr);
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function formatMissingReportsText(missingLabels) {
  const list = Array.isArray(missingLabels) ? missingLabels.filter(Boolean) : [];
  if (list.length === 0) return "";
  if (list.length === 1) return `${list[0]} report is missing`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]} reports are missing`;
}

function formatReportDate(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function parseJustification(text) {
  if (!text || typeof text !== "string") return {};

  const sentences = text.split(/(?<=\.)\s+/);
  const resultSentence = sentences[0] || "";
  const ruleMatch = text.match(/BTC history[^:]*:\s*typical change\s*([+-]?\d+)/i);
  const downMatch = text.match(/Statistical downgrade likelihood[^:]*:\s*(\d+%)/i);
  const numMatch = text.match(/Numerical indicators:\s*([^.(]+)/i);
  const adjMatch = text.match(/model adjustment to the rule value\s*([+-]?\d+(?:\.\d+)?)/i);
  const repMatch = text.match(/(?:Steward|Stipe)\/vet\/starter reports[^:]*:\s*([^.]+)/i);
  const noRepMatch = text.match(/No adverse remarks/i);

  return {
    finishDetail: resultSentence,
    ruleChange: ruleMatch ? ruleMatch[1] : null,
    downgradeLikelihood: downMatch ? downMatch[1] : null,
    numericalIndicators: numMatch ? numMatch[1].trim() : null,
    modelAdjustment: adjMatch ? adjMatch[1] : null,
    reportsSummary: repMatch
      ? repMatch[1].trim().replace(/\bstewards?'?\b/gi, "stipe")
      : noRepMatch
      ? "Checked clear: No adverse remarks in reports"
      : null,
  };
}

function RatingEngineContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialRaceParam = searchParams.get("race");

  const { user } = useAuth();
  const canOverride = canPerform(user?.role, "OVERRIDE_RATING");
  const canSubmit = canPerform(user?.role, "SUBMIT_RACE");
  const isManager = user?.role === ROLES.MANAGER;
  const [generateWarning, setGenerateWarning] = useState(null);

  // Filter state
  const [venueFilter, setVenueFilter] = useState("ALL");
  const [dateFilter, setDateFilter] = useState([]);
  const [raceTypeFilter, setRaceTypeFilter] = useState("ALL");
  const [raceNoFilter, setRaceNoFilter] = useState("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [distanceFilter, setDistanceFilter] = useState("ALL");

  // Server data state (hydrated immediately from user-scoped shared client cache on route return)
  const defaultRatingCacheKey = buildUserCacheKey(user, "rating", "default");
  const initialRatingEntry = getCachedEntry(defaultRatingCacheKey);
  const initialRatingCached = initialRatingEntry?.data;
  const [loading, setLoading] = useState(!(initialRatingCached && Array.isArray(initialRatingCached.races) && initialRatingCached.races.length > 0));
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(initialRatingEntry?.updatedAt ?? null);
  const [error, setError] = useState(null);
  const [filterOptions, setFilterOptions] = useState(
    initialRatingCached?.filters || {
      venues: [],
      dates: [],
      raceTypes: [],
      raceNos: [],
      categories: [],
      categoriesByType: { Handicap: [], Terms: [] },
      distances: [],
    }
  );
  const [races, setRaces] = useState(initialRatingCached?.races || []);
  const [heldDates, setHeldDates] = useState(initialRatingCached?.heldDates || []);
  const [reportCheckFailed, setReportCheckFailed] = useState(Boolean(initialRatingCached?.reportCheckFailed));
  const [selectedRaceId, setSelectedRaceId] = useState(() => {
    if (initialRatingCached?.races?.length > 0) return "ALL";
    return null;
  });

  // Computed categories based on race type
  const availableCategories = useMemo(() => {
    if (raceTypeFilter === "Handicap" && filterOptions.categoriesByType?.Handicap) {
      return filterOptions.categoriesByType.Handicap;
    }
    if (raceTypeFilter === "Terms" && filterOptions.categoriesByType?.Terms) {
      return filterOptions.categoriesByType.Terms;
    }
    return filterOptions.categories || [];
  }, [raceTypeFilter, filterOptions]);

  const handleRaceTypeChange = (newType) => {
    setRaceTypeFilter(newType);
    if (newType !== "ALL" && filterOptions.categoriesByType) {
      const allowed = filterOptions.categoriesByType[newType] || [];
      if (categoryFilter !== "ALL" && !allowed.includes(categoryFilter)) {
        setCategoryFilter("ALL");
      }
    }
  };

  // Local working decisions (entryId -> { finalChange, finalRating, overridden, overrideReason })
  const [workingDecisions, setWorkingDecisions] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [downloadingExcel, setDownloadingExcel] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const [overrideModalHorse, setOverrideModalHorse] = useState(null);
  const [selectedHorseId, setSelectedHorseId] = useState(null);
  const [expandedJockeyTrainer, setExpandedJockeyTrainer] = useState(false);
  const [patternInfo, setPatternInfo] = useState(initialRatingCached?.patternInfo || null);
  const [ratingModeLabel, setRatingModeLabel] = useState(initialRatingCached?.ratingModeLabel || "Pattern Mode");
  const [masterDataReady, setMasterDataReady] = useState(Boolean(initialRatingCached?.masterDataReady));
  const [masterEntries, setMasterEntries] = useState(initialRatingCached?.masterEntries || 0);
  const [loadedReportSources, setLoadedReportSources] = useState(
    Array.isArray(initialRatingCached?.loadedReportSources) ? initialRatingCached.loadedReportSources : []
  );

  const inFlightPromiseRef = useRef(null);
  const queuedReloadRef = useRef(null);
  const slowRetryTimerRef = useRef(null);
  const slowRetryStepRef = useRef(0);
  const isUnmountedRef = useRef(false);

  const clearClientRatingCache = useCallback(() => {
    invalidateAllScreenCaches();
  }, []);

  // Fetch races from server with single-flight guard and backoff retry on slow timeouts
  const loadRaces = async (forceRefresh = false, { silent = false } = {}) => {
    if (isUnmountedRef.current) {
      return;
    }

    if (inFlightPromiseRef.current) {
      if (silent) {
        return inFlightPromiseRef.current;
      }
      if (slowRetryTimerRef.current) {
        clearTimeout(slowRetryTimerRef.current);
        slowRetryTimerRef.current = null;
      }
      slowRetryStepRef.current = 0;
      queuedReloadRef.current = { forceRefresh: Boolean(forceRefresh) };
      return inFlightPromiseRef.current;
    }

    if (slowRetryTimerRef.current) {
      clearTimeout(slowRetryTimerRef.current);
      slowRetryTimerRef.current = null;
    }

    const params = new URLSearchParams();
    if (venueFilter !== "ALL") params.set("venue", venueFilter);
    const selectedDates = Array.isArray(dateFilter) ? dateFilter.filter(Boolean) : [];
    if (selectedDates.length > 0) params.set("raceDate", selectedDates.join(","));
    if (raceTypeFilter !== "ALL") params.set("raceType", raceTypeFilter);
    if (raceNoFilter !== "ALL") params.set("raceNo", raceNoFilter);
    if (categoryFilter !== "ALL") params.set("category", categoryFilter);
    if (distanceFilter !== "ALL") params.set("distance", distanceFilter);

    const cacheKey = buildUserCacheKey(user, "rating", params.toString() || "default");
    if (!cacheKey) return;
    let hasCachedData = false;

    const applyPayload = (data) => {
      setFilterOptions(
        data.filters || {
          venues: [],
          dates: [],
          raceTypes: [],
          raceNos: [],
          categories: [],
          categoriesByType: { Handicap: [], Terms: [] },
          distances: [],
        }
      );
      setRaces(data.races || []);
      setHeldDates(Array.isArray(data.heldDates) ? data.heldDates : []);
      setReportCheckFailed(Boolean(data.reportCheckFailed));
      if (data.patternInfo) {
        setPatternInfo(data.patternInfo);
      }
      if (data.ratingModeLabel) {
        setRatingModeLabel(data.ratingModeLabel);
      }
      if (data.masterDataReady !== undefined) {
        setMasterDataReady(Boolean(data.masterDataReady));
      }
      if (data.masterEntries !== undefined) {
        setMasterEntries(data.masterEntries);
      }
      setLoadedReportSources(
        Array.isArray(data.loadedReportSources)
          ? data.loadedReportSources
          : data.patternInfo?.loadedReportSources || []
      );

      // Initialize selected race: default to ALL when viewing all races
      if (data.races && data.races.length > 0) {
        if (selectedRaceId && (selectedRaceId === "ALL" || data.races.some((r) => r.id === selectedRaceId))) {
          // Keep current
        } else if (raceNoFilter === "ALL") {
          setSelectedRaceId("ALL");
        } else {
          setSelectedRaceId(data.races[0].id);
        }
      } else {
        setSelectedRaceId(null);
      }
    };

    if (!forceRefresh && !silent) {
      const cached = getCachedEntry(cacheKey);
      if (cached && cached.data && Array.isArray(cached.data.races) && cached.data.races.length > 0) {
        hasCachedData = true;
        applyPayload(cached.data);
        setLastUpdatedAt(cached.updatedAt);
        setLoading(false);
        setRefreshing(true);
      }
    }

    const requestPromise = (async () => {
      let slowRetryScheduled = false;
      let queuedReloadTriggered = false;
      if (forceRefresh && !silent && races.length > 0) {
        setRefreshing(true);
      }
      try {
        // Keep loading indicator visible until storage check & processing complete whenever no active races are cached
        if (!silent && !hasCachedData && (forceRefresh ? races.length === 0 : true)) {
          setLoading(true);
        }
        if (!silent) {
          setError(null);
        }

        const res = await fetch(`/api/rating-engine/races?${params.toString()}`, {
          cache: "no-store",
        });
        if (isUnmountedRef.current) {
          return;
        }
        if (!res.ok) {
          if ((res.status === 408 || res.status === 504) && !silent) {
            const RETRY_DELAYS_MS = [5000, 10000, 15000];
            const stepIdx = Math.min(slowRetryStepRef.current, RETRY_DELAYS_MS.length - 1);
            const delayMs = RETRY_DELAYS_MS[stepIdx];
            slowRetryStepRef.current = Math.min(stepIdx + 1, RETRY_DELAYS_MS.length - 1);
            slowRetryScheduled = true;
            slowRetryTimerRef.current = setTimeout(() => {
              slowRetryTimerRef.current = null;
              if (!isUnmountedRef.current) {
                loadRacesRef.current(true);
              }
            }, delayMs);
            return;
          }
          slowRetryStepRef.current = 0;
          throw new Error("Failed to load race data from server");
        }

        const data = await res.json();
        if (isUnmountedRef.current) {
          return;
        }
        slowRetryStepRef.current = 0;
        const nextHeld = Array.isArray(data.heldDates) ? data.heldDates : [];
        const nextCheckFailed = Boolean(data.reportCheckFailed);
        if (Array.isArray(data.races) && data.races.length > 0 && nextHeld.length === 0 && !nextCheckFailed) {
          const ts = setCachedEntry(cacheKey, data);
          setLastUpdatedAt(ts);
        } else {
          clearClientRatingCache();
        }
        const hasHoldUpdate =
          nextHeld.length > 0 ||
          nextCheckFailed ||
          heldDates.length > 0 ||
          reportCheckFailed;
        if (!silent || (Array.isArray(data.races) && data.races.length > 0) || hasHoldUpdate) {
          applyPayload(data);
        }
      } catch (err) {
        if (isUnmountedRef.current) {
          return;
        }
        slowRetryStepRef.current = 0;
        if (silent) {
          console.warn("Silent race auto-check skipped:", err?.message || err);
        } else {
          console.error("Error loading races:", err);
          if (!hasCachedData) {
            setError(err.message || "Failed to load races");
          }
        }
      } finally {
        if (inFlightPromiseRef.current === requestPromise) {
          inFlightPromiseRef.current = null;
        }
        if (isUnmountedRef.current) {
          queuedReloadRef.current = null;
          if (slowRetryTimerRef.current) {
            clearTimeout(slowRetryTimerRef.current);
            slowRetryTimerRef.current = null;
          }
        } else if (queuedReloadRef.current) {
          const next = queuedReloadRef.current;
          queuedReloadRef.current = null;
          queuedReloadTriggered = true;
          loadRacesRef.current(next.forceRefresh);
        } else if (!silent && !slowRetryScheduled && !queuedReloadTriggered) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    })();

    inFlightPromiseRef.current = requestPromise;
    return requestPromise;
  };

  const loadRacesRef = useRef(loadRaces);
  loadRacesRef.current = loadRaces;

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      queuedReloadRef.current = null;
      if (slowRetryTimerRef.current) {
        clearTimeout(slowRetryTimerRef.current);
        slowRetryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    loadRaces();
  }, [venueFilter, dateFilter, raceTypeFilter, raceNoFilter, categoryFilter, distanceFilter]);

  // Silent background check while no ready races are shown OR held dates / failed check need 15s polling
  useEffect(() => {
    if (error || (races.length > 0 && heldDates.length === 0 && !reportCheckFailed)) return;

    const POLL_INTERVAL_MS = 15000;
    const runSilentCheck = () => {
      if (isUnmountedRef.current) {
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      if (inFlightPromiseRef.current || slowRetryTimerRef.current) {
        return;
      }
      loadRacesRef.current(true, { silent: true });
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
  }, [error, races.length, heldDates.length, reportCheckFailed]);

  // Selected race object
  const currentRace = useMemo(() => {
    if (selectedRaceId && selectedRaceId !== "ALL") {
      return races.find((r) => r.id === selectedRaceId) || races[0] || null;
    }
    return races[0] || null;
  }, [races, selectedRaceId]);

  const isAllRacesView = raceNoFilter === "ALL" && selectedRaceId === "ALL";

  // Entries for displayed race(s) with working overrides merged
  const currentHorses = useMemo(() => {
    const rawEntries = (selectedRaceId === "ALL" || raceNoFilter === "ALL")
      ? races.flatMap((r) => r.entries || [])
      : currentRace?.entries || [];

    return rawEntries.map((entry) => {
      const working = workingDecisions[entry.id];
      const overridden = working ? working.overridden : entry.overridden;
      const finalChange = working ? working.finalChange : entry.finalChange;
      const finalRating = working ? working.finalRating : entry.finalRating;
      const overrideReason = working ? working.overrideReason : entry.overrideReason;

      return {
        ...entry,
        overridden,
        finalChange,
        finalRating,
        overrideReason,
      };
    });
  }, [selectedRaceId, raceNoFilter, races, currentRace, workingDecisions]);

  // Real count of horses, races, dates on screen
  const totalMatchingHorses = currentHorses.length;

  // Client-side pagination for Rating Engine table
  const [currentPage, setCurrentPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(25);

  const totalPages = Math.max(1, Math.ceil(totalMatchingHorses / rowsPerPage));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const startIndex = (safeCurrentPage - 1) * rowsPerPage;
  const paginatedHorses = useMemo(
    () => currentHorses.slice(startIndex, startIndex + rowsPerPage),
    [currentHorses, startIndex, rowsPerPage]
  );

  useEffect(() => {
    setCurrentPage(1);
  }, [venueFilter, dateFilter, raceTypeFilter, raceNoFilter, categoryFilter, distanceFilter, selectedRaceId]);
  const totalMatchingRaces = useMemo(() => {
    return new Set(currentHorses.map((h) => `${h.raceDate}_${h.raceNo}`)).size;
  }, [currentHorses]);
  const totalMatchingDates = useMemo(() => {
    return new Set(currentHorses.map((h) => h.raceDate)).size;
  }, [currentHorses]);

  // Dynamic export URL matching exact active filters and displayed races
  const exportHref = useMemo(() => {
    const params = new URLSearchParams();
    if (selectedRaceId && selectedRaceId !== "ALL") {
      params.set("raceId", String(selectedRaceId));
    } else {
      params.set("raceId", "ALL");
      if (races && races.length > 0) {
        params.set("raceIds", races.map((r) => r.id).join(","));
      }
    }
    if (venueFilter && venueFilter !== "ALL") params.set("venue", venueFilter);
    const selectedDates = Array.isArray(dateFilter) ? dateFilter.filter(Boolean) : [];
    if (selectedDates.length > 0) params.set("raceDate", selectedDates.join(","));
    if (raceTypeFilter && raceTypeFilter !== "ALL") params.set("raceType", raceTypeFilter);
    if (raceNoFilter && raceNoFilter !== "ALL") params.set("raceNo", raceNoFilter);
    if (categoryFilter && categoryFilter !== "ALL") params.set("category", categoryFilter);
    if (distanceFilter && distanceFilter !== "ALL") params.set("distance", distanceFilter);

    return `/api/rating-engine/export?${params.toString()}`;
  }, [selectedRaceId, races, venueFilter, dateFilter, raceTypeFilter, raceNoFilter, categoryFilter, distanceFilter]);

  const handleDownloadExcel = async () => {
    if (downloadingExcel || currentHorses.length === 0) return;
    try {
      setDownloadingExcel(true);
      const response = await fetch(exportHref);
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || "Failed to download Excel report");
      }
      const disposition = response.headers.get("Content-Disposition") || "";
      const match = disposition.match(/filename="?([^"]+)"?/i);
      const filename =
        match?.[1] ||
        `BTC_Current_Race_Ratings_${new Date().toISOString().slice(0, 10)}.xlsx`;
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error("Download Excel error:", err);
      alert(err.message || "Failed to download Excel report. Please try again.");
    } finally {
      setDownloadingExcel(false);
    }
  };

  // Target race to confirm for sticky bottom bar
  const [targetConfirmRaceId, setTargetConfirmRaceId] = useState(null);

  const openConfirmRaces = useMemo(() => {
    return races.filter((r) => r.status !== "REVIEWED");
  }, [races]);

  const totalConfirmHorses = useMemo(() => {
    const source = openConfirmRaces.length > 0 ? openConfirmRaces : races;
    return source.reduce((sum, r) => sum + (r.runnersCount ?? r.entries?.length ?? 0), 0);
  }, [openConfirmRaces, races]);

  useEffect(() => {
    if (races.length > 0) {
      if (
        targetConfirmRaceId === "ALL" ||
        (targetConfirmRaceId && races.some((r) => r.id === targetConfirmRaceId))
      ) {
        // Keep current selection
      } else {
        setTargetConfirmRaceId(races[0].id);
      }
    } else {
      setTargetConfirmRaceId(null);
    }
  }, [races, targetConfirmRaceId]);

  const targetRaceToConfirm = useMemo(() => {
    if (targetConfirmRaceId === "ALL") return null;
    return races.find((r) => r.id === targetConfirmRaceId) || currentRace;
  }, [races, targetConfirmRaceId, currentRace]);

  const isTargetRaceReviewed =
    targetConfirmRaceId === "ALL"
      ? openConfirmRaces.length === 0
      : targetRaceToConfirm?.status === "REVIEWED";

  // Active selected horse for explanation card
  const activeHorse = useMemo(() => {
    if (selectedHorseId) {
      const found = currentHorses.find((h) => h.id === selectedHorseId);
      if (found) return found;
    }
    // Default to 4th place or first
    const fourth = currentHorses.find((h) => h.placing === 4);
    return fourth || currentHorses[0] || null;
  }, [currentHorses, selectedHorseId]);

  // Check if race has any unresolved NEEDS_HANDICAPPER
  const unresolvedNeedsHandicapper = useMemo(() => {
    return currentHorses.filter((h) => {
      if (h.ratingStatus !== "NEEDS_HANDICAPPER") return false;
      const working = workingDecisions[h.id];
      if (
        working &&
        Number.isFinite(working.finalChange) &&
        Number.isFinite(working.finalRating)
      ) {
        return false;
      }
      if (h.overridden && Number.isFinite(h.finalChange)) return false;
      return true;
    });
  }, [currentHorses, workingDecisions]);

  const isRaceReviewed = currentRace?.status === "REVIEWED";

  // Handle override save with immediate database persistence and audit logging
  const handleSaveOverride = async (overrideData) => {
    if (!overrideModalHorse || !canOverride) return;

    try {
      const res = await fetch("/api/rating-engine/override", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryId: overrideModalHorse.id,
          finalChange: overrideData.finalChange,
          reason: overrideData.reason,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to record override");
      }

      setWorkingDecisions((prev) => ({
        ...prev,
        [overrideModalHorse.id]: {
          entryId: overrideModalHorse.id,
          finalChange: overrideData.finalChange,
          finalRating: overrideData.finalRating,
          overridden: true,
          overrideReason: overrideData.reason,
        },
      }));

      setToastMessage(
        `Override recorded in Audit Trail for ${overrideModalHorse.horseName}: Change ${
          overrideData.finalChange > 0
            ? `+${overrideData.finalChange}`
            : overrideData.finalChange
        } (Rating: ${overrideData.finalRating})`
      );
      setTimeout(() => setToastMessage(""), 5000);
      setOverrideModalHorse(null);
      clearClientRatingCache();
      await loadRaces(true);
    } catch (err) {
      console.error("Save override error:", err);
      alert(err.message || "Failed to save override");
    }
  };

  // Submit race review to server (supports single race OR "ALL" open races)
  const handleSubmitRace = async (raceIdToSubmit) => {
    if (!canSubmit) return;
    const isAllMode = raceIdToSubmit === "ALL";
    const targetId = isAllMode
      ? "ALL"
      : raceIdToSubmit || (selectedRaceId !== "ALL" ? selectedRaceId : targetConfirmRaceId || currentRace?.id);

    const racesToSubmit =
      targetId === "ALL"
        ? races
            .filter((r) => r.status !== "REVIEWED")
            .sort((a, b) => String(a.raceDate).localeCompare(String(b.raceDate)) || a.raceNo - b.raceNo)
        : [races.find((r) => r.id === targetId)].filter((r) => r && r.status !== "REVIEWED");

    if (racesToSubmit.length === 0) return;

    const getHorsesForRace = (raceObj) => {
      const fromDisplayed = currentHorses.filter(
        (h) => h.raceNo === raceObj.raceNo && h.raceDate === raceObj.raceDate
      );
      return fromDisplayed.length > 0 ? fromDisplayed : raceObj.entries || [];
    };

    // Pre-validate every selected race before submitting any
    for (const raceObj of racesToSubmit) {
      const horsesForThisRace = getHorsesForRace(raceObj);
      const raceUnresolved = horsesForThisRace.filter((h) => {
        if (h.ratingStatus !== "NEEDS_HANDICAPPER") return false;
        const working = workingDecisions[h.id];
        if (working && Number.isFinite(working.finalChange) && Number.isFinite(working.finalRating)) return false;
        if (h.overridden && Number.isFinite(h.finalChange)) return false;
        return true;
      });
      if (raceUnresolved.length > 0) {
        alert(
          `Cannot submit Race ${raceObj.raceNo}: ${raceUnresolved.length} horse(s) with NEEDS_HANDICAPPER status must be decided by the Handicapper first.`
        );
        return;
      }
    }

    try {
      setSubmitting(true);
      let confirmedRacesCount = 0;
      let confirmedHorsesCount = 0;
      let anyDayFinalized = false;
      const allWarnings = [];

      for (const raceObj of racesToSubmit) {
        const horsesForThisRace = getHorsesForRace(raceObj);
        const decisionsPayload = horsesForThisRace.map((h) => {
          const working = workingDecisions[h.id];
          return {
            entryId: h.id,
            finalChange: working ? working.finalChange : h.finalChange,
            finalRating: working ? working.finalRating : h.finalRating,
            overridden: working ? working.overridden : h.overridden,
            overrideReason: working ? working.overrideReason : h.overrideReason,
          };
        });

        const res = await fetch("/api/rating-engine/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            raceId: raceObj.id,
            decisions: decisionsPayload,
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || `Failed to submit Race ${raceObj.raceNo}`);
        }
        confirmedRacesCount += 1;
        confirmedHorsesCount += decisionsPayload.length;
        if (data.dayReportsFinalized) anyDayFinalized = true;
        if (Array.isArray(data.reportAppendWarnings) && data.reportAppendWarnings.length > 0) {
          allWarnings.push(...data.reportAppendWarnings);
        }
      }

      const repWarnText = allWarnings.length > 0 ? ` Warning: ${allWarnings.join(" ")}` : "";
      if (targetId === "ALL") {
        setToastMessage(
          anyDayFinalized
            ? `Confirmed all ${confirmedRacesCount} race(s) (${confirmedHorsesCount} horses) & Master BSM/reports updated.${repWarnText}`
            : `Confirmed all ${confirmedRacesCount} race(s) (${confirmedHorsesCount} horses) & appended to Master BSM.`
        );
      } else {
        const singleRace = racesToSubmit[0];
        setToastMessage(
          anyDayFinalized
            ? `Race ${singleRace.raceNo} confirmed & all races of day completed — Master reports updated.${repWarnText}`
            : `Race ${singleRace.raceNo} confirmed & appended to Master BSM.`
        );
      }
      if (allWarnings.length > 0) {
        setGenerateWarning(allWarnings.join(" · "));
      }
      setTimeout(() => setToastMessage(""), 6000);

      setWorkingDecisions({});
      clearClientRatingCache();
      await loadRaces(true);
    } catch (err) {
      console.error("Submit error:", err);
      alert(err.message || "An error occurred while submitting the race.");
      clearClientRatingCache();
      await loadRaces(true).catch(() => {});
    } finally {
      setSubmitting(false);
    }
  };

  // Why this rating explanation sentence
  const whySentence = useMemo(() => {
    if (!activeHorse || !currentRace) return "";
    const name = activeHorse.horseName || "Horse";
    const pl = activeHorse.placing;
    const runners = currentHorses.length || currentRace.entries?.length || 0;
    const rType = currentRace.raceType || "Handicap";
    const cat = currentRace.category ? `Category ${currentRace.category}` : "";
    const dist = currentRace.distance ? `${currentRace.distance}m` : "";
    const details = [cat, dist].filter(Boolean).join(", ");
    const raceContext = details ? ` (${details})` : "";
    const curr = activeHorse.currentRating;
    const recRating = activeHorse.recommendedRating;
    const recChange = activeHorse.recommendedChange;
    const finalRating = activeHorse.finalRating;
    const finalChange = activeHorse.finalChange;
    const reasons = Array.isArray(activeHorse.reasons) ? activeHorse.reasons : [];

    const findReason = (prefix) =>
      reasons.find((r) => typeof r === "string" && r.toLowerCase().startsWith(prefix.toLowerCase()));

    if (activeHorse.overridden) {
      const plText = pl ? `finished ${pl}${getOrdinal(pl)}` : "ran";
      const reasonNote = activeHorse.overrideReason?.trim()
        ? `: "${activeHorse.overrideReason.trim()}"`
        : "";
      const recSign = recChange != null && recChange >= 0 ? "+" : "";
      const finalSign = finalChange != null && finalChange >= 0 ? "+" : "";
      return `${name} ${plText} in an ${runners}-runner ${rType} race${raceContext}. The automated recommendation of ${recRating ?? "—"} pts (${recSign}${recChange ?? 0}) was adjusted by handicapper discretion to ${finalRating ?? "—"} pts (${finalSign}${finalChange ?? 0})${reasonNote}.`;
    }

    if (!pl || pl < 1 || activeHorse.ratingStatus === "NOT_RATED") {
      return `${name} did not record an official finishing position in this ${rType} race${raceContext} and was not rated.`;
    }

    const plText = `${pl}${getOrdinal(pl)}`;

    if (
      activeHorse.ratingStatus === "NOT_ELIGIBLE" ||
      (activeHorse.previousRuns != null && activeHorse.previousRuns < 3 && pl !== 1)
    ) {
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}. The horse is not yet eligible for an official rating adjustment, having completed ${activeHorse.previousRuns ?? 0} previous run(s) against the required minimum of 3.`;
    }

    if (activeHorse.ratingStatus === "NEEDS_HANDICAPPER") {
      const stepMsg = reasons[reasons.length - 1] || "";
      const cleanMsg = typeof stepMsg === "string" ? stepMsg.replace(/^Step \d+:\s*/i, "").trim() : "";
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}. Automatic rating requires handicapper review${cleanMsg ? `: ${cleanMsg}` : "."}`;
    }

    const constantStep = findReason("Step 4:");
    if (activeHorse.ratingStatus === "UNCHANGED" || constantStep) {
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}. An official constant condition applies, maintaining the rating unchanged at ${curr ?? finalRating} pts.`;
    }

    // Reference position (benchmark) & step differences
    const step7 = findReason("Step 7:");
    let ref = runners >= 8 ? 4 : (runners >= 4 ? 3 : null);
    let rawChange = null;
    if (step7) {
      const refMatch = step7.match(/reference position (\d+)/i);
      if (refMatch) ref = parseInt(refMatch[1], 10);
      const stepMatch = step7.match(/(-?\d+)\s+step\(s\)\s*=\s*(-?\d+(?:\.\d+)?)/i);
      if (stepMatch) rawChange = parseFloat(stepMatch[2]);
    }
    if (ref == null && pl) {
      ref = runners >= 8 ? 4 : 3;
    }

    const step6 = findReason("Step 6:");
    let stepVal = null;
    if (step6) {
      const svMatch = step6.match(/step value\s+([\d.]+)/i);
      if (svMatch) stepVal = parseFloat(svMatch[1]);
    }

    const hasException = reasons.some(
      (r) => typeof r === "string" && (r.includes("exception found") || r.includes("exception from Step 5 applies"))
    );
    const isTermsNoDecrease = reasons.some(
      (r) => typeof r === "string" && r.includes("Terms race, not performed to potential, so no decrease")
    );
    const isCapApplied = reasons.some(
      (r) => typeof r === "string" && r.includes("decrease limited to")
    );

    if (ref != null && pl === ref) {
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}. As ${plText} is the designated benchmark reference position, no adjustment was applied, keeping the rating unchanged at ${curr ?? finalRating} pts.`;
    }

    if (pl === 1) {
      const beatHigher = reasons.some((r) => typeof r === "string" && r.includes("beat a higher-rated horse"));
      const weightAdj = findReason("Step 9:");
      let note = "";
      if (beatHigher) note += " after defeating higher-rated opposition";
      if (weightAdj && !weightAdj.includes("+0")) note += " with weight performance factored in";
      const chgSign = recChange != null && recChange >= 0 ? "+" : "";
      return `${name} won the race (1st place) in an ${runners}-runner ${rType} race${raceContext}${note}. Awarded a ${chgSign}${recChange ?? 0} pt adjustment, moving the rating from ${curr ?? "—"} to ${finalRating ?? recRating ?? "—"} pts.`;
    }

    // 8. Finished ahead of benchmark (e.g. 2nd or 3rd)
    if (ref != null && pl < ref) {
      const positionsAhead = ref - pl;
      const chgSign = recChange != null && recChange >= 0 ? "+" : "";
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}, placing ${positionsAhead} position${positionsAhead > 1 ? "s" : ""} ahead of the ${ref}${getOrdinal(ref)}-place benchmark. Awarded a ${chgSign}${recChange ?? 0} pt increase, adjusting the rating from ${curr ?? "—"} to ${finalRating ?? recRating ?? "—"} pts.`;
    }

    // 9. Finished behind benchmark (e.g. 8th in 11 runners)
    if (ref != null && pl > ref) {
      const positionsBehind = pl - ref;

      if (hasException) {
        return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}, ${positionsBehind} position${positionsBehind > 1 ? "s" : ""} behind the ${ref}${getOrdinal(ref)}-place benchmark. An official race exception was recorded, protecting the rating from downward revision at ${curr ?? finalRating} pts.`;
      }

      if (isTermsNoDecrease) {
        return `${name} finished ${plText} in an ${runners}-runner Terms race${raceContext}, ${positionsBehind} position${positionsBehind > 1 ? "s" : ""} behind the ${ref}${getOrdinal(ref)}-place benchmark. Under Terms race conditions, ratings are protected against downward revision, remaining at ${curr ?? finalRating} pts.`;
      }

      if (isCapApplied) {
        const rawPts = rawChange != null ? Math.round(rawChange) : (stepVal ? Math.round(-positionsBehind * stepVal) : null);
        const perPos = stepVal ? ` (-${stepVal} pts per position)` : "";
        const rawNote = rawPts != null ? ` (calculated at ${rawPts} pts${perPos})` : "";
        return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}, ${positionsBehind} position${positionsBehind > 1 ? "s" : ""} behind the ${ref}${getOrdinal(ref)}-place benchmark. The downward adjustment${rawNote} was capped at -4 pts under standard decrease limits, adjusting the rating from ${curr ?? "—"} to ${finalRating ?? recRating ?? "—"} pts.`;
      }

      const drop = Math.abs(recChange ?? 0);
      return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}, ${positionsBehind} position${positionsBehind > 1 ? "s" : ""} behind the ${ref}${getOrdinal(ref)}-place benchmark. With a -${drop} pt adjustment applied, the rating moves from ${curr ?? "—"} to ${finalRating ?? recRating ?? "—"} pts.`;
    }

    // 10. Fallback summary
    const chgStr = recChange != null ? `${recChange >= 0 ? "+" : ""}${recChange} pts` : "no change";
    return `${name} finished ${plText} in an ${runners}-runner ${rType} race${raceContext}. Rating evaluated relative to the benchmark placing with an adjustment of ${chgStr}, setting the rating to ${finalRating ?? recRating ?? "—"} pts.`;
  }, [activeHorse, currentRace, currentHorses]);

  const overriddenCount = currentHorses.filter((h) => h.overridden).length;
  const keptCount = currentHorses.length - overriddenCount;

  return (
    <div className="space-y-6 pb-40 sm:pb-32 xl:pb-24">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-20 right-4 sm:right-8 max-w-[calc(100vw-2rem)] z-50 bg-slate-900 text-white px-4 py-2.5 rounded-lg shadow-lg text-xs font-semibold flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          <span>{toastMessage}</span>
          <button
            onClick={() => setToastMessage("")}
            className="text-slate-400 hover:text-white ml-2 text-xs"
          >
            ✕
          </button>
        </div>
      )}

      {/* Page Title & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-[28px] font-semibold text-[#12306B] leading-tight">
              Rating Engine
            </h1>
            {currentRace && (
              <span
                className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold border ${
                  isRaceReviewed
                    ? "bg-slate-100 text-slate-700 border-slate-300"
                    : "bg-emerald-50 text-emerald-800 border-emerald-200"
                }`}
              >
                {isRaceReviewed ? (
                  <>
                    <Lock className="w-3.5 h-3.5 text-slate-500" />
                    <span>Reviewed (Locked)</span>
                  </>
                ) : (
                  <>
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                    <span>Awaiting Review</span>
                  </>
                )}
              </span>
            )}
          </div>
          <p className="text-sm text-slate-500 mt-1">
            Automated race calculations, handicapper reviews, and coefficient controls
          </p>
        </div>

        <div className="flex items-center gap-3">
          {isManager && (
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 text-slate-600 text-xs font-semibold border border-slate-200">
              <Lock className="w-3.5 h-3.5 text-slate-500" /> Read-Only Mode (Manager)
            </div>
          )}
        </div>
      </div>

      {generateWarning && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-3.5 flex items-center justify-between gap-4 shadow-xs">
          <div className="flex items-center gap-3 text-xs text-amber-900">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>Warning:</strong> {generateWarning}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setGenerateWarning(null)}
            className="text-xs font-semibold text-amber-800 hover:text-amber-950"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 2. Filters & Race Selection Card + Horses Table Card (sticky boundary stops when table exits) */}
      <div className="space-y-6">
      <div className="xl:sticky xl:-top-5 z-20 xl:before:content-[''] xl:before:absolute xl:before:-top-[13px] xl:before:-inset-x-[1px] xl:before:h-[13px] xl:before:bg-[#F8FAFC] xl:before:pointer-events-none bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:flex xl:items-center gap-2.5 xl:flex-nowrap xl:overflow-x-auto w-full">
            {/* Venue Dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">VENUE</label>
              <FilterSelect
                value={venueFilter}
                onChange={setVenueFilter}
                ariaLabel="VENUE"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={[
                  { value: "ALL", label: "All Venues" },
                  ...filterOptions.venues.map((v) => ({ value: v, label: v })),
                ]}
              />
            </div>

            {/* Date dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">RACE DATE</label>
              <FilterSelect
                multiple
                calendar
                value={dateFilter}
                onChange={(val) => {
                  setDateFilter(Array.isArray(val) ? val : []);
                  setRaceNoFilter("ALL");
                  setSelectedRaceId("ALL");
                  setSelectedHorseId(null);
                }}
                placeholder="All Dates"
                ariaLabel="RACE DATE"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={filterOptions.dates.map((d) => ({ value: d, label: formatDisplayDate(d) }))}
              />
            </div>

            {/* Race Type dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">RACE TYPE</label>
              <FilterSelect
                value={raceTypeFilter}
                onChange={handleRaceTypeChange}
                ariaLabel="RACE TYPE"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={[
                  { value: "ALL", label: "All Types" },
                  { value: "Handicap", label: "Handicap" },
                  { value: "Terms", label: "Terms" },
                ]}
              />
            </div>

            {/* Race No dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">RACE NO</label>
              <FilterSelect
                value={raceNoFilter}
                onChange={(val) => {
                  setRaceNoFilter(val);
                  if (val === "ALL") {
                    setSelectedRaceId("ALL");
                  } else {
                    const match = races.find((r) => String(r.raceNo) === String(val));
                    if (match) setSelectedRaceId(match.id);
                  }
                  setSelectedHorseId(null);
                }}
                ariaLabel="RACE NO"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={[
                  { value: "ALL", label: "All Races" },
                  ...(filterOptions.raceNos || []).map((no) => ({ value: String(no), label: `Race ${no}` })),
                ]}
              />
            </div>

            {/* Category dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">CATEGORY</label>
              <FilterSelect
                value={categoryFilter}
                onChange={setCategoryFilter}
                ariaLabel="CATEGORY"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={[
                  {
                    value: "ALL",
                    label:
                      raceTypeFilter === "Handicap"
                        ? "All Handicap Categories"
                        : raceTypeFilter === "Terms"
                        ? "All Terms Categories"
                        : "All Categories",
                  },
                  ...availableCategories.map((c) => ({ value: c, label: c })),
                ]}
              />
            </div>

            {/* Distance dropdown */}
            <div className="relative">
              <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">DISTANCE</label>
              <FilterSelect
                value={distanceFilter}
                onChange={setDistanceFilter}
                ariaLabel="DISTANCE"
                wrapperClassName="w-full xl:w-auto"
                buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3"
                options={[
                  { value: "ALL", label: "All Distances" },
                  ...filterOptions.distances.map((dist) => ({ value: String(dist), label: `${dist} m` })),
                ]}
              />
            </div>

            {/* Select Specific Race from filtered results */}
            {races.length > 0 && (
              <div className="relative sm:col-span-2 md:col-span-3">
                <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">SELECT RACE</label>
                <FilterSelect
                  value={selectedRaceId || "ALL"}
                  highlighted
                  onChange={(val) => {
                    if (val === "ALL") {
                      setSelectedRaceId("ALL");
                      setRaceNoFilter("ALL");
                    } else {
                      const parsed = parseInt(val, 10);
                      setSelectedRaceId(parsed);
                      const match = races.find((r) => r.id === parsed);
                      if (match) setRaceNoFilter(String(match.raceNo));
                    }
                    setSelectedHorseId(null);
                  }}
                  ariaLabel="SELECT RACE"
                  wrapperClassName="w-full xl:w-auto"
                  buttonClassName="w-full xl:w-auto h-11 xl:h-9 px-3 xl:max-w-[230px]"
                  menuMinWidth={340}
                  options={[
                    { value: "ALL", label: `All Races (${totalMatchingHorses} horses)` },
                    ...races.map((r) => ({
                      value: String(r.id),
                      label: `Race ${r.raceNo} (${r.venue} · ${r.raceDateFormatted || r.raceDate} · ${r.category} · ${r.distance}m · ${r.runnersCount} runners)`,
                    })),
                  ]}
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 3. Horses Table Card */}
      <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-semibold text-slate-900">
                {selectedRaceId === "ALL" || raceNoFilter === "ALL" ? "Horses · All Races" : `Horses · Race ${currentRace?.raceNo ?? 1}`}
              </h2>
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                {totalMatchingHorses} horses, {totalMatchingRaces} races, {totalMatchingDates} dates
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Recommendations are generated by the system. Click any horse to inspect its detailed assessment trace.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <TableUpdatedBadge refreshing={refreshing} updatedAt={lastUpdatedAt} />
            {currentHorses.length === 0 ? (
              <button
                type="button"
                disabled
                className="inline-flex items-center gap-1.5 min-h-[44px] xl:min-h-0 px-3 py-1.5 bg-slate-100 border border-[#E2E8F0] text-slate-400 text-xs font-semibold rounded-lg opacity-50 cursor-not-allowed select-none"
              >
                <Download className="w-3.5 h-3.5 text-slate-400" />
                <span>Download Excel</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleDownloadExcel}
                disabled={downloadingExcel}
                className="inline-flex items-center gap-1.5 min-h-[44px] xl:min-h-0 px-3 py-1.5 bg-white border border-[#CBD5E1] text-[#12306B] hover:bg-slate-50 text-xs font-semibold rounded-lg shadow-2xs transition cursor-pointer select-none disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {downloadingExcel ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#12306B]" />
                    <span>Downloading...</span>
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5 text-[#12306B]" />
                    <span>Download Excel</span>
                  </>
                )}
              </button>
            )}
            {currentHorses.length > 0 && (
              <span className="text-xs font-semibold text-slate-500">
                {currentHorses.length} runners
              </span>
            )}
          </div>
        </div>

        {!loading && !error && races.length > 0 && heldDates.length > 0 && (
          <div className="mx-4 sm:mx-6 mt-4 px-4 py-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-xs">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold">
                  Ratings are on hold. Upload the missing daily reports to start auto-rating:
                </p>
                <ul className="space-y-0.5 font-medium">
                  {heldDates.map((h) => (
                    <li key={h.raceDate}>
                      • {h.raceDateFormatted || formatDisplayDate(h.raceDate)}: {formatMissingReportsText(h.missingReports)}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        )}

        <div className="relative z-0">
          <TableProgressBar active={loading || refreshing} />
          <div
            className={`hra-table-scroll relative ${
              !loading && !error && paginatedHorses.length >= 5 ? "hra-table-scroll-5rows" : ""
            }`}
          >
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 z-20 bg-[#F1F5F9]">
                <tr className="bg-[#F1F5F9] border-b border-[#E2E8F0] h-[var(--hra-table-header-h)]">
                  <th className="sticky left-0 z-30 bg-[#F1F5F9] w-[88px] min-w-[88px] md:w-[96px] md:min-w-[96px] px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-center whitespace-nowrap shadow-[1px_0_0_#CBD5E1]">
                    RACE
                  </th>
                  <th className="md:sticky md:left-[96px] md:z-30 bg-[#F1F5F9] w-[64px] min-w-[64px] px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-center whitespace-nowrap md:shadow-[1px_0_0_#CBD5E1]">
                    PLACE
                  </th>
                  <th className="md:sticky md:left-[160px] md:z-30 bg-[#F1F5F9] min-w-[140px] md:min-w-[165px] px-4 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap md:shadow-[2px_0_4px_rgba(0,0,0,0.05)]">
                    HORSE
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    RACE TYPE
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    CATEGORY
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    DISTANCE
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    TIMING
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                    PREVIOUS RATING
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                    CHANGE
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                    SUGGESTED RATING
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                    FINAL RATING
                  </th>
                  <th className="px-4 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    JUSTIFICATION
                  </th>
                  <th className="px-3 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] whitespace-nowrap">
                    REPORT REMARKS
                  </th>
                  {canOverride && (
                    <th className="px-4 py-2 text-[12px] font-medium uppercase tracking-wider text-[#475569] text-right whitespace-nowrap">
                      ACTION
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEF2F6]">
                {loading ? (
                  <TableLoadingRows
                    colSpan={canOverride ? 14 : 13}
                    rows={3}
                  />
                ) : error ? (
                <tr>
                  <td colSpan={canOverride ? 14 : 13} className="px-5 py-12 text-center text-slate-500">
                    <p className="text-sm font-semibold text-red-600">{error}</p>
                    <button
                      type="button"
                      onClick={() => loadRaces()}
                      className="mt-3 px-3 py-1.5 bg-[#12306B] text-white text-xs font-semibold rounded-lg hover:bg-[#0E2452] transition cursor-pointer"
                    >
                      Retry
                    </button>
                  </td>
                </tr>
              ) : currentHorses.length === 0 ? (
                <tr>
                  <td colSpan={canOverride ? 14 : 13} className="px-5 py-12 text-center text-slate-500">
                    {races.length === 0 && reportCheckFailed ? (
                      <div className="inline-flex flex-col items-center gap-2 text-slate-700">
                        <Loader2 className="w-5 h-5 animate-spin text-[#2563EB]" />
                        <p className="text-sm font-semibold">
                          Checking storage and verifying daily reports...
                        </p>
                        <p className="text-xs text-slate-400">
                          Waiting for backend report verification. Updates automatically.
                        </p>
                      </div>
                    ) : races.length === 0 && heldDates.length > 0 ? (
                      <div className="inline-block max-w-2xl text-left px-4 py-3.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">
                        <div className="flex items-start gap-2.5">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <div className="space-y-1 text-xs">
                            <p className="text-sm font-semibold text-amber-950">
                              Ratings are on hold. Upload the missing daily reports to start auto-rating:
                            </p>
                            <ul className="space-y-0.5 font-medium">
                              {heldDates.map((h) => (
                                <li key={h.raceDate}>
                                  • {h.raceDateFormatted || formatDisplayDate(h.raceDate)}: {formatMissingReportsText(h.missingReports)}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="text-sm font-semibold text-slate-700">
                          {races.length === 0
                            ? "No current races available."
                            : "No horse data found for this race."}
                        </p>
                        <p className="text-xs text-slate-400 mt-1">
                          {races.length === 0
                            ? "Current race files are ingested automatically when available."
                            : "Please select another race from the filters above."}
                        </p>
                      </>
                    )}
                  </td>
                </tr>
              ) : (
                paginatedHorses.map((h) => {
                  const isSelected = activeHorse?.id === h.id;
                  const isOverridden = workingDecisions[h.id]?.overridden || h.overridden;
                  const effectiveChange = workingDecisions[h.id]?.finalChange ?? h.finalChange ?? 0;
                  const effectiveRating = workingDecisions[h.id]?.finalRating ?? h.finalRating ?? "—";
                  const changeNum = Number(effectiveChange);
                  const isPositive = changeNum > 0;
                  const isNegative = changeNum < 0;

                  return (
                    <tr
                      key={h.id}
                      onClick={() => setSelectedHorseId(h.id)}
                      className={`group h-[var(--hra-table-row-h)] cursor-pointer transition-colors ${
                        isSelected ? "bg-[#EFF6FF]" : "hover:bg-[#F8FAFC]"
                      }`}
                    >
                      <td className={`sticky left-0 z-10 w-[88px] min-w-[88px] md:w-[96px] md:min-w-[96px] px-3 py-1.5 text-xs font-bold text-[#12306B] text-center whitespace-nowrap leading-tight shadow-[1px_0_0_#CBD5E1] ${
                        isSelected ? "bg-[#EFF6FF]" : "bg-white group-hover:bg-[#F8FAFC]"
                      }`}>
                        Race {h.raceNo}
                        <span className="block text-[10px] text-slate-400 font-normal">
                          {h.raceDateFormatted || formatDisplayDate(h.raceDate)}
                        </span>
                      </td>
                      <td className={`md:sticky md:left-[96px] md:z-10 w-[64px] min-w-[64px] px-3 py-3 text-sm font-bold text-slate-700 text-center whitespace-nowrap tabular-nums md:shadow-[1px_0_0_#CBD5E1] ${
                        isSelected ? "bg-[#EFF6FF]" : "bg-white group-hover:bg-[#F8FAFC]"
                      }`}>
                        {h.placing ?? "—"}
                      </td>
                      <td className={`md:sticky md:left-[160px] md:z-10 min-w-[140px] md:min-w-[165px] px-4 py-3 text-sm font-semibold text-slate-900 whitespace-nowrap md:shadow-[2px_0_4px_rgba(0,0,0,0.05)] ${
                        isSelected ? "bg-[#EFF6FF]" : "bg-white group-hover:bg-[#F8FAFC]"
                      }`}>
                        <span className={isOverridden ? "text-[#B45309]" : isSelected ? "text-[#2563EB]" : ""}>
                          {h.horseName}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-xs font-medium text-slate-700 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${
                            (h.raceType || currentRace?.raceType) === "Terms"
                              ? "bg-purple-50 text-purple-700 border border-purple-200"
                              : "bg-blue-50 text-blue-700 border border-blue-200"
                          }`}
                        >
                          {h.raceType || currentRace?.raceType || "Handicap"}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-xs font-semibold text-slate-800 whitespace-nowrap">
                        {h.raceCategory || currentRace?.category || "—"}
                      </td>
                      <td className="px-3 py-3 text-xs text-slate-700 whitespace-nowrap tabular-nums">
                        {h.distance || currentRace?.distance
                          ? `${h.distance || currentRace.distance}m`
                          : "—"}
                      </td>
                      <td className="px-3 py-3 text-sm text-slate-700 whitespace-nowrap tabular-nums">
                        {h.timing || "—"}
                      </td>
                      {/* Previous Rating */}
                      <td className="px-3 py-3 text-sm font-semibold text-slate-700 text-right whitespace-nowrap tabular-nums">
                        {h.currentRating ?? "—"}
                      </td>
                      {/* Change */}
                      <td className="px-3 py-3 text-sm font-bold text-right whitespace-nowrap tabular-nums">
                        <span
                          className={
                            isPositive
                              ? "text-[#166534]"
                              : isNegative
                              ? "text-[#991B1B]"
                              : "text-[#64748B]"
                          }
                        >
                          {isPositive ? `+${changeNum}` : changeNum}
                        </span>
                      </td>
                      {/* Suggested Rating */}
                      <td className="px-3 py-3 text-sm font-semibold text-slate-700 text-right whitespace-nowrap tabular-nums">
                        {h.suggestedRating ?? (h.startRating != null && h.recommendedChange != null ? h.startRating + h.recommendedChange : h.recommendedRating) ?? "—"}
                      </td>
                      {/* Final Rating */}
                      <td className="px-3 py-3 text-sm font-bold text-slate-900 text-right whitespace-nowrap tabular-nums">
                        <div className="flex items-center justify-end gap-1.5">
                          <span className={isOverridden ? "text-[#B45309]" : ""}>{effectiveRating}</span>
                          {isOverridden && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#FEF3C7] text-[#92400E] border border-[#FDE68A]">
                              Overridden
                            </span>
                          )}
                        </div>
                      </td>
                      {/* Justification */}
                      <td className="px-4 py-3 text-xs text-slate-600 max-w-xs truncate" title={h.reasonsExplanation || "—"}>
                        {h.reasonsExplanation || "—"}
                      </td>
                      {/* Report Remarks */}
                      <td className="px-3 py-3 text-xs whitespace-nowrap">
                        {h.exception && h.exception !== "None" ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[11px] max-w-[180px] truncate" title={h.exception}>
                            {h.exception}
                          </span>
                        ) : (
                          <span className="text-slate-400">None</span>
                        )}
                      </td>
                      {/* Action (Override visible to HANDICAPPER only; completely hidden for ADMIN and MANAGER) */}
                      {canOverride && (
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {!isRaceReviewed ? (
                            <div className="flex items-center justify-end">
                              {isOverridden ? (
                                <span
                                  className="px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 cursor-default"
                                  title="Rating already overridden by Handicapper (No edit option)"
                                >
                                  Overridden
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOverrideModalHorse(h);
                                  }}
                                  className="min-h-[44px] xl:min-h-0 px-3 py-2 xl:px-2.5 xl:py-1 rounded-md text-xs font-semibold bg-blue-50 text-[#2563EB] hover:bg-blue-100 border border-blue-200 transition cursor-pointer"
                                >
                                  Override
                                </button>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400 italic">Locked</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {loading && <TableLoadingOverlay message="Checking storage & processing current race files..." />}
        </div>

        {/* Pagination Bar */}
        <TablePagination
          currentPage={safeCurrentPage}
          totalPages={totalPages}
          rowsPerPage={rowsPerPage}
          totalCount={totalMatchingHorses}
          visibleCount={paginatedHorses.length}
          loading={loading}
          onPageChange={setCurrentPage}
          onRowsPerPageChange={(nextRows) => {
            setRowsPerPage(nextRows);
            setCurrentPage(1);
          }}
        />
      </div>
      </div>

      {/* 4. "Why this rating" & System Recommendation Steps Card */}
      {activeHorse && (() => {
        const primaryReasonText =
          (Array.isArray(activeHorse.reasons) && activeHorse.reasons[0]) ||
          activeHorse.reasonsExplanation ||
          whySentence;
        const parsed = parseJustification(primaryReasonText);
        const activeHorseRace = races.find(
          (r) => String(r.raceNo) === String(activeHorse.raceNo) && r.raceDate === activeHorse.raceDate
        );
        const activeRaceRunnerCount =
          activeHorseRace?.runnersCount ??
          currentHorses.filter(
            (h) => String(h.raceNo) === String(activeHorse.raceNo) && h.raceDate === activeHorse.raceDate
          ).length;

        return (
          <div className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_2px_rgba(15,23,42,0.06)] p-4 sm:p-6 space-y-6">
            {/* Header & Rating Summary */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-[#EEF2F6]">
              <div>
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <h2 className="text-lg font-bold text-slate-900">
                    Why this rating · {activeHorse.horseName}
                  </h2>
                  <span className="px-2 py-0.5 rounded text-xs font-semibold bg-blue-50 text-[#12306B] border border-blue-200">
                    Race {activeHorse.raceNo ?? currentRace?.raceNo ?? 1} · {activeHorse.raceCategory || currentRace?.category || "—"}
                  </span>
                  {activeHorse.overridden && (
                    <span className="px-2 py-0.5 rounded text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                      Overridden by Handicapper
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-500">
                  {activeHorseRace?.venue || currentRace?.venue || "BNG"} · {activeHorse.raceDateFormatted || formatDisplayDate(activeHorse.raceDate)} · {activeHorse.distance || activeHorseRace?.distance || currentRace?.distance || 1200}m · {activeRaceRunnerCount} runners
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 xl:flex xl:items-center gap-3">
                <div className="px-3.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-right">
                  <span className="text-[10px] text-slate-500 block font-semibold uppercase tracking-wider">
                    Recommended Change
                  </span>
                  {(() => {
                    const recChg = Number(activeHorse.recommendedChange ?? 0);
                    const recColor =
                      recChg > 0
                        ? "text-[#166534]"
                        : recChg < 0
                        ? "text-[#991B1B]"
                        : "text-[#64748B]";
                    return (
                      <span className={`text-base font-bold tabular-nums ${recColor}`}>
                        {recChg > 0 ? `+${recChg}` : recChg} pts
                      </span>
                    );
                  })()}
                </div>
                <div className="px-3.5 py-1.5 rounded-lg bg-[#EFF6FF] border border-blue-200 text-right">
                  <span className="text-[10px] text-[#2563EB] block font-semibold uppercase tracking-wider">
                    Suggested Rating
                  </span>
                  <span className="text-base font-bold text-[#12306B]">
                    {activeHorse.recommendedRating ?? "—"} pts
                  </span>
                </div>
                <div className="px-3.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-right">
                  <span className="text-[10px] text-emerald-700 block font-semibold uppercase tracking-wider">
                    Final Approved Rating
                  </span>
                  <span className="text-base font-bold text-emerald-900">
                    {activeHorse.finalRating ?? activeHorse.recommendedRating ?? "—"} pts
                  </span>
                </div>
              </div>
            </div>

            {/* Python Model Natural-Language Justification Banner */}
            <div className="p-4 rounded-xl bg-gradient-to-r from-blue-50/80 via-slate-50 to-white border border-blue-200/80 shadow-xs">
              <div className="flex items-center gap-2 mb-2 text-xs font-bold text-[#12306B] uppercase tracking-wider">
                <Sparkles className="w-4 h-4 text-[#2563EB]" />
                <span>Rating Engine Justification</span>
              </div>
              <p className="text-sm font-medium text-slate-800 leading-relaxed">
                {primaryReasonText}
              </p>
              {((workingDecisions[activeHorse.id]?.overridden || activeHorse.overridden) &&
                (workingDecisions[activeHorse.id]?.overrideReason || activeHorse.overrideReason)) && (
                <div className="mt-3 pt-3 border-t border-blue-200/60 text-xs flex items-start gap-2">
                  <span className="font-bold text-amber-900 bg-amber-100 px-1.5 py-0.5 rounded shrink-0">
                    Handicapper Override Justification:
                  </span>
                  <span className="text-slate-700 font-medium italic">
                    &ldquo;{workingDecisions[activeHorse.id]?.overrideReason || activeHorse.overrideReason}&rdquo;
                  </span>
                </div>
              )}
            </div>

            {/* Structured System Recommendation Steps Grid */}
            <div>
              <div className="text-xs font-bold text-slate-800 mb-3 uppercase tracking-wider flex items-center justify-between">
                <span>System Recommendation Steps & Evaluated Features</span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 text-xs">
                {/* Tile 1: Race Classification */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white hover:border-blue-200 transition">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-200">
                    <span className="font-bold text-slate-900">1. Race Classification</span>
                    <span className="px-1.5 py-0.5 rounded bg-blue-100 text-[#12306B] font-mono text-[10px] font-bold">
                      Class
                    </span>
                  </div>
                  <div className="space-y-1.5 text-slate-700">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Category / Terms:</span>
                      <span className="font-semibold text-slate-900">{currentRace?.category || activeHorse.raceCategory || "—"} ({currentRace?.raceType || activeHorse.raceType || "Handicap"})</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Distance:</span>
                      <span className="font-semibold text-slate-900">{currentRace?.distance || activeHorse.distance || 1200} m</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Track & Railing:</span>
                      <span className="font-semibold text-slate-900">{activeHorse.penetrometer ? `${activeHorse.penetrometer} cm` : "Normal"}, {activeHorse.railing ? "Fixed" : "Original"}</span>
                    </div>
                  </div>
                </div>

                {/* Tile 2: Eligibility & Prior Form */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white hover:border-blue-200 transition">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-200">
                    <span className="font-bold text-slate-900">2. Eligibility & Form</span>
                    <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 font-mono text-[10px] font-bold">
                      Form
                    </span>
                  </div>
                  <div className="space-y-1.5 text-slate-700">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Career Runs:</span>
                      <span className="font-semibold text-slate-900">
                        {activeHorse.careerRuns != null
                          ? `${activeHorse.careerRuns} runs on record`
                          : `${activeHorse.previousRuns ?? 0} runs on record`}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Last Run Date:</span>
                      <span className="font-semibold text-slate-900">
                        {activeHorse.lastRunDate ? formatDisplayDate(activeHorse.lastRunDate) : "No prior run"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Layoff & Form Notes:</span>
                      <span className="font-semibold text-slate-900 max-w-[170px] truncate" title={`${activeHorse.layoffDays != null ? `${activeHorse.layoffDays} days · ` : ""}${parsed.numericalIndicators || "Standard schedule"}`}>
                        {activeHorse.layoffDays != null ? `${activeHorse.layoffDays}d · ` : ""}
                        {parsed.numericalIndicators || "Standard schedule"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Eligibility Status:</span>
                      <span className="font-semibold text-emerald-700">Met criteria ({activeHorse.ratingStatus})</span>
                    </div>
                  </div>
                </div>

                {/* Tile 3: Reference Position & Margin */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white hover:border-blue-200 transition">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-200">
                    <span className="font-bold text-slate-900">3. Finish & Margin</span>
                    <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-mono text-[10px] font-bold">
                      Margin
                    </span>
                  </div>
                  <div className="space-y-1.5 text-slate-700">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Placing in Field:</span>
                      <span className="font-semibold text-slate-900">
                        {activeHorse.placing ? `${activeHorse.placing}${getOrdinal(activeHorse.placing)} of ${activeRaceRunnerCount} runners` : "Unplaced"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Margin behind Winner:</span>
                      <span className="font-semibold text-slate-900 max-w-[170px] truncate" title={parsed.finishDetail || activeHorse.verdict || "—"}>
                        {activeHorse.verdict ? `${activeHorse.verdict} lengths` : (parsed.finishDetail || "—")}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Recorded Timing:</span>
                      <span className="font-semibold text-slate-900">{activeHorse.timing || "—"}</span>
                    </div>
                  </div>
                </div>

                {/* Tile 4: Weight Adjustment */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white hover:border-blue-200 transition">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-200">
                    <span className="font-bold text-slate-900">4. Weight Adjustment</span>
                    <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 font-mono text-[10px] font-bold">
                      Weight
                    </span>
                  </div>
                  <div className="space-y-1.5 text-slate-700">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Weight Carried:</span>
                      <span className="font-semibold text-slate-900">{activeHorse.weightCarried ? `${activeHorse.weightCarried} kg` : "—"}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Stall & Shoes:</span>
                      <span className="font-semibold text-slate-900">Gate {activeHorse.startGate ?? "—"} · {activeHorse.shoes || "A"}</span>
                    </div>
                    <div className="flex justify-between items-start gap-2">
                      <span className="text-slate-500 shrink-0">Jockey / Trainer:</span>
                      {(() => {
                        const jtText = `${activeHorse.jockey || "—"} / ${activeHorse.trainer || "—"}`;
                        const isLong = jtText.length > 22;
                        if (!isLong) {
                          return <span className="font-semibold text-slate-900 text-right">{jtText}</span>;
                        }
                        return (
                          <span className="font-semibold text-slate-900 text-right">
                            {expandedJockeyTrainer ? jtText : `${jtText.slice(0, 22).trimEnd()} `}
                            <button
                              type="button"
                              onClick={() => setExpandedJockeyTrainer((prev) => !prev)}
                              className="ml-1 text-[#2563EB] hover:underline font-semibold cursor-pointer inline"
                            >
                              {expandedJockeyTrainer ? "See less" : "See more"}
                            </button>
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                </div>

                {/* Tile 6: Reports & Keywords Evaluation */}
                <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white hover:border-blue-200 transition">
                  <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-200">
                    <span className="font-bold text-slate-900">6. Report Findings (12 Months)</span>
                    <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-mono text-[10px] font-bold">
                      Reports
                    </span>
                  </div>
                  <div className="space-y-1.5 text-slate-700">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Reports Checked:</span>
                      <span className="font-semibold text-slate-900">
                        {loadedReportSources.length > 0
                          ? loadedReportSources
                              .map((s) =>
                                s === "vet"
                                  ? "Vet"
                                  : s === "starter"
                                  ? "Starter"
                                  : s === "incident"
                                  ? "Incidence"
                                  : s === "stewards"
                                  ? "Stipe"
                                  : s
                              )
                              .join(", ")
                          : "None"}
                      </span>
                    </div>
                    {activeHorseRace?.reportAvailability && (
                      <div className="space-y-1 text-[11px] bg-white/80 rounded border border-slate-200/80 p-2">
                        {[
                          { key: "starter", label: "Starter" },
                          { key: "vet", label: "Veterinary" },
                          { key: "incident", label: "Incidence" },
                          { key: "stewards", label: "Stipe" },
                        ].map(({ key, label }) => {
                          const st = activeHorseRace.reportAvailability?.[key];
                          const isMissing = !st || st.source === "missing";
                          return (
                            <div key={key} className="flex justify-between gap-2">
                              <span className="text-slate-500">{label}:</span>
                              <span className={isMissing ? "text-amber-700 font-medium" : "text-emerald-700 font-semibold"}>
                                {st?.message || `No ${label.toLowerCase()} report available for this date`}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div>
                      <span className="text-slate-500 block mb-0.5">Observations / Keywords:</span>
                      <span className="font-semibold text-slate-800 block text-[11px] leading-tight" title={parsed.reportsSummary || activeHorse.exception || "No adverse remarks"}>
                        {parsed.reportsSummary || (activeHorse.exception && activeHorse.exception !== "None" ? activeHorse.exception : "No adverse remarks found")}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 5. Sticky Bottom Bar */}
      <div className="fixed bottom-0 left-0 xl:left-[240px] right-0 bg-white/95 backdrop-blur-sm border-t border-[#E2E8F0] px-4 sm:px-6 xl:px-8 py-3 xl:py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-4 xl:gap-0 z-30 shadow-md">
        <div className="flex items-center gap-4 text-xs font-semibold text-slate-700">
          <div>
            <span>{overriddenCount} horses overridden</span>
            <span className="mx-2 text-slate-300">·</span>
            <span>{keptCount} recommendations kept</span>
          </div>
        </div>

        {canSubmit && (
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 w-full sm:w-auto justify-between sm:justify-end xl:justify-start">
            {races.length > 0 && (
              <div className="flex items-center gap-2 text-xs min-w-0 flex-1 sm:flex-initial">
                <span className="text-slate-600 font-semibold shrink-0">Confirm Race:</span>
                <select
                  value={targetConfirmRaceId || (currentRace ? currentRace.id : "")}
                  onChange={(e) =>
                    setTargetConfirmRaceId(
                      e.target.value === "ALL" ? "ALL" : parseInt(e.target.value, 10)
                    )
                  }
                  className="h-11 xl:h-9 px-3 bg-white border border-[#CBD5E1] rounded-lg text-xs font-bold text-slate-800 cursor-pointer max-w-full min-w-0 flex-1 sm:flex-initial"
                >
                  <option value="ALL">
                    All Races ({totalConfirmHorses} horses)
                  </option>
                  {races.map((r) => (
                    <option key={r.id} value={r.id}>
                      Race {r.raceNo} ({r.runnersCount} horses)
                    </option>
                  ))}
                </select>
              </div>
            )}
            <button
              type="button"
              onClick={() => handleSubmitRace(targetConfirmRaceId || currentRace?.id)}
              disabled={isTargetRaceReviewed || submitting || races.length === 0}
              className={`h-11 xl:h-10 px-4 xl:px-5 w-full sm:w-auto justify-center text-xs font-semibold rounded-lg shadow-sm transition-colors flex items-center gap-2 ${
                isTargetRaceReviewed
                  ? "bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed"
                  : submitting
                  ? "bg-blue-400 text-white cursor-wait"
                  : "bg-[#2563EB] hover:bg-[#1D4ED8] text-white cursor-pointer"
              }`}
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4" />
              )}
              <span>
                {isTargetRaceReviewed
                  ? "Race Confirmed (Locked)"
                  : submitting
                  ? "Submitting..."
                  : targetConfirmRaceId === "ALL"
                  ? `Confirm All Races (${totalConfirmHorses} horses)`
                  : `Confirm Race ${races.find((r) => r.id === (targetConfirmRaceId || currentRace?.id))?.raceNo ?? ""}`}
              </span>
            </button>
          </div>
        )}
      </div>

      {/* Override Dialog Modal (HANDICAPPER only) */}
      {canOverride && overrideModalHorse && (
        <OverrideDialog
          isOpen={!!overrideModalHorse}
          onClose={() => setOverrideModalHorse(null)}
          horse={overrideModalHorse}
          race={currentRace}
          user={user}
          onSave={handleSaveOverride}
        />
      )}
    </div>
  );
}

export default function RatingEnginePage() {
  return (
    <ProtectedPage>
      <AppShell>
        <Suspense
          fallback={
            <div className="p-8 text-center text-slate-400 text-xs">
              Loading Rating Engine...
            </div>
          }
        >
          <RatingEngineContent />
        </Suspense>
      </AppShell>
    </ProtectedPage>
  );
}
