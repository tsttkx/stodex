import figures from 'figures'

export interface Diagnostic {
  message: string
  severity: 'Error' | 'Warning' | 'Info' | 'Hint'
  range: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }
  source?: string
  code?: string
}

export interface DiagnosticFile {
  uri: string
  diagnostics: Diagnostic[]
}

export class DiagnosticTrackingService {
  private static instance = new DiagnosticTrackingService()

  static getInstance(): DiagnosticTrackingService {
    return DiagnosticTrackingService.instance
  }

  static getSeveritySymbol(severity: Diagnostic['severity']): string {
    return {
      Error: figures.cross,
      Warning: figures.warning,
      Info: figures.info,
      Hint: figures.star,
    }[severity] || figures.bullet
  }

  initialize(): void {}
  async shutdown(): Promise<void> {}
  reset(): void {}
  async ensureFileOpened(): Promise<void> {}
  async beforeFileEdited(_filePath: string): Promise<void> {}
  async getNewDiagnostics(): Promise<DiagnosticFile[]> {
    return []
  }
  async getDiagnosticsForFile(): Promise<Diagnostic[]> {
    return []
  }
  getDiagnosticsSummary(): string {
    return ''
  }
}

export const diagnosticTracker = DiagnosticTrackingService.getInstance()
