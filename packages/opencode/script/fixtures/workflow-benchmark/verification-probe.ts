import path from "node:path"
import { mkdir, realpath } from "node:fs/promises"

// An opt-in benchmark helper invoked through the existing shell tool. It is not
// a sandbox or a replacement for independent review and artifact fingerprinting.
export async function runVerificationProbe(project: string, script: string, executionTimeoutMs = 120_000) {
  if (!Number.isInteger(executionTimeoutMs) || executionTimeoutMs <= 0 || executionTimeoutMs > 300_000)
    throw new Error("Probe execution timeout must be between 1 and 300000 milliseconds")
  const started = Date.now()
  const app = await realpath(project)
  const source = await realpath(script)
  if (!source.endsWith(".ts")) throw new Error("The probe must be a TypeScript file")
  if (path.basename(path.dirname(source)) !== "scratch")
    throw new Error("Save the probe in the task artifact scratch directory")
  // The coordinator cleans scratch on acceptance. Keep diagnostic evidence in
  // the sibling evidence directory so successful reviews remain auditable.
  const evidence = path.join(path.dirname(source), "../evidence", `probe-${crypto.randomUUID()}`)
  await mkdir(evidence, { recursive: true })
  const bytes = await Bun.file(source).arrayBuffer()
  await Bun.write(path.join(evidence, "source.ts.txt"), bytes)
  const config = path.join(evidence, "tsconfig.json")
  await Bun.write(
    config,
    JSON.stringify({
      extends: path.join(app, "tsconfig.json"),
      compilerOptions: {
        noEmit: true,
        incremental: false,
        typeRoots: [path.join(app, "node_modules/@types")],
      },
      files: [source],
      include: [],
      exclude: [],
    }),
  )
  const checked = await execute([process.execPath, "run", "typecheck", "--project", config], "typecheck")
  // Do not run a stale file after checking a different revision. Existing job
  // tool records, not this self-report, remain the coordinator's trust root.
  const unchanged = Buffer.from(await Bun.file(source).arrayBuffer()).equals(Buffer.from(bytes))
  const executed =
    checked.exitCode === 0 && unchanged
      ? await execute([process.execPath, source], "execution", executionTimeoutMs)
      : undefined
  const result = {
    evidence,
    source,
    sourceSHA256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    project: app,
    checked,
    unchanged,
    executed,
    elapsedMs: Date.now() - started,
    exitCode: checked.exitCode || (!unchanged ? 1 : (executed?.exitCode ?? 1)),
    // Execution failure does not prove a product defect: examine the actual
    // assertion, input and diagnostic before submitting a review verdict.
    status: checked.exitCode
      ? "check_failed"
      : !unchanged
        ? "source_changed"
        : executed?.exitCode
          ? "execution_failed"
          : "passed",
  }
  await Bun.write(path.join(evidence, "result.json"), JSON.stringify(result, null, 2))
  return result

  async function execute(command: string[], stage: string, timeout = 120_000) {
    const at = Date.now()
    const child = Bun.spawn(command, { cwd: app, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    await Bun.write(path.join(evidence, `${stage}.stdout.log`), stdout)
    await Bun.write(path.join(evidence, `${stage}.stderr.log`), stderr)
    // Full logs are retained; a long failed check must not flood model context.
    if (stdout) process.stdout.write(stdout.slice(-8_000))
    if (stderr) process.stderr.write(stderr.slice(-8_000))
    return { command, exitCode, signalCode: child.signalCode, timeoutMs: timeout, elapsedMs: Date.now() - at }
  }
}

if (import.meta.main) {
  const script = process.argv[2]
  if (!script) throw new Error("Usage: bun support/probe.ts <absolute-probe.ts>")
  const result = await runVerificationProbe(path.resolve(import.meta.dir, ".."), script)
  console.log(JSON.stringify(result))
  process.exitCode = result.exitCode
}
