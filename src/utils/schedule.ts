import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import type { DeliverySlot, ScheduleFrequency } from "../models/domain";

dayjs.extend(utc);

// Business dates are Asia/Kolkata calendar dates ("YYYY-MM-DD"), independent of
// the zone the server process runs in.
// India is always UTC+5:30. Do not use dayjs().tz(): on the phone it can silently fall back to UTC.
const IST_OFFSET_MINUTES = 330;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ScheduleInput {
  startDate: string;
  frequency: ScheduleFrequency;
  weekdays?: number[];
  dates?: string[];
}

export type ScheduleError =
  | "INVALID_DATE"
  | "START_NOT_IN_FUTURE"
  | "START_TOO_FAR"
  | "NO_WEEKDAYS"
  | "INVALID_WEEKDAY"
  | "DATE_OUTSIDE_PERIOD"
  | "EMPTY_SCHEDULE"
  | "UNKNOWN_FREQUENCY";

export type ScheduleResult =
  | {
      ok: true;
      startDate: string;
      endDate: string;
      periodDays: number;
      dates: string[];
    }
  | { ok: false; error: ScheduleError; date?: string };

const ist = (date: string) => dayjs.utc(date);
const fmt = (d: dayjs.Dayjs) => d.format("YYYY-MM-DD");
export const isRealDate = (date: unknown): date is string =>
  typeof date === "string" && DATE_RE.test(date) && fmt(ist(date)) === date;

/** An instant as India wall-clock time. Only for formatting. */
export const toIst = (at: Date | string) => dayjs.utc(at).add(IST_OFFSET_MINUTES, "minute");

/** The IST calendar date of an instant. */
export function businessToday(now: Date = new Date()): string {
  return toIst(now).format("YYYY-MM-DD");
}

/**
 * True when the business date ("YYYY-MM-DD") lies before the IST day on which the order
 * was activated. Both sides are IST dates, so the server's zone does not matter.
 */
export function isBeforeActivation(date: string, activationDate: number): boolean {
  return date < businessToday(new Date(activationDate));
}

/** The last IST calendar day of the month that contains `startDate`. */
export function monthEnd(startDate: string): string {
  return fmt(ist(startDate).endOf("month"));
}

export interface RuleInput {
  frequency: ScheduleFrequency;
  weekdays?: number[];
  dates?: string[];
}

export type RuleResult =
  | { ok: true; dates: string[] }
  | { ok: false; error: ScheduleError; date?: string };

/**
 * The dates of a rule from `from` to `to` (both IST dates, both included). Alternate days
 * count from `patternStart` (default: `from`), so an order that started on the 1st keeps
 * its rhythm when it is looked at from the 10th. Used for a new subscription and for a
 * plan change on a running one.
 */
export function datesForRule(
  rule: RuleInput,
  from: string,
  to: string,
  patternStart: string = from,
): RuleResult {
  const { frequency } = rule;
  const start = ist(from);
  const periodDays = ist(to).diff(start, "day") + 1;

  const period: dayjs.Dayjs[] = [];
  for (let i = 0; i < periodDays; i++) period.push(start.add(i, "day"));

  let dates: string[];
  if (frequency === "daily") {
    dates = period.map(fmt);
  } else if (frequency === "alternate") {
    const anchor = ist(patternStart);
    dates = period.filter((d) => Math.abs(d.diff(anchor, "day")) % 2 === 0).map(fmt);
  } else if (frequency === "weekdays") {
    const weekdays = new Set(rule.weekdays ?? []);
    if (weekdays.size === 0) return { ok: false, error: "NO_WEEKDAYS" };
    for (const w of weekdays) {
      if (!Number.isInteger(w) || w < 0 || w > 6) {
        return { ok: false, error: "INVALID_WEEKDAY" };
      }
    }
    dates = period.filter((d) => weekdays.has(d.day())).map(fmt);
  } else if (frequency === "custom") {
    const custom = rule.dates ?? [];
    for (const date of custom) {
      if (!isRealDate(date)) return { ok: false, error: "INVALID_DATE", date };
      if (date < from || date > to) {
        return { ok: false, error: "DATE_OUTSIDE_PERIOD", date };
      }
    }
    dates = [...new Set(custom)].sort();
  } else {
    return { ok: false, error: "UNKNOWN_FREQUENCY" };
  }

  if (dates.length === 0) return { ok: false, error: "EMPTY_SCHEDULE" };
  return { ok: true, dates };
}

export function buildSchedule(
  input: ScheduleInput,
  today: string,
): ScheduleResult {
  const { startDate } = input;
  if (!isRealDate(startDate)) return { ok: false, error: "INVALID_DATE" };

  const start = ist(startDate);
  if (start.isBefore(ist(today).add(1, "day"), "day")) {
    return { ok: false, error: "START_NOT_IN_FUTURE" };
  }
  if (start.isAfter(ist(today).add(1, "year").endOf("month"), "day")) {
    return { ok: false, error: "START_TOO_FAR" };
  }

  const endDate = monthEnd(startDate);
  const periodDays = ist(endDate).diff(start, "day") + 1;

  const rule = datesForRule(input, startDate, endDate);
  if (!rule.ok) return rule;
  return { ok: true, startDate, endDate, periodDays, dates: rule.dates };
}

/** Epoch ms of IST midnight at the start of a business date. */
export function istDayStartMs(date: string): number {
  return ist(date).valueOf() - IST_OFFSET_MS;
}

/** Epoch ms of the last millisecond of a business date in IST. */
export function istDayEndMs(date: string): number {
  return ist(date).endOf("day").valueOf() - IST_OFFSET_MS;
}

// Changes to a delivery close at a fixed time of the delivery day. The only place these
// times are written: minutes after IST midnight.
const CUTOFF_MINUTE_IST: Record<DeliverySlot, number> = { morning: 5 * 60, evening: 15 * 60 + 30 };
const MINUTE_MS = 60 * 1000;

/**
 * The instant at which a delivery slot can no longer be changed: 05:00 IST on the day for
 * the morning, 15:30 IST for the evening. A slot is open while `now < slotCutoffMs(...)`.
 * IST has no daylight saving, so adding minutes to IST midnight is exact.
 */
export function slotCutoffMs(date: string, slot: DeliverySlot): number {
  return istDayStartMs(date) + CUTOFF_MINUTE_IST[slot] * MINUTE_MS;
}

/** The next day on which something ordered now can still come: today until the cut-off, then tomorrow. */
export function nextDeliveryDate(slot: DeliverySlot, now: Date = new Date()): string {
  const today = businessToday(now);
  return now.getTime() < slotCutoffMs(today, slot) ? today : ist(today).add(1, "day").format("YYYY-MM-DD");
}
