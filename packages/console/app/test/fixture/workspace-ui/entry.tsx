import { render } from "solid-js/web"
import { A, Route, Router } from "@solidjs/router"
import { UsageSection } from "../../../src/routes/workspace/[id]/usage/usage-section"
import { GraphSection } from "../../../src/routes/workspace/[id]/usage/graph-section"
import { MemberSection } from "../../../src/routes/workspace/[id]/members/member-section"

render(
  () => (
    <Router>
      <Route
        path="/:id"
        component={() => (
          <>
            <A href="/wrk_first">First workspace</A>
            <A href="/wrk_second">Second workspace</A>
            <UsageSection />
            <GraphSection />
            <MemberSection />
          </>
        )}
      />
    </Router>
  ),
  document.getElementById("root")!,
)
