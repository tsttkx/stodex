export async function checkInstall(): Promise<Array<{ message: string }>> {
  return []
}

export async function getDoctorDiagnostic() {
  return {
    warnings: [] as Array<{ issue: string }>,
    hasUpdatePermissions: true,
  }
}
