interface ImportMetaEnv {
  readonly STODEX_CHANNEL: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

declare module "virtual:stodex-server" {
  export namespace Server {
    export const listen: typeof import("../../../stodex/dist/types/src/node").Server.listen
    export type Listener = import("../../../stodex/dist/types/src/node").Server.Listener
  }
  export namespace Config {
    export const get: typeof import("../../../stodex/dist/types/src/node").Config.get
    export type Info = import("../../../stodex/dist/types/src/node").Config.Info
  }
  export const bootstrap: typeof import("../../../stodex/dist/types/src/node").bootstrap
}
