export type LogEvent = {
  service: string;
  status: number;
  durationMs: number;
};

function invalid(lineNumber: number, reason: string): Error {
  return new Error(`Invalid log event on line ${lineNumber}: ${reason}`);
}

export function parseEvents(text: string): LogEvent[] {
  const events: LogEvent[] = [];
  const lines = text.split(/\r\n|\n|\r/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const source = lines[index];
    if (source.trim() === "") continue;

    let value: unknown;
    try {
      value = JSON.parse(source);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "malformed JSON";
      throw invalid(lineNumber, detail);
    }

    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw invalid(lineNumber, "expected a non-null JSON object");
    }

    const service = (value as Record<string, unknown>).service;
    if (typeof service !== "string" || service.trim() === "") {
      throw invalid(lineNumber, "service must be a nonempty string");
    }

    const status = (value as Record<string, unknown>).status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
      throw invalid(lineNumber, "status must be an integer from 100 through 599");
    }

    const durationMs = (value as Record<string, unknown>).durationMs;
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
      throw invalid(lineNumber, "durationMs must be a finite nonnegative number");
    }

    events.push({ service: service.trim(), status, durationMs });
  }

  return events;
}
