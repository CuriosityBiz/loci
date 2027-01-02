// Calendar arithmetic uses the user's local civil date, never the extraction clock.
const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const weekday = "(" + days.join("|") + ")";
const move = new RegExp("^move next " + weekday + "['’]s ([\\w -]{0,60}meeting) to " + weekday + "[.!]?$", "i");
const weekly = new RegExp("^(?:the )?([\\w -]{0,60}weekly [\\w -]{0,60}meeting) is on " + weekday + "[.!]?$", "i");
const every = new RegExp("^(?:the )?([\\w -]{0,60}meeting) (?:is |occurs )?every " + weekday + "[.!]?$", "i");
const once = new RegExp("^(?:the )?([\\w -]{0,60}meeting) is (?:on )?next " + weekday + "[.!]?$", "i");

function localDay(timestamp: unknown, zone: string): string | undefined {
  // Pi messages use epoch milliseconds. Session entries use offset-bearing ISO strings.
  if (typeof timestamp !== "number" && !(typeof timestamp === "string" &&
      /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(timestamp))) return;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.valueOf())) return;
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
    }).format(date);
  } catch { return; }
}

function next(day: string, name: string): string {
  const date = new Date(day + "T00:00:00Z");
  const offset = (days.indexOf(name.toLowerCase()) - date.getUTCDay() + 7) % 7 || 7;
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

/** Only whole, unambiguous scheduling statements get an annotation. */
export function schedule(text: string, timestamp: unknown, zone: string): string | undefined {
  const recurring = weekly.exec(text) ?? every.exec(text);
  if (recurring) return "RRULE:FREQ=WEEKLY;BYDAY=" + recurring[2].slice(0, 2).toUpperCase();
  const change = move.exec(text);
  const single = once.exec(text);
  if ((!change && !single) || /\b(?:weekly|daily|monthly|every|recurring)\b/i.test(text)) return;
  const day = localDay(timestamp, zone);
  if (!day) return;
  const original = next(day, change ? change[1] : single![2]);
  if (!change) return "event_date=" + original + " tz=" + zone;
  // Do not guess a week when the target might precede the source.
  if (days.indexOf(change[3].toLowerCase()) <= days.indexOf(change[1].toLowerCase())) return;
  return "event_date=" + next(original, change[3]) + " previous_date=" + original + " tz=" + zone;
}
