import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const cliPath = join(import.meta.dir, "../src/cli.ts");

function runCli(args: string[], input?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    input,
    encoding: "utf8",
  });
}

describe("CLI", () => {
  test("reads a UTF-8 file and emits one JSON report", () => {
    const directory = mkdtempSync(join(tmpdir(), "log-analysis-"));
    const file = join(directory, "events.ndjson");
    const input = '{"service":" api ","status":200,"durationMs":4}\n';
    writeFileSync(file, input, "utf8");
    try {
      const result = runCli([file]);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe('{"total":1,"services":[{"service":"api","count":1,"errorCount":0,"p95Ms":4}]}\n');
      expect(readFileSync(file, "utf8")).toBe(input);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("reads stdin with '-'", () => {
    const result = runCli(["-"], '{"service":"stdin","status":500,"durationMs":1}\n');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      total: 1,
      services: [{ service: "stdin", count: 1, errorCount: 1, p95Ms: 1 }],
    });
  });

  test("rejects wrong argument counts, unreadable files, and invalid input without partial stdout", () => {
    for (const args of [[], ["one", "two"]]) {
      const result = runCli(args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/Usage/);
    }
    const missing = runCli([join(tmpdir(), "definitely-missing-log.ndjson")]);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toMatch(/Error/);

    const invalid = runCli(["-"], '\n{"service":"x","status":200,"durationMs":1}\n{"service":"x","status":oops}\n');
    expect(invalid.status).toBe(2);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toMatch(/line 3/);
  });
});
