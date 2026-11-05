import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { tmpdir } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"

for (const mode of ["stop", "idle"] as const) {
  test(`a Session host retiring itself through ${mode} completes cleanup before exit`, async () => {
    await using tmp = await tmpdir()
    const sessionID = SessionSchema.ID.create()
    const hostID = crypto.randomUUID()
    const stateDirectory = path.join(tmp.path, "state")
    const registration = path.join(stateDirectory, "agent-hosts", `${sessionID}.json`)
    const secret = path.join(stateDirectory, "agent-hosts", `${sessionID}.secret`)
    const ready = path.join(tmp.path, "ready")
    const completed = path.join(tmp.path, "completed")
    await mkdir(path.dirname(secret), { recursive: true })
    await SessionHost.write(secret, { hostID, password: "fixture" })
    const source = `
      import { Effect } from "effect";
      import { SessionHost } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/cli/session-host.ts"))};
      const sessionID = ${JSON.stringify(sessionID)};
      const running = SessionHost.run({sessionID, hostID:${JSON.stringify(hostID)}, directory:${JSON.stringify(tmp.path)}});
      const deadline = Date.now() + 30000;
      while (!await Bun.file(${JSON.stringify(registration)}).exists()) {
        if (Date.now() > deadline) throw new Error("Host never published its registration");
        await Bun.sleep(20);
      }
      const record = await Bun.file(${JSON.stringify(registration)}).json();
      if (record.pid !== process.pid || record.hostID !== ${JSON.stringify(hostID)}) throw new Error("Unexpected host ownership");
      await Bun.write(${JSON.stringify(ready)}, "ready");
      const supervisor = SessionHost.manager({stateDirectory:${JSON.stringify(stateDirectory)}});
      if (${JSON.stringify(mode)} === "idle") {
        const response = await fetch(record.url + "/api/session", {
          method:"POST", headers:{Authorization:"Basic " + Buffer.from("stodex:fixture").toString("base64"), "Content-Type":"application/json"},
          body:JSON.stringify({id:sessionID, location:{directory:${JSON.stringify(tmp.path)}}}),
          signal:AbortSignal.timeout(10000)
        });
        if (!response.ok) throw new Error("Session fixture creation failed: " + await response.text());
        // A resumed Web client can still hold event streams when the terminal lease expires.
        const streams = await Promise.all(Array.from({length: 12}, async () => {
          const response = await fetch(record.url + "/global/event", {
            headers: { Authorization: "Basic " + Buffer.from("stodex:fixture").toString("base64") },
          });
          if (!response.ok) throw new Error("Event stream did not open");
          const reader = response.body.getReader();
          await reader.read();
          return reader;
        }));
        const now = Date.now();
        for (let minute = 0; minute <= 5; minute++) {
          const retired = await Effect.runPromise(supervisor.collectIdle(sessionID, now + minute * 60000));
          if (retired !== (minute === 5)) throw new Error("Unexpected idle retirement decision at minute " + minute);
        }
        await Promise.all(streams.map(async reader => {
          // Force-close may end the response with EOF or a connection reset.
          while (!(await reader.read().catch(() => ({ done: true }))).done) {}
        }));
      } else {
        await Effect.runPromise(supervisor.stop(sessionID));
      }
      await running;
      await Bun.write(${JSON.stringify(completed)}, "clean exit");
      process.exit(0);
    `
    const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", source], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        ...isolatedEnv(tmp.path, JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false })),
        USERPROFILE: tmp.path,
        STODEX_AGENT_HOST_STATE: stateDirectory,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45_000,
    })
    try {
      const result = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(await Bun.file(ready).exists(), result[1] + result[2]).toBe(true)
      expect(result[0], result[1] + result[2]).toBe(0)
      expect(await Bun.file(completed).text()).toBe("clean exit")
      expect(await Bun.file(registration).exists()).toBe(false)
      expect(await Bun.file(secret).exists()).toBe(false)
    } finally {
      child.kill()
      await child.exited
    }
  }, 60_000)
}
