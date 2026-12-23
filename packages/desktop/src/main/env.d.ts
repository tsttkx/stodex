interface ImportMetaEnv {
  readonly STODEX_CHANNEL: string
  readonly STODEX_WINDOWS_PUBLISHER: string
  readonly STODEX_DESKTOP_UNSIGNED: boolean
  readonly STODEX_SIGNED_UPDATES: boolean
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
