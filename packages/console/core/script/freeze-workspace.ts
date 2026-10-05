import { Database, eq } from "../src/drizzle/index.js"
import { BillingTable, PaymentTable } from "../src/schema/billing.sql.js"
import { WorkspaceTable } from "../src/schema/workspace.sql.js"
import { Identifier } from "../src/identifier.js"

// get input from command line
const workspaceID = process.argv[2]

if (!workspaceID) {
  console.error("Usage: bun freeze-workspace.ts <workspaceID>")
  process.exit(1)
}

// check workspace exists
const workspace = await Database.use((tx) =>
  tx
    .select()
    .from(WorkspaceTable)
    .where(eq(WorkspaceTable.id, workspaceID))
    .then((rows) => rows[0]),
)
if (!workspace) {
  console.error("Error: Workspace not found")
  process.exit(1)
}

const amountInMicroCents = await Database.transaction(async (tx) => {
  const billing = await tx
    .select({ balance: BillingTable.balance })
    .from(BillingTable)
    .where(eq(BillingTable.workspaceID, workspaceID))
    .for("update")
    .then((rows) => rows[0])
  if (!billing) throw new Error("Billing not found")
  if (!Number.isSafeInteger(billing.balance)) throw new Error("Invalid balance")

  await tx.update(BillingTable).set({ balance: 0 }).where(eq(BillingTable.workspaceID, workspaceID))
  // Preserve the credit ledger in micro-cents; a dollars round trip can lose precision.
  await tx.insert(PaymentTable).values({
    workspaceID,
    id: Identifier.create("payment"),
    amount: 0 - billing.balance,
    enrichment: { type: "credit" },
  })
  return billing.balance
})

console.log(`Removed payment of $${(amountInMicroCents / 100000000).toFixed(2)} from workspace ${workspaceID}`)
