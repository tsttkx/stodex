export class BudgetExhaustedError extends Error {
  constructor() {
    super('workflow token budget exhausted (budget.total reached the cap)')
    this.name = 'BudgetExhaustedError'
  }
}

export type BudgetReservation = {
  readonly maxTokens: number | undefined
  settle(outputTokens: number): void
  release(): void
}

/**
 * Token budget accumulator. The script reads via `budget.total / budget.spent() / budget.remaining()`;
 * Reservations keep concurrent agent calls within the hard cap before provider work starts.
 */
export class Budget {
  private spentTokens = 0
  private reservedTokens = 0
  private readonly defaultAgentTokens: number | undefined

  constructor(readonly total: number | null, maxConcurrency = 1) {
    this.defaultAgentTokens = total == null
      ? undefined
      : Math.max(1, Math.ceil(total / Math.max(1, maxConcurrency)))
  }

  spent(): number {
    return this.spentTokens
  }

  remaining(): number {
    return this.total == null
      ? Infinity
      : Math.max(0, this.total - this.spentTokens - this.reservedTokens)
  }

  addOutputTokens(n: number): void {
    if (n > 0) this.spentTokens += n
  }

  assertCanSpend(): void {
    if (this.total != null && this.remaining() === 0) {
      throw new BudgetExhaustedError()
    }
  }

  reserve(maxTokens?: number): BudgetReservation {
    if (maxTokens !== undefined && (!Number.isFinite(maxTokens) || maxTokens <= 0)) {
      throw new RangeError('agent maxTokens must be a positive finite number')
    }
    const requested = maxTokens === undefined ? this.defaultAgentTokens : Math.floor(maxTokens)
    if (this.total == null) return this.unlimitedReservation(requested)
    this.assertCanSpend()
    const reserved = Math.min(requested ?? this.remaining(), this.remaining())
    this.reservedTokens += reserved
    let active = true
    const release = () => {
      if (!active) return
      active = false
      this.reservedTokens -= reserved
    }
    return {
      maxTokens: reserved,
      settle: (outputTokens) => {
        if (!active) return
        release()
        const spent = Math.max(0, Math.floor(outputTokens))
        this.spentTokens += Math.min(spent, reserved)
        if (spent > reserved) throw new BudgetExhaustedError()
      },
      release,
    }
  }

  private unlimitedReservation(maxTokens: number | undefined): BudgetReservation {
    let active = true
    return {
      maxTokens,
      settle: (outputTokens) => {
        if (!active) return
        active = false
        this.addOutputTokens(outputTokens)
      },
      release: () => {
        active = false
      },
    }
  }
}
