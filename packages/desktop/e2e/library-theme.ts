import { expect, type Locator } from "@playwright/test"

export async function expectCriticalText(control: Locator) {
  const colors = await control.evaluate((element) => {
    const sample = document.createElement("span")
    sample.style.color = "var(--v2-state-fg-danger)"
    element.append(sample)
    const expected = getComputedStyle(sample).color
    sample.remove()
    return {
      token: getComputedStyle(element).getPropertyValue("--v2-state-fg-danger").trim(),
      actual: getComputedStyle(element).color,
      expected,
    }
  })
  expect(colors.token).not.toBe("")
  expect(colors.actual).toBe(colors.expected)
}
