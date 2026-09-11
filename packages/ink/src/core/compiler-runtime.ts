import compilerRuntime from "react/compiler-runtime"

// React intentionally omits compiler exports from its public declarations.
// Keep the compiled Ink cache boundary local instead of augmenting every consumer.
export const c = (compilerRuntime as { c(size: number): unknown[] }).c
