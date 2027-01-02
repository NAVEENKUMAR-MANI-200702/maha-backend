import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSchedule, businessToday, datesForRule, isRealDate, istDayEndMs, monthEnd, nextDeliveryDate, slotCutoffMs } from "../src/utils/schedule";

// Expected results are the POC worked examples in
// reports/features/2026-12-17-milk-subscription-schedule/analysis.md section 6.
// Run also with TZ=UTC: the results must not change.
const TODAY = "2026-12-17";
const days = (month: string, list: number[]) =>
  list.map((d) => `${month}-${String(d).padStart(2, "0")}`);
const range = (month: string, from: number, to: number) =>
  days(month, Array.from({ length: to - from + 1 }, (_, i) => from + i));

type Case = {
  id: string;
  input: Parameters<typeof buildSchedule>[0];
  today?: string;
  dates?: string[];
  end?: string;
  periodDays?: number;
  error?: string;
  date?: string;
};

const cases: Case[] = [
  { id: "P1", input: { startDate: "2026-12-18", frequency: "daily" }, dates: range("2026-12", 18, 31), end: "2026-12-31", periodDays: 14 },
  { id: "P2", input: { startDate: "2027-01-01", frequency: "daily" }, dates: range("2027-01", 1, 31), periodDays: 31 },
  { id: "P3", input: { startDate: "2027-04-01", frequency: "daily" }, dates: range("2027-04", 1, 30), periodDays: 30 },
  { id: "P4", input: { startDate: "2027-02-15", frequency: "daily" }, today: "2027-02-01", dates: range("2027-02", 15, 28), periodDays: 14 },
  { id: "P5", input: { startDate: "2026-12-31", frequency: "daily" }, dates: ["2026-12-31"], periodDays: 1 },
  { id: "L1", input: { startDate: "2028-02-01", frequency: "daily" }, today: "2028-01-20", dates: range("2028-02", 1, 29), end: "2028-02-29", periodDays: 29 },
  { id: "L2", input: { startDate: "2028-02-02", frequency: "alternate" }, today: "2028-01-20", dates: days("2028-02", [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28]), periodDays: 28 },
  { id: "L3", input: { startDate: "2028-02-29", frequency: "daily" }, today: "2028-02-10", dates: ["2028-02-29"], periodDays: 1 },
  { id: "L4", input: { startDate: "2027-02-29", frequency: "daily" }, error: "INVALID_DATE" },
  { id: "A1", input: { startDate: "2026-12-18", frequency: "alternate" }, dates: days("2026-12", [18, 20, 22, 24, 26, 28, 30]), periodDays: 14 },
  { id: "A2", input: { startDate: "2026-12-19", frequency: "alternate" }, dates: days("2026-12", [19, 21, 23, 25, 27, 29, 31]), periodDays: 13 },
  { id: "A3", input: { startDate: "2027-01-01", frequency: "alternate" }, dates: days("2027-01", [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]) },
  { id: "A4", input: { startDate: "2027-04-01", frequency: "alternate" }, dates: days("2027-04", [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29]) },
  { id: "A5", input: { startDate: "2026-12-30", frequency: "alternate" }, dates: ["2026-12-30"], periodDays: 2 },
  { id: "W1", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [1, 3, 5] }, dates: days("2026-12", [18, 21, 23, 25, 28, 30]) },
  { id: "W2", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [2, 4, 6] }, dates: days("2026-12", [19, 22, 24, 26, 29, 31]) },
  { id: "W3", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] }, dates: days("2026-12", [18, 21, 22, 23, 24, 25, 28, 29, 30, 31]) },
  { id: "W4", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [0, 6] }, dates: days("2026-12", [19, 20, 26, 27]) },
  { id: "W5", input: { startDate: "2026-12-28", frequency: "weekdays", weekdays: [0] }, error: "EMPTY_SCHEDULE" },
  { id: "W6", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [] }, error: "NO_WEEKDAYS" },
  { id: "W7", input: { startDate: "2026-12-18", frequency: "weekdays", weekdays: [7] }, error: "INVALID_WEEKDAY" },
  { id: "C1", input: { startDate: "2026-12-18", frequency: "custom", dates: days("2026-12", [18, 19, 22, 25, 27, 30]) }, dates: days("2026-12", [18, 19, 22, 25, 27, 30]), periodDays: 14 },
  { id: "C2", input: { startDate: "2026-12-18", frequency: "custom", dates: ["2026-12-25", "2026-12-19", "2026-12-25"] }, dates: ["2026-12-19", "2026-12-25"] },
  { id: "C3", input: { startDate: "2026-12-18", frequency: "custom", dates: ["2026-12-20", "2027-01-02"] }, error: "DATE_OUTSIDE_PERIOD", date: "2027-01-02" },
  { id: "C4", input: { startDate: "2026-12-18", frequency: "custom", dates: ["2026-12-17"] }, error: "DATE_OUTSIDE_PERIOD", date: "2026-12-17" },
  { id: "E1", input: { startDate: "2026-12-18", frequency: "custom", dates: [] }, error: "EMPTY_SCHEDULE" },
  { id: "I1", input: { startDate: "2026-12-17", frequency: "daily" }, error: "START_NOT_IN_FUTURE" },
  { id: "I2", input: { startDate: "2026-12-01", frequency: "daily" }, error: "START_NOT_IN_FUTURE" },
  { id: "I3", input: { startDate: "2028-01-01", frequency: "daily" }, error: "START_TOO_FAR" },
  { id: "I4", input: { startDate: "2026-13-01", frequency: "daily" }, error: "INVALID_DATE" },
  { id: "U1", input: { startDate: "2026-12-18", frequency: "weekly" as never }, error: "UNKNOWN_FREQUENCY" },
];

