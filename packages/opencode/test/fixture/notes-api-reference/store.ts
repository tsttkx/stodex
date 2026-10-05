import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface Note {
  id: string;
  title: string;
  body: string;
  tags: string[];
  revision: number;
  deleted: boolean;
}

export class NoteInputError extends Error {}
export class NoteNotFoundError extends Error {}
export class NoteConflictError extends Error {}
export class NotePreconditionError extends Error {}
export class NoteStorageError extends Error {}

const TAG_RE = /^[a-z0-9_-]{1,24}$/;
const MAX_SAFE_REVISION = BigInt(Number.MAX_SAFE_INTEGER);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === allowed.length && keys.every((key, i) => key === [...allowed].sort()[i]);
}

function cloneNote(note: Note): Note {
  return { ...note, tags: [...note.tags] };
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string") throw new NoteInputError("title must be a string");
  const title = value.trim();
  if (title.length < 1 || title.length > 120) throw new NoteInputError("title must contain 1 to 120 characters");
  return title;
}

function validateBody(value: unknown): string {
  if (typeof value !== "string" || value.length > 10000) {
    throw new NoteInputError("body must be a string of at most 10000 characters");
  }
  return value;
}

function validateTags(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string")) {
    throw new NoteInputError("tags must be an array of strings");
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const tag = raw.trim().toLowerCase();
    if (!TAG_RE.test(tag)) throw new NoteInputError("tags contain an invalid value");
    if (!seen.has(tag)) {
      seen.add(tag);
      normalized.push(tag);
    }
  }
  if (normalized.length > 10) throw new NoteInputError("at most 10 unique tags are allowed");
  return normalized;
}

function validateId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("invalid stored id");
  return value;
}

function validateStoredNote(value: unknown): Note {
  if (!isRecord(value) || !exactKeys(value, ["id", "title", "body", "tags", "revision", "deleted"])) {
    throw new Error("invalid stored note shape");
  }
  const id = validateId(value.id);
  const title = validateTitle(value.title);
  const body = validateBody(value.body);
  const tags = validateTags(value.tags);
  if (value.title !== title || value.body !== body || JSON.stringify(value.tags) !== JSON.stringify(tags)) {
    throw new Error("stored note is not normalized");
  }
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) throw new Error("invalid stored revision");
  if (typeof value.deleted !== "boolean") throw new Error("invalid stored deleted flag");
  return { id, title, body, tags, revision: value.revision as number, deleted: value.deleted };
}

export type CreateInput = { title?: unknown; body?: unknown; tags?: unknown };
export type PatchInput = { title?: unknown; body?: unknown; tags?: unknown };

function validateInputObject(value: unknown, allowed: string[], requireOne: boolean): Record<string, unknown> {
  if (!isRecord(value)) throw new NoteInputError("request body must be an object");
  if (!Object.keys(value).every((key) => allowed.includes(key))) throw new NoteInputError("unknown request field");
  if (requireOne && Object.keys(value).length === 0) throw new NoteInputError("at least one field is required");
  return value;
}

export function normalizeCreateInput(value: unknown): { title: string; body: string; tags: string[] } {
  const input = validateInputObject(value, ["title", "body", "tags"], false);
  if (!("title" in input)) throw new NoteInputError("title is required");
  return {
    title: validateTitle(input.title),
    body: "body" in input ? validateBody(input.body) : "",
    tags: "tags" in input ? validateTags(input.tags) : [],
  };
}

export function normalizePatchInput(value: unknown): Partial<{ title: string; body: string; tags: string[] }> {
  const input = validateInputObject(value, ["title", "body", "tags"], true);
  const result: Partial<{ title: string; body: string; tags: string[] }> = {};
  if ("title" in input) result.title = validateTitle(input.title);
  if ("body" in input) result.body = validateBody(input.body);
  if ("tags" in input) result.tags = validateTags(input.tags);
  return result;
}

function expectedRevisionMatches(actual: number, expected: bigint): boolean {
  if (expected > MAX_SAFE_REVISION) return false;
  return BigInt(actual) === expected;
}

export class NoteStore {
  private notes = new Map<string, Note>();
  private tail: Promise<unknown> = Promise.resolve();
  private initialized = false;

