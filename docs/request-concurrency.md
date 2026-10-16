# Credential concurrency admission

## Review record (2026-10-16)

Three design reviews were completed before opening `key-concurrency`, based on
`698f584e18ca6b1fa03999f16fc6d3678a565797`.

1. **Request paths and lifetime.** V2 calls `LLMClient` directly and bypasses the
   legacy model capacity service. Model/provider names split credentials that
   share an upstream allowance. HTTP status retries nested inside stream retries
   obscure the actual attempt lifetime. Admit at the decoded transport attempt;
   use the prepared URL and resolved auth, keep the permit through stream cleanup,
   and let the decoded retry boundary own the shared retry budget.
2. **Learning and ownership.** Generic overload is not proof of a key's concurrency
   ceiling. Idle time is not proof of additional capacity. Multiple errors from
   one overlap must not repeatedly reduce the limit. Expired heartbeats cannot
   justify stealing a live owner's request. Persist learning separately, require
   queued real work and successful overlap for growth, classify explicit concurrency
   errors, and reclaim only confirmed dead processes after a drain interval.
3. **Dependencies, verification and rollback.** A blanket foreground/background
   exclusion can block required summaries or child work. Use queue priority with
   ageing; promote forced summaries through local Effect context while preserving
   their query source, cache identity, model and effort. Test full streaming
   transport, cancellation, shared retry budget, real independent processes and
   production layer wiring. Keep existing permission edits outside the commit.

## Runtime behavior

V2's global `LLMClient` uses a host-owned admission service. `generate` and `stream`
share this boundary, including foreground turns, child turns, memory extraction,
compaction and classifiers that use this client. Native legacy calls through that
client also participate. The separate legacy AI SDK execution path retains its
existing `ModelCapacity`; it is not migrated by this change.

The pool identity is a SHA-256 digest of normalized service URL and resolved
credentials. OpenAI Chat, Responses and Messages endpoint suffixes and WebSocket
scheme differences do not split a pool. Model names and provider aliases do not
participate. Different keys remain independent. Credentials and request contents
are never written to the capacity database.

Unknown pools start at one. With a real queue, at least `max(3, current capacity)`
successful saturated attempts permit growth by `max(1, ceil(capacity / 4))`, up to
256 automatically. Only actually observed overlapping successes verify a level.
No synthetic/billable test requests are sent. Cached learning expires after 24
hours without activity. Configured maxima can exceed the automatic ceiling.

An explicit concurrency error reduces the current allowance using observed
overlap, once per loss epoch; a success probe does not hide late failures from
earlier overlapping attempts. Another probe waits 1, 2, 4, 8, 16, then at most 30
minutes after consecutive concurrency failures. Rate errors share their cooldown
without reducing the allowance. Generic server overload does not change it.
Existing retry counts, Retry-After handling and the prohibition on replay after
useful output remain in force. Waiting for local admission consumes no retry.

Foreground and dependent work always precede queued maintenance, regardless of
waiting time. When the same credential is saturated, running maintenance observes
foreground demand through the shared store and cooperatively yields. Only enough
maintenance requests to serve that demand yield, newest first. Spare capacity and
different credentials continue independently. Forced memory summaries inherit
foreground priority and are not preempted. Maintenance runs when foreground demand
subsides; the existing coalescing and extraction lock remain in use.

Preemptible maintenance buffers one provider turn before publishing its events.
On yield, it discards that unpublished response, closes the transport, releases its
permit with the existing one-second cancellation drain, and requeues. A fresh
decoder reads the resumed attempt. Local tool calls from the discarded response
never execute. Completed responses release their permit before publishing tools,
so tool-dependent provider work cannot deadlock on that permit. Foreground streams
remain incremental. Actual provider failures retain useful-output retry protection;
local yields do not consume the provider error retry budget or change capacity.

SQLite transactions coordinate processes sharing the same Stodex state directory.
Waiting clients do not hold a provider permit or a database transaction while
sleeping. A live process keeps its reservation even if it stops heartbeating.
Confirmed dead running owners reserve a further 15 seconds before reclamation;
normal stream cancellation applies a one-second shared cooldown after cleanup.

## Optional overrides

No configuration is required for automatic learning. An explicit ceiling or a
shared account group can be supplied through the existing model API settings:

```json
{
  "providers": {
    "codemao": {
      "models": {
        "gpt-6.1-sol": {
          "api": {
            "type": "aisdk",
            "package": "@ai-sdk/openai",
            "settings": { "concurrency": { "max": 1 } }
          }
        }
      }
    }
  }
}
```

