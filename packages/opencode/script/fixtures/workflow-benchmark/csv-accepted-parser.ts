export type StockRow = { sku: string; available: number }

type ParsedField = { value: string; quoted: boolean }

function parseRows(csv: string): ParsedField[][] {
  const rows: ParsedField[][] = []
  let row: ParsedField[] = []
  let value = ""
  let fieldQuoted = false
  let inQuotes = false
  let afterQuote = false
  let fieldStarted = false

  const finishField = () => {
    row.push({ value, quoted: fieldQuoted })
    value = ""
    fieldQuoted = false
    fieldStarted = false
  }

  const finishRow = () => {
    finishField()
    rows.push(row)
    row = []
  }

  for (let i = 0; i < csv.length; i += 1) {
    const character = csv[i]

    if (inQuotes) {
      if (character === '"') {
        if (csv[i + 1] === '"') {
          value += '"'
          i += 1
        } else {
          inQuotes = false
          afterQuote = true
        }
      } else if (character === "\r") {
        if (csv[i + 1] !== "\n") {
          throw new Error("CSV contains a lone carriage return")
        }
        value += "\r\n"
        i += 1
      } else {
        value += character
      }
      continue
    }

    if (afterQuote) {
      if (character === ",") {
        finishField()
        afterQuote = false
      } else if (character === "\n") {
        finishRow()
        afterQuote = false
      } else if (character === "\r" && csv[i + 1] === "\n") {
        finishRow()
        afterQuote = false
        i += 1
      } else {
        throw new Error("CSV has characters after a closing quote")
      }
      continue
    }

    if (character === '"') {
      if (fieldStarted) {
        throw new Error("CSV has a quote in an unquoted field")
      }
      fieldQuoted = true
      fieldStarted = true
      inQuotes = true
    } else if (character === ",") {
      finishField()
    } else if (character === "\n") {
      finishRow()
    } else if (character === "\r") {
      if (csv[i + 1] !== "\n") {
        throw new Error("CSV contains a lone carriage return")
      }
      finishRow()
      i += 1
    } else {
      value += character
      fieldStarted = true
    }
  }

  if (inQuotes) {
    throw new Error("CSV has an unclosed quote")
  }

  if (afterQuote || fieldStarted || row.length > 0) {
    finishField()
    rows.push(row)
  }

  return rows
}

export function parseStockCSV(csv: string): StockRow[] {
  const rows = parseRows(csv)
  if (rows.length === 0) {
    throw new Error("CSV is missing the required header")
  }

  const header = rows[0]
  if (
    header.length !== 2 ||
    header[0].quoted ||
    header[1].quoted ||
    header[0].value !== "sku" ||
    header[1].value !== "available"
  ) {
    throw new Error("CSV header must be exactly sku,available")
  }

  const result: StockRow[] = []
  const seen = new Set<string>()
  for (const row of rows.slice(1)) {
    if (row.length !== 2) {
      throw new Error("CSV data rows must contain exactly two fields")
    }
    const sku = row[0].value
    if (sku.length === 0) {
      throw new Error("SKU must not be empty")
    }
    if (seen.has(sku)) {
      throw new Error(`Duplicate SKU: ${sku}`)
    }

    const availableText = row[1].value
    if (!/^[0-9]+$/.test(availableText)) {
      throw new Error("available must be a non-negative decimal integer")
    }
    const availableBigInt = BigInt(availableText)
    if (availableBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("available must be a safe integer")
    }

    seen.add(sku)
    result.push({ sku, available: Number(availableBigInt) })
  }

  return result
}
