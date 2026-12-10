export type StorageReport = {
  areas: { id: string; path: string; bytes: number; files: number; cleanableBytes: number }[]
  largest: { path: string; bytes: number }[]
  errors: string[]
  deletedBytes?: number
  backup?: { action: "backup" | "restore"; path: string }
  message?: string
}
export type StorageManagement = (action: "scan" | "clean-logs" | "backup" | "restore" | "cancel-backup") => Promise<StorageReport>
