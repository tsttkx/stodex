import { byteEstimate, byteLength } from "./token-estimate"

// OMP's o200k fallback, using the JS implementation exercised by its natives
// benchmark. Load only for compaction; no tokenizer tables enter TUI startup.
export async function summaryTokenizer() {
  const { countTokens } = await import("gpt-tokenizer/model/gpt-4o")
  return {
    countTokens: (text: string, mode?: "strict") => (mode === "strict" ? countTokens(text) : byteEstimate(text)),
    checkTokenBudget: (text: string, budget: number) => {
      const bound = byteLength(text)
      if (bound <= budget) return { fits: true, tokens: bound, exact: false }
      const tokens = countTokens(text)
      return { fits: tokens <= budget, tokens, exact: true }
    },
  }
}
