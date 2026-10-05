export function validateQuantity(value: unknown): asserts value is number
export function quote(lines: { sku: string; quantity: number; unitCents: number }[]): number
export function reserve(
  stock: Map<string, number>,
  lines: { sku: string; quantity: number; unitCents: number }[],
  failAt?: number,
): boolean
