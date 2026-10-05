import { readFileSync } from "node:fs";
import { parseEvents } from "./events";
import { summarize } from "./report";

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 1) {
    console.error("Usage: bun src/cli.ts <file|->");
    process.exitCode = 2;
    return;
  }

  try {
    const input = args[0] === "-" ? readFileSync(0, "utf8") : readFileSync(args[0], "utf8");
    const report = summarize(parseEvents(input));
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } catch (error) {
    console.error(`Error: ${messageFor(error)}`);
    process.exitCode = 2;
  }
}

if (import.meta.main) main();
