"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, Check } from "lucide-react";

const ITEM_HEIGHT_PX = 32;
const MENU_PADDING_PX = 8;
const MAX_VISIBLE_ITEMS = 15;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_LABELS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function parseIsoYearMonth(isoDate) {
  if (!ISO_DATE_RE.test(String(isoDate || ""))) return null;
  const [y, m] = String(isoDate).split("-").map(Number);
  return { year: y, month: m - 1 };
}

function buildCalendarMonthCells(year, month) {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells = [];
  for (let i = 0; i < firstDow; i += 1) {
    cells.push(null);
  }
  const yyyy = String(year).padStart(4, "0");
  const mm = String(month + 1).padStart(2, "0");
  for (let d = 1; d <= daysInMonth; d += 1) {
    const dd = String(d).padStart(2, "0");
    cells.push({ day: d, iso: `${yyyy}-${mm}-${dd}` });
  }
  return cells;
}

export default function FilterSelect({
  value,
  onChange,
  options = [],
  placeholder = "Select...",
  buttonClassName = "",
  wrapperClassName = "",
  menuMinWidth,
  ariaLabel,
  highlighted = false,
  multiple = false,
  calendar = false,
}) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const now = new Date();
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() };
  });
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const listRef = useRef(null);

  const availableDateSet = useMemo(() => {
    if (!calendar) return new Set();
    return new Set(
      options
        .map((o) => String(o.value))
        .filter((v) => ISO_DATE_RE.test(v))
    );
  }, [calendar, options]);

  const selectedValues = useMemo(() => {
    if (!multiple) return [];
    if (Array.isArray(value)) {
      return Array.from(new Set(value.map((v) => String(v)).filter((v) => v !== "" && v !== "ALL")));
    }
    if (value && value !== "ALL") {
      return [String(value)];
    }
    return [];
  }, [multiple, value]);

  const selectedOption = useMemo(() => {
    if (multiple) return null;
    const valStr = value === null || value === undefined ? "" : String(value);
    return options.find((opt) => String(opt.value) === valStr) || null;
  }, [multiple, options, value]);

  const displayLabel = useMemo(() => {
    if (!multiple) {
      return selectedOption ? selectedOption.label : placeholder;
    }
    if (selectedValues.length === 0) {
      return placeholder;
    }
    if (selectedValues.length === 1) {
      const match = options.find((opt) => String(opt.value) === selectedValues[0]);
      return match ? match.label : selectedValues[0];
    }
    return `${selectedValues.length} dates selected`;
  }, [multiple, selectedOption, selectedValues, options, placeholder]);

  const computePosition = useCallback(() => {
    if (!triggerRef.current || typeof window === "undefined") return;
    const rect = triggerRef.current.getBoundingClientRect();
    const minW = Math.max(rect.width, menuMinWidth || (calendar ? 276 : 0));
    const viewportCap = Math.max(200, window.innerWidth - 24);
    const maxAllowedW = Math.max(minW, Math.min(360, viewportCap));
    const width = Math.min(Math.min(Math.max(rect.width, minW), maxAllowedW), viewportCap);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const top = Math.max(68, rect.bottom + 4);
    const availableHeight = Math.max(160, window.innerHeight - top - 16);
    const maxListHeight = calendar ? 460 : MAX_VISIBLE_ITEMS * ITEM_HEIGHT_PX + MENU_PADDING_PX;
    const finalMaxHeight = Math.min(maxListHeight, availableHeight);

    setMenuStyle({
      position: "fixed",
      top: `${top}px`,
      left: `${left}px`,
      minWidth: `${Math.min(rect.width, viewportCap)}px`,
      width: `${width}px`,
      maxHeight: `${finalMaxHeight}px`,
    });
  }, [menuMinWidth, calendar]);

  useEffect(() => {
    if (!open) return;
    computePosition();

    // Scroll active item into view cleanly on open
    requestAnimationFrame(() => {
      if (!listRef.current) return;
      const activeEl = listRef.current.querySelector('[data-selected="true"]');
      if (activeEl) {
        activeEl.scrollIntoView({ block: "nearest" });
      }
    });

    const handlePointerDown = (e) => {
      if (
        triggerRef.current?.contains(e.target) ||
        menuRef.current?.contains(e.target)
      ) {
        return;
      }
      setOpen(false);
    };

    const handleKeyDown = (e) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handleScroll = (e) => {
      if (menuRef.current && (e.target === menuRef.current || menuRef.current.contains(e.target))) {
        return;
      }
      setOpen(false);
    };

    const handleResize = () => setOpen(false);

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);

    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [open, computePosition]);

  const handleSelect = (nextValue) => {
    const valStr = String(nextValue);
    if (multiple) {
      const exists = selectedValues.includes(valStr);
      const next = exists
        ? selectedValues.filter((v) => v !== valStr)
        : [...selectedValues, valStr];
      if (typeof onChange === "function") {
        onChange(next);
      }
      return;
    }
    setOpen(false);
    if (typeof onChange === "function") {
      onChange(valStr);
    }
  };

  const handleSelectAll = () => {
    if (typeof onChange !== "function") return;
    const allVals = options
      .map((o) => String(o.value))
      .filter((v) => v !== "" && v !== "ALL");
    onChange(allVals);
  };

  const handleClear = () => {
    if (typeof onChange !== "function") return;
    onChange([]);
  };

  const shiftViewMonth = (delta) => {
    setViewMonth((prev) => {
      const d = new Date(Date.UTC(prev.year, prev.month + delta, 1));
      return { year: d.getUTCFullYear(), month: d.getUTCMonth() };
    });
  };

  const calendarCells = useMemo(
    () => (calendar ? buildCalendarMonthCells(viewMonth.year, viewMonth.month) : []),
    [calendar, viewMonth]
  );

  const baseButtonClasses = highlighted
    ? "bg-[#EFF6FF] border border-blue-300 text-[#12306B] font-bold"
    : "bg-white border border-[#CBD5E1] text-slate-800 font-medium";

  const needsScroll = options.length > MAX_VISIBLE_ITEMS;

  return (
    <div className={`relative ${wrapperClassName}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev;
            if (next && calendar) {
              const sortedSelected = [...selectedValues].filter((v) => ISO_DATE_RE.test(v)).sort();
              const sortedAvailable = Array.from(availableDateSet).sort();
              const anchor =
                sortedSelected[sortedSelected.length - 1] ||
                sortedAvailable[sortedAvailable.length - 1];
              const parsed = parseIsoYearMonth(anchor);
              if (parsed) {
                setViewMonth(parsed);
              }
            }
            return next;
          });
        }}
        className={`flex items-center justify-between gap-2 text-left rounded-lg text-xs whitespace-nowrap focus:outline-none focus:ring-2 focus:ring-[#2563EB] cursor-pointer transition-colors ${baseButtonClasses} ${buttonClassName}`}
      >
        <span className="truncate flex-1">{displayLabel}</span>
        <ChevronDown
          className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
            highlighted ? "text-[#12306B]" : "text-slate-400"
          } ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open &&
        typeof document !== "undefined" &&
        menuStyle &&
        createPortal(
          <div
            ref={menuRef}
            style={menuStyle}
            className={`z-40 bg-white rounded-xl border border-[#CBD5E1] shadow-lg flex flex-col ${
              calendar ? "overflow-y-auto hra-dropdown-scroll" : "overflow-hidden"
            }`}
            data-testid="filter-select-menu"
          >
            {calendar && (
              <div className="p-2.5 border-b border-slate-100 bg-white shrink-0 select-none">
                <div className="flex items-center justify-between mb-2">
                  <button
                    type="button"
                    aria-label="Previous month"
                    onClick={() => shiftViewMonth(-1)}
                    className="p-1 rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  <span className="text-xs font-semibold text-slate-800">
                    {MONTH_NAMES[viewMonth.month]} {viewMonth.year}
                  </span>
                  <button
                    type="button"
                    aria-label="Next month"
                    onClick={() => shiftViewMonth(1)}
                    className="p-1 rounded-md text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
                <div className="grid grid-cols-7 gap-0.5 text-center mb-1">
                  {WEEKDAY_LABELS.map((wd) => (
                    <div key={wd} className="text-[10px] font-semibold text-slate-400 py-0.5">
                      {wd}
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-0.5">
                  {calendarCells.map((cell, idx) => {
                    if (!cell) {
                      return <div key={`empty-${idx}`} className="h-7" />;
                    }
                    const isAvailable = availableDateSet.has(cell.iso);
                    const isSelected = selectedValues.includes(cell.iso);
                    return (
                      <button
                        key={cell.iso}
                        type="button"
                        disabled={!isAvailable}
                        aria-label={cell.iso}
                        aria-pressed={isSelected}
                        onClick={() => isAvailable && handleSelect(cell.iso)}
                        className={`h-7 w-full rounded-md text-[11px] flex items-center justify-center transition-colors ${
                          !isAvailable
                            ? "text-slate-300 cursor-not-allowed"
                            : isSelected
                              ? "bg-[#2563EB] text-white font-semibold hover:bg-[#1D4ED8] cursor-pointer"
                              : "bg-[#EFF6FF] text-[#12306B] font-semibold hover:bg-[#DBEAFE] cursor-pointer"
                        }`}
                      >
                        {cell.day}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {multiple && (
              <div className="px-3 py-2 border-b border-slate-100 bg-slate-50/80 flex items-center justify-between gap-2 shrink-0 text-[11px]">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  className="font-semibold text-[#2563EB] hover:text-[#1D4ED8] hover:underline cursor-pointer"
                >
                  Select all
                </button>
                <span className="text-slate-400">
                  {selectedValues.length === 0 ? "All" : `${selectedValues.length}/${options.length}`}
                </span>
                <button
                  type="button"
                  onClick={handleClear}
                  className="font-semibold text-slate-600 hover:text-slate-900 hover:underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            )}
            <div
              ref={listRef}
              role="listbox"
              aria-multiselectable={multiple || undefined}
              aria-label={ariaLabel}
              className={`py-1 flex-1 ${calendar ? "min-h-[96px]" : "min-h-0"} ${
                needsScroll || calendar ? "overflow-y-auto hra-dropdown-scroll" : "overflow-y-auto"
              }`}
            >
              {options.map((opt) => {
                const isSelected = multiple
                  ? selectedValues.includes(String(opt.value))
                  : String(opt.value) === String(value ?? "");
                return (
                  <button
                    key={String(opt.value)}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-selected={isSelected ? "true" : "false"}
                    onClick={() => handleSelect(opt.value)}
                    className={`w-full min-h-[44px] xl:min-h-[32px] px-3 py-1.5 text-left text-xs flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                      isSelected
                        ? "bg-[#EFF6FF] text-[#12306B] font-semibold"
                        : "text-slate-700 hover:bg-slate-50 font-medium"
                    }`}
                  >
                    {multiple ? (
                      <span className="flex items-center gap-2 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          readOnly
                          tabIndex={-1}
                          checked={isSelected}
                          aria-hidden="true"
                          className="w-3.5 h-3.5 rounded border-slate-300 text-[#2563EB] accent-[#2563EB] pointer-events-none shrink-0"
                        />
                        <span className="truncate">{opt.label}</span>
                      </span>
                    ) : (
                      <>
                        <span className="truncate">{opt.label}</span>
                        {isSelected && <Check className="w-3.5 h-3.5 text-[#2563EB] shrink-0" />}
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
