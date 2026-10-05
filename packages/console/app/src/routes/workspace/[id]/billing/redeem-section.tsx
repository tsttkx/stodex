import { json, action, useParams, useSubmission } from "@solidjs/router"
import { createMemo, Show } from "solid-js"
import { withAdmin } from "~/context/auth.withActor"
import { Billing } from "@opencode-ai/console-core/billing.js"
import { User } from "@opencode-ai/console-core/user.js"
import { Actor } from "@opencode-ai/console-core/actor.js"
import { CouponType } from "@opencode-ai/console-core/schema/billing.sql.js"
import styles from "./redeem-section.module.css"
import { queryBillingInfo } from "../../common"
import { useI18n } from "~/context/i18n"
import { formError, localizeError } from "~/lib/form-error"

const redeem = action(async (form: FormData) => {
  "use server"
  const workspaceID = form.get("workspaceID") as string | null
  if (!workspaceID) return { error: formError.workspaceRequired }
  const code = (form.get("code") as string | null)?.trim().toUpperCase()
  if (!code) return { error: "Coupon code is required." }
  if (!(CouponType as readonly string[]).includes(code)) return { error: "Invalid coupon code." }

  return json(
    await withAdmin(async () => {
      const actor = Actor.assert("user")
      const email = await User.getAuthEmail(actor.properties.userID)
      if (!email) return { error: "No email on account." }
      return Billing.redeemCoupon(email, code as (typeof CouponType)[number])
        .then(() => ({ error: undefined, data: true }))
        .catch((e) => ({ error: e.message as string }))
    }, workspaceID),
    { revalidate: queryBillingInfo.key },
  )
}, "billing.redeemCoupon")

export function RedeemSection() {
  const params = useParams()
  const i18n = useI18n()
  const submission = useSubmission(redeem, (input) => input[0].get("workspaceID") === params.id)
  const error = createMemo(() => submission.result?.error || submission.error?.message)

  return (
    <section class={styles.root}>
      <div data-slot="section-title">
        <h2>{i18n.t("workspace.redeem.title")}</h2>
        <p>{i18n.t("workspace.redeem.subtitle")}</p>
      </div>
      <div data-slot="redeem-container">
        <Show when={params.id} keyed>
          {(workspaceID) => (
            <form action={redeem} method="post" data-slot="redeem-form">
              <div data-slot="input-row">
                <input
                  required
                  data-component="input"
                  name="code"
                  type="text"
                  autocomplete="off"
                  placeholder={i18n.t("workspace.redeem.placeholder")}
                />
                <button type="submit" data-color="primary" disabled={submission.pending}>
                  {submission.pending ? i18n.t("workspace.redeem.redeeming") : i18n.t("workspace.redeem.redeem")}
                </button>
              </div>
              <Show when={error()}>
                {(message) => (
                  <div data-slot="form-error" role="alert">
                    {localizeError(i18n.t, message())}
                  </div>
                )}
              </Show>
              <Show when={submission.result && "data" in submission.result && submission.result.data && !error()}>
                <div data-slot="form-success">{i18n.t("workspace.redeem.success")}</div>
              </Show>
              <input type="hidden" name="workspaceID" value={workspaceID} />
            </form>
          )}
        </Show>
      </div>
    </section>
  )
}
