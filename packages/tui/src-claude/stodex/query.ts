export type QueryParams = Record<string, unknown>

export async function* query(_params: QueryParams): AsyncGenerator<never> {}
