import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import assert from "node:assert/strict"
import { build, preview } from "vite"
const require = createRequire(import.meta.url)
const { chromium } = require("../../../app/node_modules/@playwright/test")
const startRequire = createRequire(require.resolve("@solidjs/start/config"))
const { default: solid } = await import(pathToFileURL(startRequire.resolve("vite-plugin-solid")).href)
const config = {
  configFile: false,
  root: fileURLToPath(new URL("./fixture/spotlight-ui", import.meta.url)),
  plugins: [solid()],
  build: { outDir: fileURLToPath(new URL("../.tmp/spotlight-ui", import.meta.url)), emptyOutDir: true },
  preview: { host: "127.0.0.1", port: 23096, strictPort: true },
}
await build(config)
const server = await preview(config)
const browser = await chromium.launch({ headless: true })
const results = []
async function check(name, run) {
  const page = await browser.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  )
  // Control the asynchronous GPU boundary; the actual Solid component, effects,
  // IntersectionObserver, canvas DOM and animation-frame scheduling remain real.
  await page.addInitScript(() => {
    const mode = new URL(location.href).searchParams.get("mode")
    const state = {
      requested: 0,
      created: 0,
      destroyed: 0,
      buffers: 0,
      frames: 0,
      speed: 0,
      pending: undefined,
      devices: [],
      contexts: 0,
    }
    window.reviewGPU = state
    const adapter = {
      requestDevice: async () => {
        if (mode === "device-error") throw new Error("Fixture device unavailable")
        state.created++
        let destroyed = false
        const device = {
          destroy() {
            if (!destroyed) state.destroyed++
            destroyed = true
          },
          createShaderModule() {
            return {}
          },
          createBuffer() {
            state.buffers++
            return {
              destroy() {
                state.buffers--
              },
            }
          },
          createBindGroupLayout() {
            return {}
          },
          createBindGroup() {
            return {}
          },
          createPipelineLayout() {
            return {}
          },
          createRenderPipeline() {
            if (mode === "pipeline-error") throw new Error("Fixture pipeline unavailable")
            return {}
          },
          createCommandEncoder() {
            return {
              beginRenderPass() {
                return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }
              },
              finish() {
                return {}
              },
            }
          },
          queue: {
            writeBuffer(_buffer, _offset, data) {
              if (destroyed) throw new Error("Destroyed device")
              state.speed = new Float32Array(data)[11]
            },
            submit() {
              state.frames++
            },
          },
        }
        return mode === "delayed-device" ? new Promise((resolve) => state.devices.push(() => resolve(device))) : device
      },
    }
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: {
        requestAdapter() {
          state.requested++
          return mode === "delayed"
            ? new Promise((resolve) => {
                state.pending = () => resolve(adapter)
              })
            : Promise.resolve(adapter)
        },
        getPreferredCanvasFormat() {
          return "bgra8unorm"
        },
      },
    })
    window.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8 }
    window.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2 }
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (type !== "webgpu") return getContext.call(this, type, ...args)
      if (mode === "no-context") return null
      return {
        configure() {
          state.contexts++
        },
        unconfigure() {
          state.contexts--
        },
        getCurrentTexture() {
          return {
            createView() {
              return {}
            },
          }
        },
      }
    }
  })
  try {
    await run(page, errors)
    results.push({ name, status: "pass" })
  } catch (error) {
    results.push({ name, status: "fail", error: String(error) })
  } finally {
    await page.close()
  }
  console.log(results.at(-1))
}
try {
  await check("configuration updates uniforms without recreating the device", async (page, errors) => {
    await page.goto("http://127.0.0.1:23096")
    await page.waitForFunction(() => window.reviewGPU.frames > 2)
    await page.locator("#speed").click()
    await page.waitForFunction(() => window.reviewGPU.speed === 2)
    assert.equal(await page.evaluate(() => window.reviewGPU.created), 1)
    await page.locator("#toggle").click()
    assert.equal(await page.evaluate(() => window.reviewGPU.destroyed), 1)
    assert.equal(await page.evaluate(() => window.reviewGPU.buffers), 0)
    assert.equal(await page.evaluate(() => window.reviewGPU.contexts), 0)
    const frames = await page.evaluate(() => window.reviewGPU.frames)
    await page.waitForTimeout(80)
    assert.equal(await page.evaluate(() => window.reviewGPU.frames), frames)
    assert.deepEqual(errors, [])
  })
  await check("late adapter does not create resources after unmount", async (page, errors) => {
    await page.goto("http://127.0.0.1:23096?mode=delayed")
    await page.waitForFunction(() => !!window.reviewGPU.pending)
    await page.locator("#toggle").click()
    await page.evaluate(() => window.reviewGPU.pending())
    await page.waitForTimeout(100)
    assert.equal(await page.evaluate(() => window.reviewGPU.created), 0)
    assert.equal(await page.evaluate(() => window.reviewGPU.frames), 0)
    assert.deepEqual(errors, [])
  })
  await check("a stale device cannot replace or destroy a remounted animation", async (page, errors) => {
    await page.goto("http://127.0.0.1:23096?mode=delayed-device")
    await page.waitForFunction(() => window.reviewGPU.devices.length === 1)
    await page.locator("#toggle").click()
    await page.locator("#toggle").click()
    await page.waitForFunction(() => window.reviewGPU.devices.length === 2)
    await page.evaluate(() => window.reviewGPU.devices[1]())
    await page.waitForFunction(() => window.reviewGPU.frames > 2)
    await page.evaluate(() => window.reviewGPU.devices[0]())
    await page.waitForFunction(() => window.reviewGPU.destroyed === 1)
    assert.equal(await page.locator("canvas").count(), 1)
    const frames = await page.evaluate(() => window.reviewGPU.frames)
    await page.waitForFunction((count) => window.reviewGPU.frames > count + 2, frames)
    await page.locator("#toggle").click()
    assert.equal(await page.evaluate(() => window.reviewGPU.created - window.reviewGPU.destroyed), 0)
    assert.equal(await page.evaluate(() => window.reviewGPU.buffers), 0)
    assert.equal(await page.evaluate(() => window.reviewGPU.contexts), 0)
    assert.deepEqual(errors, [])
  })
  for (const mode of ["no-context", "pipeline-error", "device-error"])
    await check(`${mode} cleans resources without an unhandled rejection`, async (page, errors) => {
      await page.goto(`http://127.0.0.1:23096?mode=${mode}`)
      await page.waitForFunction(() => window.reviewGPU.requested > 0)
      await page.waitForTimeout(100)
      await page.locator("#toggle").click()
      assert.equal(await page.evaluate(() => window.reviewGPU.created - window.reviewGPU.destroyed), 0)
      assert.equal(await page.evaluate(() => window.reviewGPU.buffers), 0)
      assert.deepEqual(errors, [])
    })
  const real = await browser.newPage()
  const errors = []
  real.on("pageerror", (error) => errors.push(error.message))
  real.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  await real.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  )
  try {
    await real.goto("http://127.0.0.1:23096")
    const supported = await real.evaluate(async () => !!(await navigator.gpu?.requestAdapter()))
    if (!supported)
      results.push({
        name: "native WebGPU renders the unchanged shader",
        status: "skip",
        reason: "No browser GPU adapter",
      })
    if (supported) {
      await real.waitForFunction(() => Number(document.getElementById("frames").textContent) > 5, null, {
        timeout: 10000,
      })
      await real.locator("#speed").click()
      await real.locator("#toggle").click()
      assert.equal(await real.locator("canvas").count(), 0)
      assert.deepEqual(errors, [])
      results.push({ name: "native WebGPU renders the unchanged shader", status: "pass" })
    }
  } catch (error) {
    results.push({ name: "native WebGPU renders the unchanged shader", status: "fail", error: String(error), errors })
  } finally {
    await real.close()
  }
  console.log(results.at(-1))
} finally {
  await browser.close()
  await new Promise((resolve) => server.httpServer.close(resolve))
  await writeFile(
    fileURLToPath(new URL(`../.tmp/spotlight-${process.argv[2] ?? "latest"}.json`, import.meta.url)),
    JSON.stringify(results, null, 2),
  )
}
if (results.some((result) => result.status === "fail")) process.exitCode = 1
