const formats = new Map<string, Intl.DateTimeFormat>(); // one formatter per zone: building one costs more than formatting a date with it

/** YYYY-MM-DD of `now` in an IANA time zone: the "today" of every date the engine writes (M6 §9.1); timestamps stay UTC. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  let f = formats.get(timeZone);
  if (!f) formats.set(timeZone, (f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(now);
}

const WEEKDAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" });

/** The English weekday of a YYYY-MM-DD date (M7 §6): a date's weekday is the same in every zone, so the date decides it, not the clock. */
export function weekdayOf(isoDate: string): string {
  return WEEKDAY.format(new Date(`${isoDate}T00:00:00Z`));
}

/** The chat-mode block's date header (M7 §6): today in the zone, its weekday, and the zone itself. A date, not a time: the block is stored once per turn. */
export function dateHeader(timeZone: string, now: Date = new Date()): { today: string; weekday: string; timezone: string } {
  const today = todayIn(timeZone, now);
  return { today, weekday: weekdayOf(today), timezone: timeZone };
}
