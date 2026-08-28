"use client";

import { useEffect, useMemo, useRef, useState } from "react";

/**
 * A calendar the dashboard actually controls.
 *
 * <input type="date"> hands the popup to the browser, which renders it outside
 * the page: it cannot be themed, ignores dark mode, and looks nothing like the
 * rest of the UI. Only the small trigger icon is styleable.
 *
 * Dates are yyyy-mm-dd strings throughout, and all arithmetic is UTC, so a
 * calendar cell never shifts under BST the way local-time date maths does.
 */

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const pad = (value: number) => String(value).padStart(2, "0");
const toYmd = (year: number, month: number, day: number) => `${year}-${pad(month + 1)}-${pad(day)}`;

function parseYmd(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) };
}

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
/** Weekday of the 1st, Monday-first as the UK reads a calendar. */
const firstWeekday = (year: number, month: number) => (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7;

function prettyDate(value: string) {
  const parts = parseYmd(value);
  if (!parts) return "";
  return new Date(Date.UTC(parts.year, parts.month, parts.day)).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

export default function DateField({
  label,
  value,
  min,
  max,
  today,
  onChange,
}: {
  label: string;
  value: string;
  min?: string;
  max?: string;
  /** yyyy-mm-dd from the caller's hydration-safe clock. Empty before hydration. */
  today?: string;
  onChange: (next: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Empty until first opened: resolving "this month" during render would need
  // the clock, and that has to stay out of the render path.
  const [cursor, setCursor] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  const view = useMemo(() => parseYmd(cursor) || parseYmd(value) || parseYmd(today || "") || { year: 2026, month: 0, day: 1 }, [cursor, value, today]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onClick = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  function shiftMonth(delta: number) {
    const next = new Date(Date.UTC(view.year, view.month + delta, 1));
    setCursor(toYmd(next.getUTCFullYear(), next.getUTCMonth(), 1));
  }

  function choose(day: number) {
    onChange(toYmd(view.year, view.month, day));
    setOpen(false);
  }

  const total = daysInMonth(view.year, view.month);
  const lead = firstWeekday(view.year, view.month);
  const cells: Array<number | null> = [...Array(lead).fill(null), ...Array.from({ length: total }, (_, index) => index + 1)];

  const outOfRange = (day: number) => {
    const iso = toYmd(view.year, view.month, day);
    return (min && iso < min) || (max && iso > max);
  };

  return (
    <div className="date-field" ref={rootRef}>
      <span className="date-field-label">{label}</span>
      <button
        type="button"
        className={`date-trigger${open ? " open" : ""}`}
        onClick={() => {
          if (!open && !cursor) setCursor(value || today || "");
          setOpen(!open);
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <span>{value ? prettyDate(value) : "Any date"}</span>
        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="1.5" y="3" width="13" height="11.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M1.5 6.5h13M5 1.5v3M11 1.5v3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </button>

      {open && (
        <div className="calendar" role="dialog" aria-label={`Choose ${label.toLowerCase()} date`}>
          <div className="calendar-head">
            <button type="button" onClick={() => shiftMonth(-1)} aria-label="Previous month">‹</button>
            <b>{MONTHS[view.month]} {view.year}</b>
            <button type="button" onClick={() => shiftMonth(1)} aria-label="Next month">›</button>
          </div>
          <div className="calendar-grid" role="grid">
            {WEEKDAYS.map((day) => <span key={day} className="calendar-weekday">{day}</span>)}
            {cells.map((day, index) => {
              if (day === null) return <span key={`pad-${index}`} />;
              const iso = toYmd(view.year, view.month, day);
              const disabled = Boolean(outOfRange(day));
              return (
                <button
                  type="button"
                  key={iso}
                  className={`calendar-day${iso === value ? " selected" : ""}${iso === today ? " today" : ""}`}
                  onClick={() => choose(day)}
                  disabled={disabled}
                  aria-current={iso === today ? "date" : undefined}
                  aria-pressed={iso === value}
                >
                  {day}
                </button>
              );
            })}
          </div>
          <div className="calendar-foot">
            <button type="button" onClick={() => { onChange(""); setOpen(false); }}>Clear</button>
            {today && <button type="button" onClick={() => { onChange(today); setOpen(false); }}>Today</button>}
          </div>
        </div>
      )}
    </div>
  );
}
