import { startServer } from "./server.ts";

const args = Bun.argv.slice(2);
if (args.length !== 2) {
  console.error("usage: bun src/main.ts DATA_FILE PORT");
  process.exit(1);
}

const dataFile = args[0];
const port = Number(args[1]);
if (!/^\d+$/.test(args[1]) || !Number.isInteger(port) || port < 0 || port > 65535) {
  console.error("PORT must be an integer from 0 to 65535");
  process.exit(1);
}

try {
  const running = await startServer({ dataFile, port });
  console.log(running.url);
  process.once("SIGINT", () => { void running.stop().then(() => process.exit(0)); });
  process.once("SIGTERM", () => { void running.stop().then(() => process.exit(0)); });
} catch (error) {
  console.error(error instanceof Error ? error.message : "unable to start server");
  process.exit(1);
}
