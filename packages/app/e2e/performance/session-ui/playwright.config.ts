import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  timeout: 120_000,
  workers: 1,
  fullyParallel: false,
  reporter: "line",
  use: { ...devices["Desktop Chrome"] },
})
