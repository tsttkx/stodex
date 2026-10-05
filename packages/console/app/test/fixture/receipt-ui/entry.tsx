import { render } from "solid-js/web"
import { A, Route, Router } from "@solidjs/router"
import { PaymentSection } from "../../../src/routes/workspace/[id]/billing/payment-section"
render(
  () => (
    <Router
      root={(props) => (
        <>
          <A href="/empty">Leave</A>
          <A href="/wrk_second">Second workspace</A>
          {props.children}
        </>
      )}
    >
      <Route path="/empty" component={() => <p>Empty</p>} />
      <Route path="/:id" component={PaymentSection} />
    </Router>
  ),
  document.getElementById("root")!,
)
