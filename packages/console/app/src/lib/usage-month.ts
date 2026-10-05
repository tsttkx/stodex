export function usageMonth(year: number, month: number, timezone: string) {
  if (!Number.isInteger(year) || year < 100 || year > 9999 || !Number.isInteger(month) || month < 0 || month > 11)
    throw new Error("Invalid usage month")
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone: timezone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
  const days = Array.from({ length: new Date(Date.UTC(year, month + 1, 0)).getUTCDate() + 1 }, (_, index) => {
    const midnight = Date.UTC(year, month, index + 1)
    const date = new Date(midnight).toISOString().slice(0, 10)
    // Find the first real instant of the local day, including skipped midnights at DST transitions.
    let before = midnight - 86_400_000
    let after = midnight + 86_400_000
    while (after - before > 1000) {
      const at = Math.floor((before + after) / 2000) * 1000
      const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]))
      if (`${parts.year.padStart(4, "0")}-${parts.month}-${parts.day}` < date) {
        before = at
        continue
      }
      after = at
    }
    return { date, start: new Date(after) }
  })
  return {
    start: days[0].start,
    end: days[days.length - 1].start,
    days: days.slice(0, -1).map((day, index) => ({ ...day, end: days[index + 1].start })),
  }
}
