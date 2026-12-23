"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Check } from "lucide-react";

const ITEM_HEIGHT_PX = 32;
const MENU_PADDING_PX = 8;
const MAX_VISIBLE_ITEMS = 15;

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
}) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const listRef = useRef(null);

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
    const minW = Math.max(rect.width, menuMinWidth || 0);
    const viewportCap = Math.max(200, window.innerWidth - 24);
    const maxAllowedW = Math.max(minW, Math.min(360, viewportCap));
    const width = Math.min(Math.min(Math.max(rect.width, minW), maxAllowedW), viewportCap);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const top = Math.max(68, rect.bottom + 4);
    const availableHeight = Math.max(160, window.innerHeight - top - 16);
    const maxListHeight = MAX_VISIBLE_ITEMS * ITEM_HEIGHT_PX + MENU_PADDING_PX;
    const finalMaxHeight = Math.min(maxListHeight, availableHeight);

    setMenuStyle({
      position: "fixed",
      top: `${top}px`,
      left: `${left}px`,
      minWidth: `${Math.min(rect.width, viewportCap)}px`,
      width: `${width}px`,
      maxHeight: `${finalMaxHeight}px`,
    });
  }, [menuMinWidth]);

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
        onClick={() => setOpen((prev) => !prev)}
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
            className="z-40 bg-white rounded-xl border border-[#CBD5E1] shadow-lg overflow-hidden flex flex-col"
            data-testid="filter-select-menu"
          >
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
              className={`py-1 flex-1 min-h-0 ${
                needsScroll ? "overflow-y-auto hra-dropdown-scroll" : "overflow-y-auto"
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
