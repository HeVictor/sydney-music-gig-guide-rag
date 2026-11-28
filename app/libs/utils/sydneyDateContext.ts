// LLMs have no clock, so any prompt that mentions "now", "today" or "the
// current date" has to be given the actual value. This builds the pieces
// both search agents need, always in Sydney time (including whether
// daylight saving is in effect).

const SYDNEY_TIME_ZONE = "Australia/Sydney";

export type SydneyDateContext = {
  /** e.g. "2026-11-13" */
  dateIso: string;
  /** e.g. "Friday 13 November 2026" */
  dateLong: string;
  /** e.g. "3:42 pm" */
  time: string;
  /** e.g. "AEDT" */
  zoneAbbreviation: string;
  /** e.g. "UTC+11:00" */
  utcOffset: string;
  /** The same instant in UTC, e.g. "2026-11-13T04:42:00.000Z" */
  nowUtcIso: string;
};

export function getSydneyDateContext(
  now: Date = new Date(),
): SydneyDateContext {
  const format = (locale: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: SYDNEY_TIME_ZONE,
      ...options,
    }).format(now);

  const zonePart = (timeZoneName: "short" | "longOffset") =>
    new Intl.DateTimeFormat("en-AU", {
      timeZone: SYDNEY_TIME_ZONE,
      timeZoneName,
    })
      .formatToParts(now)
      .find((part) => part.type === "timeZoneName")?.value ?? "";

  return {
    // en-CA formats dates as YYYY-MM-DD.
    dateIso: format("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }),
    dateLong: format("en-AU", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }),
    time: format("en-AU", { hour: "numeric", minute: "2-digit", hour12: true }),
    zoneAbbreviation: zonePart("short"),
    utcOffset: zonePart("longOffset").replace("GMT", "UTC"),
    nowUtcIso: now.toISOString(),
  };
}
