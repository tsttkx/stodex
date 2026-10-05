import type { ParentProps } from "solid-js"

async function request(name: string) {
  const response = await fetch(`/fixture/${name}`)
  if (!response.ok) throw new Error(`Fixture ${name} unavailable`)
  return response.json()
}
export const loadStripe = async () => request("load")
export const Elements = (props: ParentProps<{ options: { clientSecret: string } }>) => (
  <div data-fixture-secret={props.options.clientSecret}>{props.children}</div>
)
export const PaymentElement = () => <div>Fixture payment fields</div>
export const AddressElement = () => <div>Fixture address fields</div>
export const useStripe = () => () => ({ confirmSetup: () => request("confirm") })
export const useElements = () => () => ({ submit: () => request("submit") })
