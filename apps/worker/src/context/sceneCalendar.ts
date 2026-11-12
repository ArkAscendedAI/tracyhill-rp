// The calendar of a canon writer's transcript window, from the scene headers inside it. A long user turn names
// weekdays only ("on Sunday night"), while each reply's scene header carries the full date ("Sunday, October 18,
// 40 ADP"), and the windows the writers read show no header dates. A writer that sees only the prose dates a weekday
// from some real year's calendar, which need not be the campaign's, and writes "Sunday 19 October" into entries
// whose window's headers put Sunday on 18 October.

/** A transcript row as the canon writers read it: its role and, on a reply, its scene header. */
export interface SceneHeaderRow { role: string; sceneData?: string | null }

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A weekday written out or abbreviated ("Thursday", "Thurs", "Thu"). */
const WEEKDAY = /\b(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?)\b/i;
const MONTH = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
/** "18 October", "18th of Oct." */
const DAY_MONTH = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH}`, "i");
/** "October 18", "Oct. 18th", "October the 18th" */
const MONTH_DAY = new RegExp(String.raw`\b${MONTH},?\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b`, "i");
/** The year after the date, with its era when it has one ("2008", "40 ADP", "1066 A.D."), never a clock time. */
const YEAR = /^[\s,]*(\d{1,4})(?![\d:])(?!\s*[AaPp]\.?[Mm]\b)(?:\s*([A-Z][A-Z.]*)(?![A-Za-z]))?/;

/** The name in `names` whose first three letters a written form starts with ("Thurs" is Thursday, "Sept" September). */
function fullName(names: readonly string[], written: string): number {
  const head = written.slice(0, 3).toLowerCase();
  return names.findIndex((name) => name.slice(0, 3).toLowerCase() === head);
}

/**
 * The weekday, day, month and year a scene header's date names, read from the label as written; null when it lacks a
 * weekday or a day and month. Nothing is computed from a real calendar, since a campaign's need not match it.
 * Exported for tests.
 */
export function parseSceneDay(label: string): { weekday: string; day: number; month: string; year: string | null } | null {
  const weekday = WEEKDAY.exec(label);
  if (!weekday) return null;
  for (const [pattern, dayGroup, monthGroup] of [[DAY_MONTH, 1, 2], [MONTH_DAY, 2, 1]] as const) {
    const date = pattern.exec(label);
    if (!date) continue;
    const day = Number(date[dayGroup]);
    const month = fullName(MONTHS, date[monthGroup]!);
    if (day < 1 || day > 31 || month < 0) continue;
    const year = YEAR.exec(label.slice(date.index + date[0].length));
    return {
      weekday: WEEKDAYS[fullName(WEEKDAYS, weekday[1]!)]!,
      day,
      month: MONTHS[month]!,
      year: year ? (year[2] ? `${year[1]} ${year[2]}` : year[1]!) : null,
    };
  }
  return null;
}

/**
 * One plain line with the calendar a transcript window's scene headers give: the weekday and date of each distinct day
 * its replies' headers name, in the order the window first names them, with the year after the last day of each run
 * of days in that year ("Calendar of this window from its scene headers: Tuesday 13 October, Wednesday 14 October,
 * Thursday 15 October 40 ADP"). A day whose headers give it different weekdays takes the one most of them give, the
 * first on a tie. A day whose headers give no year is in the year of the days around it, and in none when those
 * straddle a change of year. Null when no header in the window carries both a weekday and a date.
 */
export function sceneCalendarLine(rows: readonly SceneHeaderRow[]): string | null {
  const days = calendarDays(rows);
  return days ? `Calendar of this window from its scene headers: ${days}` : null;
}

/** The days of `sceneCalendarLine`, comma-separated; null when no header gives one. */
function calendarDays(rows: readonly SceneHeaderRow[]): string | null {
  const days: Array<{ date: string; year: string | null; weekdays: Map<string, number> }> = [];
  const byDate = new Map<string, (typeof days)[number]>();
  for (const row of rows) {
    if (row.role !== "assistant" || !row.sceneData) continue;
    let label: unknown;
    try { label = (JSON.parse(row.sceneData) as { date?: unknown } | null)?.date; } catch { continue; }
    const parsed = typeof label === "string" ? parseSceneDay(label) : null;
    if (!parsed) continue;
    const date = `${parsed.day} ${parsed.month}`;
    let day = byDate.get(date);
    if (!day) {
      day = { date, year: parsed.year, weekdays: new Map() };
      byDate.set(date, day);
      days.push(day);
    }
    day.year ??= parsed.year;
    day.weekdays.set(parsed.weekday, (day.weekdays.get(parsed.weekday) ?? 0) + 1);
  }
  if (days.length === 0) return null;
  const years = days.map((day, i) => {
    if (day.year) return day.year;
    const before = days.slice(0, i).reverse().find((d) => d.year)?.year ?? null;
    const after = days.slice(i + 1).find((d) => d.year)?.year ?? null;
    return before && after && before !== after ? null : before ?? after;
  });
  const named = days.map((day, i) => {
    const weekday = [...day.weekdays].reduce((best, next) => (next[1] > best[1] ? next : best))[0];
    const year = years[i] && years[i] !== years[i + 1] ? ` ${years[i]}` : "";
    return `${weekday} ${day.date}${year}`;
  });
  return named.join(", ");
}

/** A word or sign that marks the clock time after it as approximate ("about 11:40 AM", "just after 3 PM", "~6 PM"). */
const APPROXIMATELY = String.raw`(?:(?:around|about|approximately|approx\.?|circa|roughly|nearly|almost|just\s+(?:after|before|past)|shortly\s+(?:after|before)|a\s+little\s+(?:after|before)|sometime\s+(?:after|before|around))\s+|[~≈]\s*)`;
/** AM or PM in any written form ("AM", "pm", "a.m.", "P. M."). */
const MERIDIEM = String.raw`(?:[ap]\.\s?m\.?|[ap]m)`;
/** The clock time that ends a text: an hour, minutes when written, and AM or PM ("10:47 AM", "11 pm", "6:10 a.m.").
 *  Punctuation may follow it. */
const CLOCK_AT_END = new RegExp(String.raw`(?<![\d:.])((\d{1,2})(?::(\d{2}))?\s*${MERIDIEM})[\s.,;)]*$`, "i");
/** A number and the dash or "to" after it, at the end of a text: the first clock of a range ("10:47 AM – ",
 *  "1:03 PM to ", "5 – ") or a day or a year before the time ("October 18 – "). */
const RANGE_START_AT_END = new RegExp(String.raw`(?<![\d:.])(\d{1,2})(?::(\d{2}))?(?:\s*${MERIDIEM})?(?:\s*[-–—]\s*|\s+to\s+)$`, "i");
/** The approximation that ends a text, a whole word or a sign. */
const APPROXIMATION_AT_END = new RegExp(String.raw`(?<![a-z])${APPROXIMATELY}$`, "i");
/** What a clock with minutes stands after: a space, a comma, a semicolon or an opening parenthesis. */
const BEFORE_CLOCK = /[\s,;(]$/;
/** What a bare hour stands directly after: a comma, a dash or the word "at". */
const BEFORE_BARE_HOUR = /(?:[,\-–—]|\bat)\s*$/i;

/** Whether the digits are an hour from 1 to 12 and, when written, minutes from 0 to 59. */
function isClock(hour: string, minutes: string | undefined): boolean {
  return Number(hour) >= 1 && Number(hour) <= 12 && Number(minutes ?? 0) <= 59;
}

/**
 * The time of day a date label ends with, as written; null when it ends with none. It is a clock time ("10:47 AM",
 * "11 pm", "6:10 a.m."), with the approximation before it when there is one, or a range of two ("10:47 AM – 11:15 AM",
 * "1:03 PM to 1:48 PM", "5 – 7 PM"), read whole. A clock with minutes is read at the start of the label or after a
 * space, a comma, a semicolon or an opening parenthesis. An hour without minutes ("11 PM") is read only at the start
 * of the label or directly after a comma, a dash or the word "at", so the number before an era named AM or PM
 * ("Year 7 AM") is not read as an hour. A range is read where its first clock may stand. After a first clock with
 * minutes that may not stand there nothing is read, and a first number without minutes that may not is a day or a
 * year, which leaves the last clock to be read alone ("October 18 – 11 PM").
 */
function trailingClock(label: string): string | null {
  const last = CLOCK_AT_END.exec(label);
  if (!last || !isClock(last[2]!, last[3])) return null;
  const written = (from: number | undefined) => (from === undefined ? null : label.slice(from, last.index + last[1]!.length).trim().replace(/\s+/g, " "));
  /** Where a clock at `clockAt` begins as written: at its approximation when it has one, then at the clock. */
  const beginnings = (clockAt: number) => {
    const approximation = APPROXIMATION_AT_END.exec(label.slice(0, clockAt));
    return approximation ? [approximation.index, clockAt] : [clockAt];
  };
  /** The first beginning of the clock at `clockAt` that stands where such a clock may; undefined when none does. */
  const startOf = (clockAt: number, bareHour: boolean) => beginnings(clockAt).find((from) => {
    const before = label.slice(0, from);
    return before.trim() === "" || (bareHour ? BEFORE_BARE_HOUR : BEFORE_CLOCK).test(before);
  });
  for (const lastFrom of beginnings(last.index)) {
    const first = RANGE_START_AT_END.exec(label.slice(0, lastFrom));
    if (!first) continue;
    if (first[2] !== undefined) return isClock(first[1]!, first[2]) ? written(startOf(first.index, false)) : null;
    const from = isClock(first[1]!, undefined) ? startOf(first.index, true) : undefined;
    if (from !== undefined) return written(from);
  }
  return written(startOf(last.index, last[3] === undefined));
}

/** The most characters of a time of day a canon writer's line prints. */
const TIME_MAX_CHARS = 80;

/** A time of day as a canon writer's line prints it: on one line, without the characters that structure a scene line
 *  (`|`, `[`, `]`), trimmed, and cut to `TIME_MAX_CHARS` characters. */
function printedTime(time: string): string {
  return Array.from(time.replace(/[|[\]\s]+/g, " ").trim()).slice(0, TIME_MAX_CHARS).join("").trim();
}

/** The time of day a scene header carries, as the writers' lines print it (`printedTime`): its `time` as written, or
 *  without one (absent, empty, not a string) the clock time its date label ends with ("Monday, September 28, 1998,
 *  10:47 AM"). Null when the header has neither. */
export function sceneTimeOf(scene: unknown): string | null {
  if (!scene || typeof scene !== "object") return null;
  const { time, date } = scene as { time?: unknown; date?: unknown };
  const written = typeof time === "string" ? printedTime(time) : "";
  if (written) return written;
  return typeof date === "string" ? trailingClock(date) : null;
}

/** The scene line a canon writer reads above a reply: the header's location, its time of day when it has one
 *  (`printedTime`, so the time never closes the line or adds a field to it), and who is present. */
export function sceneLine(location: string, time: string | null, present: string): string {
  const shown = time ? printedTime(time) : "";
  return `[SCENE: ${location}${shown ? ` | TIME: ${shown}` : ""} | PRESENT: ${present}]`;
}

/** The canon writers' rule for clock times, part of their system prompts: a time is copied from the scene line of the
 *  turn that shows the state or event. A turn without one gets a clock time only when its own words state it, the
 *  part of day its words give otherwise, and no time of day when they give none. A turn that moves through several
 *  scenes keeps the clock times its own words state for them. */
export const SCENE_TIME_RULE = "The clock time of a state or an event is the TIME on the scene line ([SCENE: … | TIME: … | PRESENT: …]) of the turn that shows it, copied as written. When that turn has no TIME, write a clock time only if the turn's own words state it, and otherwise write the part of day its words give, and no time of day when they give none. A turn that moves through several scenes and states a clock time for each in its own words keeps those times for those scenes.";

/**
 * The scene the first reply among `later` opens, as the lines about that reply print it: the day in its header and
 * the header's time of day ("Wednesday 14 October 40 ADP, 3:47 PM"), either one alone when the header has only that.
 * Null when no reply follows or its header gives neither.
 */
function nextScene(later: readonly SceneHeaderRow[]): string | null {
  const reply = later.find((row) => row.role === "assistant");
  if (!reply?.sceneData) return null;
  let scene: unknown;
  try { scene = JSON.parse(reply.sceneData); } catch { return null; }
  const opens = [calendarDays([reply]), sceneTimeOf(scene)].filter((part) => part !== null);
  return opens.length > 0 ? opens.join(", ") : null;
}

/**
 * The line a canon writer reads above a window that holds the player's turns only, which has no scene header of its
 * own: the day and the time of day in the header of the first reply among `later`, the rows after the window. That
 * reply answers the window's turns, and its header describes the scene it opens. Null when no reply follows or its
 * header gives neither.
 */
export function nextSceneLine(later: readonly SceneHeaderRow[]): string | null {
  const scene = nextScene(later);
  return scene ? `This window holds the player's turns only. The reply that follows them opens this scene: ${scene}` : null;
}