Keep the model's existing API type and package. Apply the same ceiling to every
configured model/alias using that key; conflicting simultaneous ceilings use the
smallest. Removing the override returns subsequent requests to automatic learning.
`group` explicitly combines credentials for an account on the same host. Settings
are local admission metadata and never become provider JSON or HTTP headers.
No configuration file containing a user's key is changed or committed here.

## Boundaries and rollback

This controls participating Stodex processes on this machine, not Codex, other
applications, other devices, or an upstream account shared externally. Automatic
discovery can encounter a real rejection when testing a higher allowance. Local
cancellation cannot prove the upstream has already released its slot.

The store is `<Stodex state directory>/request-capacity-v1.sqlite`; this is separate
from session/history databases. Uncertain process liveness is conservative. A
reused PID can temporarily keep an old reservation until that process exits;
we do not use a timer to silently overbook a live process. Authentication schemes
with rotating credentials may need an explicit account group.

Rollback is `git revert <this change's commit>`. The independent learning database
is ignored by the old code and may be left in place. No session schema migration,
permission change, model change or effort reduction is part of this change.

## Foreground admission correction (2026-10-16)

The original implementation was too conservative about running maintenance and too
permissive about ageing queued maintenance. A live `/new` request spent at least
73.6 seconds in local admission while old-session maintenance held capacity; aged
background requests then preceded the new foreground request. The first provider
event arrived within three seconds of admission. Starting a new session does not
terminate old-session maintenance.

The correction is isolated on `foreground-admission`, based on
`f40596e090e1c1d8932ade29ea1c98a8c041afad`. Three focused reviews covered:

1. Queue ordering and cross-process ownership: remove foreground/background ageing
   inversion; request cooperative cancellation without deleting a live reservation
   or increasing the provider allowance to bypass a capacity-one key.
2. Stream and tool safety: keep partial maintenance responses unpublished, close
   the transport before release, recreate decoder state on resumption, and release
   before publishing completed tools that may need their own provider request.
3. Cancellation and compatibility: queued cancellation removes ownership, required
   summaries remain foreground, spare/high capacity and independent credentials
   remain concurrent, and provider error retries keep their existing budget.

All participating Stodex hosts must restart to load the correction; `/new` alone
does not update already running hosts. A cancelled upstream request may still take
time to drain remotely, so the existing concurrency-error cooldown remains needed.
Restarting unpublished maintenance can incur additional provider work; sustained
foreground demand intentionally defers maintenance. No database migration is used.
Revert the correction commit to restore the preceding implementation.

Correction validation:

- LLM package: 546 passed, 30 skipped, no failures. The admission tests include
  cancellation while requeued, unpublished tool discard, release before tool
  publication, and useful-output protection under the real retry wrapper.
- Core capacity tests: 15 passed, no failures, including an independent-process
  HTTP reproduction using the production application layer. The old process's
  stalled response closes before the new foreground HTTP request starts, actual
  peak concurrency remains one, and maintenance resumes with exactly one published
  tool call. An explicit saturation barrier checks high-capacity throughput without
  depending on machine scheduling speed.
- Eight adjacent memory, compaction, model and tool-event test files: 113 passed,
  no failures. No live CodeMao request was used; remote cancellation latency remains
  provider-dependent.
- Core, LLM and Stodex package typechecks pass. Targeted lint reports zero errors
  and five existing generic type-assertion warnings in the route client.

## Original capacity change validation

- LLM package: 542 passed, 30 skipped, no failures, including HTTP/SSE retries,
  shared budgets, useful-output replay prevention and active-stream cancellation.
- Core regression selection: 448 passed and one existing failure across 10 files.
  `restores read and skill tool context after compaction and durable replay` expects
  a post-compaction estimate of 1395 but receives 5485. The same failure and values
  were reproduced with every tracked change from this task removed, while keeping
  the user's prior edits; then reproduced again after restoring this change.
- All 14 new capacity/admission tests pass. They exercise credential identity, saturation-driven
  growth, late failure feedback, cooldown/recovery, priorities, cancellation,
  persistence, expiry, independent live/dead processes, and the production V2
  layer against a real local streaming HTTP server.
- `bun typecheck` passes in Core, LLM and Stodex. The Node SQLite adapter was also exercised
  directly under Node 24. No live provider key or paid request was used.
