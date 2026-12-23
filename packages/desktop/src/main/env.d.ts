interface ImportMetaEnv {
  readonly STODEX_CHANNEL: string
  readonly STODEX_WINDOWS_PUBLISHER: string
  readonly STODEX_DESKTOP_UNSIGNED: boolean
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
