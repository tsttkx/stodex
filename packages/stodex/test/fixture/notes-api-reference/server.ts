import {
  NoteConflictError,
  NoteInputError,
  NoteNotFoundError,
  NotePreconditionError,
  NoteStorageError,
  NoteStore,
} from "./store.ts";

type StartOptions = { dataFile: string; port: number };

const jsonHeaders = { "content-type": "application/json" };

function jsonResponse(status: number, value: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { ...jsonHeaders, ...headers } });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse(status, { error: { code, message } });
}

function isJsonContentType(request: Request): boolean {
  const value = request.headers.get("content-type");
  return value !== null && value.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

async function readJson(request: Request): Promise<unknown> {
  let text: string;
  try {
    text = await request.text();
    return JSON.parse(text);
  } catch {
    throw new NoteInputError("request body must contain valid JSON");
  }
}

function etag(revision: number): Record<string, string> {
  return { ETag: `"${revision}"` };
}

function parseIfMatch(request: Request): bigint {
  const value = request.headers.get("if-match");
  if (value === null) throw new Error("missing If-Match");
  if (!/^"[1-9]\d*"$/.test(value)) throw new NoteInputError("If-Match must be a quoted positive decimal revision");
  return BigInt(value.slice(1, -1));
}

function routeFor(pathname: string): { kind: "collection" | "item" | "restore" | "unknown"; id?: string } {
  if (pathname === "/notes") return { kind: "collection" };
  const match = pathname.match(/^\/notes\/([^/]+)(\/restore)?$/);
  if (!match) return { kind: "unknown" };
  try {
    const id = decodeURIComponent(match[1]);
    return match[2] ? { kind: "restore", id } : { kind: "item", id };
  } catch {
    return { kind: "unknown" };
  }
}

function parseIntegerQuery(value: string, name: string, minimum: number, maximum?: number): number {
  if (!/^\d+$/.test(value)) throw new NoteInputError(`${name} must be decimal digits`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || (maximum !== undefined && number > maximum)) {
    throw new NoteInputError(`${name} is out of range`);
  }
  return number;
}

function listQuery(url: URL): { q?: string; tag?: string; offset: number; limit: number } {
  const allowed = new Set(["q", "tag", "offset", "limit"]);
  const seen = new Set<string>();
  let q: string | undefined;
  let tag: string | undefined;
  let offset = 0;
  let limit = 20;
  for (const [key, value] of url.searchParams) {
    if (!allowed.has(key) || seen.has(key)) throw new NoteInputError("unknown or duplicate query parameter");
    seen.add(key);
    if (key === "q") q = value;
    if (key === "tag") tag = value;
    if (key === "offset") offset = parseIntegerQuery(value, key, 0);
    if (key === "limit") limit = parseIntegerQuery(value, key, 1, 50);
  }
  if (tag !== undefined && !/^[a-z0-9_-]{1,24}$/.test(tag)) throw new NoteInputError("tag is invalid");
  return { q, tag, offset, limit };
}

function statusFor(error: unknown): Response {
  if (error instanceof NoteInputError) return errorResponse(400, "INVALID_INPUT", error.message);
  if (error instanceof NoteNotFoundError) return errorResponse(404, "NOT_FOUND", error.message);
  if (error instanceof NoteConflictError) return errorResponse(409, "CONFLICT", error.message);
  if (error instanceof NotePreconditionError) return errorResponse(412, "PRECONDITION_FAILED", error.message);
  if (error instanceof NoteStorageError) return errorResponse(500, "STORAGE_ERROR", error.message);
  if (error instanceof Error && error.message === "missing If-Match") {
    return errorResponse(428, "PRECONDITION_REQUIRED", "If-Match is required");
  }
  return errorResponse(500, "STORAGE_ERROR", "unexpected storage failure");
}

export async function startServer({ dataFile, port }: StartOptions): Promise<{ url: string; stop: () => Promise<void> }> {
  if (typeof dataFile !== "string" || dataFile.length === 0 || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("invalid server options");
  }
  const store = new NoteStore(dataFile);
  await store.init();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const route = routeFor(url.pathname);
      if (route.kind === "unknown") return errorResponse(404, "NOT_FOUND", "route not found");

      const allowedMethods = route.kind === "collection" ? ["GET", "POST"] : route.kind === "item" ? ["GET", "PATCH", "DELETE"] : ["POST"];
      if (!allowedMethods.includes(request.method)) return errorResponse(405, "METHOD_NOT_ALLOWED", "method is not allowed for this route");

      try {
        if (route.kind === "collection" && request.method === "GET") {
          const query = listQuery(url);
          const items = (await store.list())
            .filter((note) => query.q === undefined || note.title.toLowerCase().includes(query.q.toLowerCase()) || note.body.toLowerCase().includes(query.q.toLowerCase()))
            .filter((note) => query.tag === undefined || note.tags.includes(query.tag!))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          return jsonResponse(200, { items: items.slice(query.offset, query.offset + query.limit), total: items.length });
        }

        if (route.kind === "collection" && request.method === "POST") {
          if (!isJsonContentType(request)) return errorResponse(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
          const note = await store.create(await readJson(request));
          return jsonResponse(201, note, etag(note.revision));
        }

        if (route.kind === "item" && request.method === "GET") {
          const note = await store.get(route.id!);
          if (!note) return errorResponse(404, "NOT_FOUND", "note not found");
          return jsonResponse(200, note, etag(note.revision));
        }

        const expected = parseIfMatch(request);
        if (route.kind === "item" && request.method === "PATCH") {
          if (!isJsonContentType(request)) return errorResponse(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
          const note = await store.patch(route.id!, await readJson(request), expected);
          return jsonResponse(200, note, etag(note.revision));
        }
        if (route.kind === "item" && request.method === "DELETE") {
          const note = await store.remove(route.id!, expected);
          return jsonResponse(200, note, etag(note.revision));
        }
        const note = await store.restore(route.id!, expected);
        return jsonResponse(200, note, etag(note.revision));
      } catch (error) {
        return statusFor(error);
      }
    },
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await server.stop();
    await store.drain();
  };
  return { url: `http://127.0.0.1:${server.port}`, stop };
}
