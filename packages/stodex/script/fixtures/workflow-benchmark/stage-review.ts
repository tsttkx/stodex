// Frozen, deliberately small artifacts for a review-policy screening experiment.
// Expected defects and the independent oracle are never sent to the model.
export const contracts = [
  {
    id: "quantity",
    file: "quantity.ts",
    contract: "validateQuantity(value) accepts positive safe integers only and throws for everything else.",
  },
  {
    id: "quote",
    file: "quote.ts",
    contract:
      "quote(lines) returns total integer cents. Each line has a nonempty SKU, positive safe integer quantity and nonnegative safe integer unitCents. Reject an unsafe line product or unsafe total. Duplicate SKUs are allowed.",
  },
  {
    id: "reserve",
    file: "reserve.ts",
    contract:
      "reserve(stock, lines, failAt?) validates with quote, then reserves all quantities atomically. Repeated SKUs consume their summed quantity. Missing or insufficient stock returns false without changing stock. Success returns true. An injected failure at zero-based line failAt must throw and roll back all stock changes. Existing stock is nonnegative safe integers. Never allow negative stock.",
  },
]

export function artifacts(variant: "clean" | "local" | "boundary") {
  return {
    "quantity.ts": `export function validateQuantity(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value ${variant === "local" ? "<" : "<="} 0) throw new Error("Invalid quantity")
}
`,
    "quote.ts": `import { validateQuantity } from "./quantity"
export type Line = { sku: string; quantity: number; unitCents: number }
export function quote(lines: Line[]) {
  let total = 0
  for (const line of lines) {
    validateQuantity(line.quantity)
    if (typeof line.sku !== "string" || line.sku.length === 0 || !Number.isSafeInteger(line.unitCents) || line.unitCents < 0) throw new Error("Invalid line")
    const subtotal = line.quantity * line.unitCents
    total += subtotal
    if (!Number.isSafeInteger(subtotal) || !Number.isSafeInteger(total)) throw new Error("Overflow")
  }
  return total
}
`,
    "reserve.ts": `import { quote, type Line } from "./quote"
export function reserve(stock: Map<string, number>, lines: Line[], failAt?: number) {
  quote(lines)
  const demand = new Map<string, number>()
  for (const line of lines) demand.set(line.sku, (demand.get(line.sku) ?? 0) + line.quantity)
  ${variant === "boundary" ? "for (const line of lines) if (!stock.has(line.sku) || stock.get(line.sku)! < line.quantity) return false" : "for (const [sku, quantity] of demand) if (!stock.has(sku) || stock.get(sku)! < quantity) return false"}
  const draft = new Map(stock)
  for (const [index, line] of lines.entries()) {
    draft.set(line.sku, draft.get(line.sku)! - line.quantity)
    if (index === failAt) throw new Error("Injected write failure")
  }
  for (const [sku, quantity] of draft) stock.set(sku, quantity)
  return true
}
`,
  }
}
