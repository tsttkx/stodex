import { describe, expect, test } from "bun:test";
import { summarize, type Report } from "../src/report";
import type { LogEvent } from "../src/events";

describe("summarize", () => {
  test("groups prototype-like names, counts errors, applies nearest-rank p95, and sorts by code units", () => {
    const events: LogEvent[] = [
      { service: "constructor", status: 500, durationMs: 9 },
      { service: "__proto__", status: 200, durationMs: 4 },
      { service: "A", status: 503, durationMs: 7 },
      { service: "a", status: 200, durationMs: 6 },
      { service: "constructor", status: 200, durationMs: 2 },
    ];
    const report = summarize(events);

    expect(report).toEqual({
      total: 5,
      services: [
        { service: "A", count: 1, errorCount: 1, p95Ms: 7 },
        { service: "__proto__", count: 1, errorCount: 0, p95Ms: 4 },
        { service: "a", count: 1, errorCount: 0, p95Ms: 6 },
        { service: "constructor", count: 2, errorCount: 1, p95Ms: 9 },
      ],
    });
  });

  test("uses the nearest rank boundary without interpolation", () => {
    const events: LogEvent[] = Array.from({ length: 20 }, (_, index) => ({
      service: "latency",
      status: index === 19 ? 500 : 200,
      durationMs: index + 1,
    }));
    expect(summarize(events).services[0]).toEqual({
      service: "latency",
      count: 20,
      errorCount: 1,
      p95Ms: 19,
    });
  });

  test("handles empty input and does not mutate inputs or share output state", () => {
    expect(summarize([])).toEqual({ total: 0, services: [] });
    const events: LogEvent[] = [
      { service: "svc", status: 200, durationMs: 8 },
      { service: "svc", status: 500, durationMs: 2 },
    ];
    const snapshot = structuredClone(events);
    const first = summarize(events);
    first.services[0].service = "mutated";
    first.services.push({ service: "new", count: 0, errorCount: 0, p95Ms: 0 });
    expect(events).toEqual(snapshot);
    const second: Report = summarize(events);
    expect(second).toEqual({
      total: 2,
      services: [{ service: "svc", count: 2, errorCount: 1, p95Ms: 8 }],
    });
  });
});
