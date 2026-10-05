import { drizzle } from "drizzle-orm/planetscale-serverless"
import { Resource } from "@opencode-ai/console-resource"
export * from "drizzle-orm"
import { Client } from "@planetscale/database"

import { MySqlTransaction, type MySqlTransactionConfig } from "drizzle-orm/mysql-core"
import type { PlanetScalePreparedQueryHKT, PlanetscaleQueryResultHKT } from "drizzle-orm/planetscale-serverless"
import { Context } from "../context"
import { memo } from "../util/memo"

export namespace Database {
  export type Transaction = MySqlTransaction<
    PlanetscaleQueryResultHKT,
    PlanetScalePreparedQueryHKT,
    Record<string, never>,
    any
  >

  const client = memo(() => {
    const result = new Client({
      host: Resource.Database.host,
      username: Resource.Database.username,
      password: Resource.Database.password,
    })
    const db = drizzle({ client: result })
    return db
  })

  export type TxOrDb = Transaction | ReturnType<typeof client>

  const TransactionContext = Context.create<{
    tx: TxOrDb
    effects: (() => unknown)[]
    transaction: boolean
  }>()

  export async function use<T>(callback: (trx: TxOrDb) => Promise<T>) {
    const current = context()
    if (current) return callback(current.tx)
    const effects: (() => unknown)[] = []
    const tx = client()
    const result = await TransactionContext.provide({ tx, effects, transaction: false }, () => callback(tx))
    await Promise.all(effects.map((effect) => effect()))
    return result
  }
  export async function fn<Input, T>(callback: (input: Input, trx: TxOrDb) => Promise<T>) {
    return (input: Input) => use(async (tx) => callback(input, tx))
  }

  export async function effect(effect: () => unknown) {
    const current = context()
    if (current) {
      current.effects.push(effect)
      return
    }
    await effect()
  }

  export async function transaction<T>(callback: (tx: TxOrDb) => Promise<T>, config?: MySqlTransactionConfig) {
    const current = context()
    if (current?.transaction) return callback(current.tx)
    const effects: (() => unknown)[] = []
    const result = await (current?.tx ?? client()).transaction(
      (tx) => TransactionContext.provide({ tx, effects, transaction: true }, () => callback(tx)),
      config,
    )
    await Promise.all(effects.map((effect) => effect()))
    return result
  }

  function context() {
    try {
      return TransactionContext.use()
    } catch (err) {
      if (err instanceof Context.NotFound) return undefined
      throw err
    }
  }
}