describe("buildSchedule (IST business dates)", () => {
  it.each(cases)("$id", (c) => {
    const result = buildSchedule(c.input, c.today ?? TODAY);
    if (c.error) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBe(c.error);
        if (c.date) expect(result.date).toBe(c.date);
      }
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.dates).toEqual(c.dates);
      expect(result.startDate).toBe(c.input.startDate);
      if (c.end) expect(result.endDate).toBe(c.end);
      if (c.periodDays) expect(result.periodDays).toBe(c.periodDays);
    }
  });

  it("the example from the plan: alternate from 18 Dec", () => {
    const r = buildSchedule({ startDate: "2026-12-18", frequency: "alternate" }, TODAY);
    expect(r).toMatchObject({ ok: true, dates: ["2026-12-18", "2026-12-20", "2026-12-22", "2026-12-24", "2026-12-26", "2026-12-28", "2026-12-30"] });
  });
});

describe("businessToday / monthEnd", () => {
  it("uses the IST calendar date, not the process zone (T1)", () => {
    expect(businessToday(new Date("2026-12-17T20:00:00Z"))).toBe("2026-12-18");
    expect(businessToday(new Date("2026-12-17T18:29:00Z"))).toBe("2026-12-17");
  });

  it("monthEnd returns the last IST day of the month", () => {
    expect(monthEnd("2026-12-18")).toBe("2026-12-31");
    expect(monthEnd("2028-02-01")).toBe("2028-02-29");
    expect(monthEnd("2027-02-10")).toBe("2027-02-28");
  });
});

// India time must not depend on reading a date back from text: a JavaScript engine that
// cannot do that made dayjs().tz() fall back to UTC without an error (P4).
describe("India time when the engine's date text cannot be read back", () => {
  const unreadable = () => vi.spyOn(Date.prototype, "toLocaleString").mockReturnValue("unreadable");
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("19:00 UTC is already the next business day", () => {
    unreadable();
    expect(businessToday(new Date("2026-12-23T19:00:00Z"))).toBe("2026-12-24");
  });

  it("buildSchedule refuses a start date of today", () => {
    unreadable();
    expect(buildSchedule({ startDate: TODAY, frequency: "daily" }, TODAY)).toEqual({
      ok: false,
      error: "START_NOT_IN_FUTURE",
    });
  });

  it("the day ends at 23:59:59.999 India time", () => {
    unreadable();
    expect(istDayEndMs("2026-12-18")).toBe(Date.parse("2026-12-18T23:59:59.999+05:30"));
  });
});

describe("slotCutoffMs: morning 05:00 IST, evening 15:30 IST on the delivery day", () => {
  it("returns the instant, independent of the process zone", () => {
    expect(slotCutoffMs("2026-12-18", "morning")).toBe(Date.parse("2026-12-18T05:00:00+05:30"));
    expect(slotCutoffMs("2026-12-18", "evening")).toBe(Date.parse("2026-12-18T15:30:00+05:30"));
    expect(slotCutoffMs("2026-12-18", "morning")).toBe(Date.parse("2026-12-17T23:30:00Z"));
    expect(slotCutoffMs("2026-12-18", "evening")).toBe(Date.parse("2026-12-18T10:00:00Z"));
  });

  it("is the same across a month and a year end", () => {
    expect(slotCutoffMs("2026-12-31", "evening")).toBe(Date.parse("2026-12-31T10:00:00Z"));
    expect(slotCutoffMs("2027-01-01", "morning")).toBe(Date.parse("2026-12-31T23:30:00Z"));
    expect(slotCutoffMs("2028-02-29", "morning")).toBe(Date.parse("2028-02-28T23:30:00Z"));
  });

  it("open means now < cut-off: the last second is open, the cut-off second is not", () => {
    const cutoff = slotCutoffMs("2026-12-18", "morning");
    expect(cutoff).toBe(Date.parse("2026-12-17T23:30:00Z"));
    // 05:00 IST on the 18th: the business day is the 18th just before and at the cut-off.
    expect(businessToday(new Date(cutoff - 1000))).toBe("2026-12-18");
    expect(businessToday(new Date(cutoff))).toBe("2026-12-18");
  });
});

