import { expect, test } from "bun:test"
import { contrastRatio } from "./color"
import { mapV2Foreground } from "./v2/foreground"

test("contrast uses WCAG sRGB luminance for black, white and primary colors", () => {
  expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 6)
  expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 6)
  expect(contrastRatio("#00ff00", "#000000")).toBeCloseTo(15.304, 6)
  expect(contrastRatio("#ff0000", "#000000")).toBeCloseTo(5.252, 6)
  expect(contrastRatio("#0000ff", "#000000")).toBeCloseTo(2.444, 6)
  expect(contrastRatio("#777777", "#777777")).toBe(1)
})

test("dark theme keeps the target icon grey when its actual contrast exceeds 7", () => {
  const tokens = mapV2Foreground("#ffffff", true, {
    "v2-grey-100": "#ffffff",
    "v2-grey-400": "#999999",
    "v2-grey-700": "#000000",
    "v2-grey-1000": "#000000",
  })
  expect(tokens["v2-icon-icon-base"]).toBe("var(--v2-grey-400)")
})
