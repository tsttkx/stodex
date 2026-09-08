export function deriveBranchTitle(sourceTitle: string | undefined, customTitle?: string) {
  return customTitle?.trim() || `${sourceTitle ?? "Branched conversation"} (Branch)`
}
