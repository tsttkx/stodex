import { render } from "solid-js/web"
import { createSignal, Show } from "solid-js"
import Spotlight, { defaultConfig } from "../../../src/component/spotlight"

function Fixture() {
  const [visible, setVisible] = createSignal(true)
  const [config, setConfig] = createSignal({ ...defaultConfig })
  const [frames, setFrames] = createSignal(0)
  return (
    <>
      <button id="toggle" onClick={() => setVisible((value) => !value)}>
        Toggle
      </button>
      <button id="speed" onClick={() => setConfig((value) => ({ ...value, speed: 2 }))}>
        Speed
      </button>
      <output id="frames">{frames()}</output>
      <Show when={visible()}>
        <div style={{ position: "relative", width: "400px", height: "300px" }}>
          <Spotlight config={config} onAnimationFrame={() => setFrames((value) => value + 1)} />
        </div>
      </Show>
    </>
  )
}
render(() => <Fixture />, document.getElementById("root")!)
