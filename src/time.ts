const formats = new Map<string, Intl.DateTimeFormat>(); // one formatter per zone: building one costs more than formatting a date with it

/** YYYY-MM-DD of `now` in an IANA time zone: the "today" of every date the engine writes (M6 §9.1); timestamps stay UTC. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  let f = formats.get(timeZone);
  if (!f) formats.set(timeZone, (f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(now);
}