/**
 * The line a canon writer reads above a window that holds replies and ends with player turns whose reply comes after
 * it, among `later`: how many of the window's last turns are the player's, that their reply is in a later window, and
 * the scene that reply opens, as `nextSceneLine` gives it. Null when the window ends with a reply, when it holds the
 * player's turns only (`nextSceneLine` is the line of such a window), when no reply follows, or when that reply's
 * header gives neither a day nor a time.
 */
export function trailingTurnsLine(rows: readonly SceneHeaderRow[], later: readonly SceneHeaderRow[]): string | null {
  let trailing = 0;
  while (trailing < rows.length && rows[rows.length - 1 - trailing]!.role === "user") trailing += 1;
  if (trailing === 0 || trailing === rows.length) return null;
  const scene = nextScene(later);
  if (!scene) return null;
  const turns = trailing === 1 ? "The last turn of this window is the player's, and the reply to it comes in a later window." : `The last ${trailing} turns of this window are the player's, and the reply to them comes in a later window.`;
  return `${turns} That reply opens this scene: ${scene}`;
}

/** A window's rendered turns as a canon writer reads them, under the lines its rows give: the calendar line when the
 *  window's scene headers give one, then the line for player turns at its end whose reply comes after it. A window
 *  whose rows are all the player's turns gets the line for the scene the next reply opens instead. `later` holds the
 *  rows after the window. */
export function withSceneCalendar(turns: string, rows: readonly SceneHeaderRow[], later: readonly SceneHeaderRow[] = []): string {
  const playerOnly = rows.length > 0 && rows.every((row) => row.role === "user");
  const lines = playerOnly ? [nextSceneLine(later)] : [sceneCalendarLine(rows), trailingTurnsLine(rows, later)];
  const head = lines.filter((line) => line !== null).join("\n");
  return head ? `${head}\n\n${turns}` : turns;
}