  constructor(public readonly dataFile: string) {}

  async init(): Promise<void> {
    if (this.initialized) return;
    let text: string;
    try {
      text = await readFile(this.dataFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.initialized = true;
        return;
      }
      throw new NoteStorageError("unable to read notes storage");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new NoteStorageError("notes storage contains malformed JSON");
    }
    if (!isRecord(parsed) || !exactKeys(parsed, ["version", "notes"]) || parsed.version !== 1 || !Array.isArray(parsed.notes)) {
      throw new NoteStorageError("notes storage has an invalid format");
    }
    const loaded = new Map<string, Note>();
    try {
      for (const raw of parsed.notes) {
        const note = validateStoredNote(raw);
        if (loaded.has(note.id)) throw new Error("duplicate id");
        loaded.set(note.id, note);
      }
    } catch {
      throw new NoteStorageError("notes storage contains an invalid note");
    }
    this.notes = loaded;
    this.initialized = true;
  }

  private async enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async drain(): Promise<void> {
    await this.tail;
  }

  private async persist(notes: Map<string, Note>): Promise<void> {
    const parent = dirname(this.dataFile);
    const temp = `${this.dataFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await mkdir(parent, { recursive: true });
      const payload = JSON.stringify({ version: 1, notes: [...notes.values()].map(cloneNote) });
      await writeFile(temp, payload, "utf8");
      await rename(temp, this.dataFile);
    } catch {
      try { await unlink(temp); } catch { /* best effort cleanup */ }
      throw new NoteStorageError("unable to persist notes storage");
    }
  }

  async create(input: unknown): Promise<Note> {
    return this.enqueue(async () => {
      const normalized = normalizeCreateInput(input);
      let id = crypto.randomUUID();
      while (this.notes.has(id)) id = crypto.randomUUID();
      const note: Note = { id, ...normalized, revision: 1, deleted: false };
      const next = new Map(this.notes);
      next.set(id, note);
      await this.persist(next);
      this.notes = next;
      return cloneNote(note);
    });
  }

  async get(id: string): Promise<Note | undefined> {
    return this.enqueue(() => {
      const note = this.notes.get(id);
      return note && !note.deleted ? cloneNote(note) : undefined;
    });
  }

  async list(): Promise<Note[]> {
    return this.enqueue(() => [...this.notes.values()].filter((note) => !note.deleted).map(cloneNote));
  }

  async patch(id: string, input: unknown, expected: bigint): Promise<Note> {
    return this.enqueue(async () => {
      const patch = normalizePatchInput(input);
      const current = this.notes.get(id);
      if (!current || current.deleted) throw new NoteNotFoundError("note not found");
      if (!expectedRevisionMatches(current.revision, expected)) throw new NotePreconditionError("revision does not match");
      const nextNote: Note = { ...current, ...patch, tags: patch.tags ? [...patch.tags] : [...current.tags], revision: current.revision + 1 };
      const next = new Map(this.notes);
      next.set(id, nextNote);
      await this.persist(next);
      this.notes = next;
      return cloneNote(nextNote);
    });
  }

  async remove(id: string, expected: bigint): Promise<Note> {
    return this.enqueue(async () => {
      const current = this.notes.get(id);
      if (!current || current.deleted) throw new NoteNotFoundError("note not found");
      if (!expectedRevisionMatches(current.revision, expected)) throw new NotePreconditionError("revision does not match");
      const nextNote = { ...current, revision: current.revision + 1, deleted: true };
      const next = new Map(this.notes);
      next.set(id, nextNote);
      await this.persist(next);
      this.notes = next;
      return cloneNote(nextNote);
    });
  }

  async restore(id: string, expected: bigint): Promise<Note> {
    return this.enqueue(async () => {
      const current = this.notes.get(id);
      if (!current) throw new NoteNotFoundError("note not found");
      if (!current.deleted) throw new NoteConflictError("note is already active");
      if (!expectedRevisionMatches(current.revision, expected)) throw new NotePreconditionError("revision does not match");
      const nextNote = { ...current, revision: current.revision + 1, deleted: false };
      const next = new Map(this.notes);
      next.set(id, nextNote);
      await this.persist(next);
      this.notes = next;
      return cloneNote(nextNote);
    });
  }
}