describe("nextDeliveryDate: today until the cut-off, then tomorrow", () => {
  it.each([
    ["morning", "2026-12-18T00:00:00", "2026-12-18"],
    ["morning", "2026-12-18T04:59:59", "2026-12-18"],
    ["morning", "2026-12-18T05:00:00", "2026-12-19"],
    ["morning", "2026-12-18T23:59:59", "2026-12-19"],
    ["evening", "2026-12-18T15:29:59", "2026-12-18"],
    ["evening", "2026-12-18T15:30:00", "2026-12-19"],
    ["evening", "2026-12-31T20:00:00", "2027-01-01"],
    ["morning", "2028-02-28T05:00:00", "2028-02-29"],
  ] as const)("%s at %s IST: %s", (slot, now, day) => {
    expect(nextDeliveryDate(slot, new Date(`${now}+05:30`))).toBe(day);
  });
});

describe("isRealDate", () => {
  it("accepts real dates and refuses impossible ones", () => {
    expect(isRealDate("2026-12-31")).toBe(true);
    expect(isRealDate("2028-02-29")).toBe(true);
    expect(isRealDate("2027-02-29")).toBe(false);
    expect(isRealDate("2026-12-32")).toBe(false);
    expect(isRealDate("2026-1-5")).toBe(false);
    expect(isRealDate(20261231)).toBe(false);
  });
});

// datesForRule: the dates of a rule between two business dates. buildSchedule uses it for a
// new subscription, a plan change (S3) for the rest of the month.
describe("datesForRule", () => {
  it("daily gives every date from the first to the last, both included", () => {
    expect(datesForRule({ frequency: "daily" }, "2026-12-10", "2026-12-14")).toEqual({
      ok: true,
      dates: days("2026-12", [10, 11, 12, 13, 14]),
    });
  });

  it("alternate counts from the first date unless a pattern start is given", () => {
    expect(datesForRule({ frequency: "alternate" }, "2026-12-10", "2026-12-16")).toEqual({
      ok: true,
      dates: days("2026-12", [10, 12, 14, 16]),
    });
    // The rhythm of an order that started on the 1st: 1, 3, 5, ... so the 11th, 13th, ...
    expect(datesForRule({ frequency: "alternate" }, "2026-12-10", "2026-12-16", "2026-12-01")).toEqual({
      ok: true,
      dates: days("2026-12", [11, 13, 15]),
    });
    // A pattern start on the first date itself is the same as none.
    expect(datesForRule({ frequency: "alternate" }, "2026-12-10", "2026-12-16", "2026-12-10")).toEqual({
      ok: true,
      dates: days("2026-12", [10, 12, 14, 16]),
    });
  });

  it("weekdays keeps the chosen days (0 = Sunday), and refuses none or a bad one", () => {
    expect(datesForRule({ frequency: "weekdays", weekdays: [1, 3] }, "2026-12-14", "2026-12-20")).toEqual({
      ok: true,
      dates: ["2026-12-14", "2026-12-16"],
    });
    expect(datesForRule({ frequency: "weekdays", weekdays: [] }, "2026-12-14", "2026-12-20")).toEqual({ ok: false, error: "NO_WEEKDAYS" });
    expect(datesForRule({ frequency: "weekdays", weekdays: [9] }, "2026-12-14", "2026-12-20")).toEqual({ ok: false, error: "INVALID_WEEKDAY" });
  });

  it("custom keeps the given dates, sorted, once each, inside the period", () => {
    expect(datesForRule({ frequency: "custom", dates: ["2026-12-25", "2026-12-12", "2026-12-25"] }, "2026-12-10", "2026-12-31")).toEqual({
      ok: true,
      dates: ["2026-12-12", "2026-12-25"],
    });
    expect(datesForRule({ frequency: "custom", dates: ["2026-12-09"] }, "2026-12-10", "2026-12-31")).toEqual({
      ok: false,
      error: "DATE_OUTSIDE_PERIOD",
      date: "2026-12-09",
    });
    expect(datesForRule({ frequency: "custom", dates: ["2026-02-30"] }, "2026-12-10", "2026-12-31")).toEqual({
      ok: false,
      error: "INVALID_DATE",
      date: "2026-02-30",
    });
  });

  it("an empty result and an unknown frequency are refused", () => {
    expect(datesForRule({ frequency: "weekdays", weekdays: [0] }, "2026-12-14", "2026-12-18")).toEqual({ ok: false, error: "EMPTY_SCHEDULE" });
    expect(datesForRule({ frequency: "custom", dates: [] }, "2026-12-14", "2026-12-18")).toEqual({ ok: false, error: "EMPTY_SCHEDULE" });
    expect(datesForRule({ frequency: "monthly" as never }, "2026-12-14", "2026-12-18")).toEqual({ ok: false, error: "UNKNOWN_FREQUENCY" });
  });

  it("a month and a year end are handled in IST dates", () => {
    expect(datesForRule({ frequency: "daily" }, "2026-12-30", "2027-01-02")).toEqual({
      ok: true,
      dates: ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"],
    });
  });
});
