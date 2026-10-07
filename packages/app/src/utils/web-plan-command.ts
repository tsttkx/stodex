export function webPlanAction(mode: string, args: string) {
  const description = args.trim()
  if (mode !== "plan")
    return { type: "enable" as const, prompt: description && description !== "open" ? description : undefined }
  return { type: description.split(/\s+/)[0] === "open" ? ("edit" as const) : ("view" as const) }
}
