import type { LogEvent } from "./events";

export type ServiceSummary = {
  service: string;
  count: number;
  errorCount: number;
  p95Ms: number;
};

export type Report = {
  total: number;
  services: ServiceSummary[];
};

export function summarize(events: LogEvent[]): Report {
  const groups = new Map<string, { durations: number[]; errorCount: number }>();

  for (const event of events) {
    let group = groups.get(event.service);
    if (group === undefined) {
      group = { durations: [], errorCount: 0 };
      groups.set(event.service, group);
    }
    group.durations.push(event.durationMs);
    if (event.status >= 500) group.errorCount += 1;
  }

  const services: ServiceSummary[] = [];
  for (const [service, group] of groups) {
    const sortedDurations = [...group.durations].sort((a, b) => a - b);
    const rank = Math.ceil(0.95 * sortedDurations.length);
    services.push({
      service,
      count: sortedDurations.length,
      errorCount: group.errorCount,
      p95Ms: sortedDurations[rank - 1],
    });
  }

  services.sort((left, right) => {
    if (left.service < right.service) return -1;
    if (left.service > right.service) return 1;
    return 0;
  });
  return { total: events.length, services };
}
