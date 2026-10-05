import { describe, expect, test } from "bun:test";
import { parseEvents } from "../src/events";

describe("parseEvents", () => {
  test("parses NDJSON, blank lines, CRLF, and normalizes service names", () => {
    const result = parseEvents(
      '\n  \r\n{"service":" api ","status":200,"durationMs":12.5,"extra":true}\r\n' +
        '{"service":"__proto__","status":503,"durationMs":0}\n',
    );

    expect(result).toEqual([
      { service: "api", status: 200, durationMs: 12.5 },
      { service: "__proto__", status: 503, durationMs: 0 },
    ]);
    expect(Object.keys(result[0])).toEqual(["service", "status", "durationMs"]);
  });

  test("accepts empty input and a final newline", () => {
    expect(parseEvents("")).toEqual([]);
    expect(parseEvents('{"service":"x","status":100,"durationMs":1}\n')).toHaveLength(1);
  });

  test("reports physical line numbers for malformed and invalid records", () => {
    expect(() => parseEvents('\n \n{"service":"ok","status":200,"durationMs":1}\nnope'))
      .toThrow(/line 4/);
    expect(() => parseEvents('\n{"service":" ","status":200,"durationMs":1}')).toThrow(/line 2/);
    expect(() => parseEvents('{"service":"x","status":600,"durationMs":1}')).toThrow(/line 1/);
  });

  test("rejects non-objects and invalid field types or values", () => {
    const invalidInputs = [
      "null",
      "[]",
      '"record"',
      '{"service":"x","status":200.5,"durationMs":1}',
      '{"service":"x","status":99,"durationMs":1}',
      '{"service":"x","status":200,"durationMs":-1}',
      '{"service":"x","status":200,"durationMs":null}',
      '{"service":"x","status":200,"durationMs":"1"}',
    ];
    for (const input of invalidInputs) expect(() => parseEvents(input)).toThrow(/line 1/);
  });

  test("returns independent normalized objects", () => {
    const result = parseEvents('{"service":" x ","status":201,"durationMs":3}');
    result[0].service = "changed";
    expect(parseEvents('{"service":" x ","status":201,"durationMs":3}')).toEqual([
      { service: "x", status: 201, durationMs: 3 },
    ]);
  });
});
