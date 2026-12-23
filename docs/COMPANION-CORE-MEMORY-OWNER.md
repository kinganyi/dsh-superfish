# Companion Core Memory — owner-authenticated API + minimum UI (Phase2 P2)

This slice adds the trusted owner surface for the existing `CompanionCoreMemoryStore`. It is
mounted only when the opt-in Companion V2 runtime is enabled (`<dataDir>/companion-v2.json`).
Without that local config the service is not constructed and every core-memory route answers
`404 COMPANION_CORE_MEMORY_DISABLED`. No new migration, no production profile and no model call
are part of this slice.

## Routes (existing panel prefix, default `/superfish/api`)

All routes are behind `requireOwner()` and the existing panel peer gate. Owner identity comes only
from the authenticated host peer (`peer.principal.kind === "owner"`) or the explicit local-owner
test seam — never from a body field. Desktop-presence / pairing bearer tokens are not accepted.
Every response (including errors) is sent by the existing envelope with `Cache-Control: no-store`
and `X-Content-Type-Options: nosniff`.

| Method | Path (under panel prefix) | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/companion/core-memory?limit=&offset=` | — | `CompanionCoreMemorySnapshot` |
| `POST` | `/companion/core-memory/owner/create` | `{ category, text, sourceRefs? }` | `201 CompanionCoreMemoryEntryView` (active) |
| `POST` | `/companion/core-memory/owner/replace` | `{ supersedesId, category, text, sourceRefs? }` | `201` new active entry (old retired) |
| `POST` | `/companion/core-memory/owner/retire` | `{ id, note? }` | retired entry |
| `POST` | `/companion/core-memory/capabilities/issue` | `{ action, targetId, targetRevision, ttlSeconds?, supersedesId? }` | `IssuedCompanionCoreMemoryCapability` (one-time token) |
| `POST` | `/companion/core-memory/capabilities/act` | `{ capabilityToken, action, targetId, targetRevision, supersedesId?, note? }` | `CompanionCoreMemoryActResult` |

Owner routes reject unknown keys. Forged authority fields (`actor`, `role`, `ownerId`,
`approvedBy`, `authorKind`, `proposedBy`, `status`, `version`, `id` on create/replace, timestamps,
`now`, `decisionNote`) are rejected with `403 CORE_MEMORY_FORBIDDEN`; other unknown keys or
non-object bodies give `400 CORE_MEMORY_INVALID`; both write nothing. All text/category/sourceRef
canonicalisation and quota checks remain store-authoritative (500 code points per entry, 32 active
entries, 6000 active characters, 16 pending proposals, 8 source refs of 160 characters).

### GET snapshot

- `active`: active rows only, deterministic store order (category, createdAt, id) — the only rows
  that `effectiveForContext()` returns to the context adapter.
- `pending`: `proposed` companion_model rows only; never mixed into `active`.
- `history`: terminal rows only (`retired`, `rejected`, `withdrawn`), newest first, paginated by
  `limit` (default 50, 1..100) and `offset` (0..1000000); invalid/unknown/duplicate query params
  give `400 CORE_MEMORY_INVALID`. `historyPage` gives `{limit, offset, total, hasMore}`.
- `limits`: numeric store limits plus `used.{activeEntries, activeChars, pendingProposals}` and
  `maxHistoryPageSize`.
- `binding`: `{ownerId: "owner", companionId, boundAt}`.
- Entries are an explicit safe projection (`id, category, text, sourceRefs, authorKind, proposedBy,
  approvedBy, status, version, supersedesId, decisionNote, createdAt, updatedAt, activatedAt,
  retiredAt`) — no `ownerId` per entry and no token/hash/audit columns.

### Owner lifecycle

- **create** is a direct trusted owner gesture: always active, `authorKind="owner"`,
  `proposedBy=approvedBy="owner"`, version 1. Duplicate active text is rejected by the store.
- **replace** is atomic edit: `supersedesId` must name an active owned row; the old row is retired
  (version+1, `retiredAt` set, retained as history), and the new active row carries
  `supersedesId=old.id`. A retired/missing/foreign target conflicts or is not found; nothing is
  written on failure, and a failed quota check rolls the retirement back with the transaction.
- **retire** is active → retired with optional `note` stored as `decisionNote`. A repeated retire
  conflicts (`409 CORE_MEMORY_CONFLICT`) and does not change the row version; pending proposals and
  missing ids are rejected. Terminal rows are never revived or deleted.

### Proposal review via one-time capabilities (existing whitelist, no migration)

`action` is restricted to `proposal.confirm` (approve) and `proposal.dismiss` (reject) from the
existing closed `CompanionActionCapabilityStore` whitelist; `target.kind` is `proposal` and
`target.id` is the core-memory proposal id. This service never accepts `self_revision.*` or any
generic action, and does not create proposals on the companion's behalf.

1. **issue** — request `targetRevision` is the observed pending `row.version`. The service checks
   the row is a pending `companion_model` proposal at that version; for `proposal.confirm` an
   optional `supersedesId` must name a current active row. It mints a capability (default TTL
   120s, allowed 1..300s) whose stored revision is an opaque state digest
   `cm1.<status>.<version>.<activeSetDigest>.<supersedeDigest>`. The response returns the token
   once and `target: { kind: "proposal", id, revision: <digest> }`.
2. **act** — send the token and exact `action/targetId/targetRevision` returned by issue, plus
   `supersedesId` when (and only when) it was part of the issued confirmation, and optional
   `note` for `proposal.dismiss` (stored as `decisionNote`; notes on confirm are rejected).
   `consume` is the atomic single-use gate; failed binds (wrong action/id/revision, unknown or
   tampered token, expired/revoked/already-used) change nothing. Only after a successful consume
   does the service re-read the row, compare the current state digest with the consumed binding,
   and call `approveProposal` / `rejectProposal` with the fresh `expectedVersion`. Approve may
   atomically retire the chosen active row and activate the proposal **with its original text
   unchanged**; there is no approve-with-edits path. If state changed after consume or the store
   rejects, the capability stays spent and the memory is unchanged; the owner must confirm again.
   The token is never returned from act, listed, or put into errors.

### Error mapping (fixed content-free messages)

| Codes | HTTP |
| --- | --- |
| `CORE_MEMORY_INVALID`, `CAPABILITY_INVALID` | 400 |
| `CORE_MEMORY_FORBIDDEN`, `CAPABILITY_FORBIDDEN`, `CAPABILITY_NOT_FOUND`, `CAPABILITY_ACTION_MISMATCH`, `CAPABILITY_TARGET_MISMATCH`, `OWNER_REQUIRED` | 403 |
| `CORE_MEMORY_NOT_FOUND`, `COMPANION_CORE_MEMORY_DISABLED` | 404 |
| `CORE_MEMORY_CONFLICT`, `CORE_MEMORY_QUOTA_EXCEEDED`, `CAPABILITY_CONFLICT` | 409 |
| `CAPABILITY_EXPIRED`, `CAPABILITY_REVOKED`, `CAPABILITY_ALREADY_USED` | 410 |
| storage / unexpected | 500 `COMPANION_CORE_MEMORY_ERROR` |

Error bodies contain only `{code, message}` from `companionCoreMemoryErrorMessage`; submitted
text, tokens, hashes, SQL and raw store messages are never echoed.

## Minimum UI

- `src/client/companion/CoreMemory.tsx` (+ `core-memory-client.ts`, `core-memory-styles.ts`) is a
  modal opened from the Home companion toolbar button **「核心记忆」** next to 「她的自我」.
  The existing `.sf-hm-tools` wraps (`flex-wrap: wrap`), so the fifth button remains discoverable
  and clickable on narrow widths.
- Sections: usage/binding; **当前生效** (five categories, text, source refs, approval/version/time;
  edit-as-replace and retire with an inline confirmation bar); add form (category select, text
  ≤500 with code-point counter, optional source refs one per line); **她提议的核心记忆** (pending
  only, clearly marked 尚未生效; approve optionally replacing one chosen active entry, or reject;
  no editing of the proposal text); **历史版本（只读）** with pager and decision notes.
- Approve/reject first show an inline `alertdialog`; clicking confirm mints a capability and
  immediately consumes it with the returned binding, then reloads. The token lives only in a local
  variable inside that handler — never in React state, the DOM, storage or logs.
- No episodic/FTS/forget UI is added.

## Wiring

- `src/app/companion-core-memory-service.ts`: `CompanionCoreMemoryService` (fixed owner `"owner"`,
  verifies both stores share the owner; snapshot, create/replace/retire, issue/act, error map).
- `src/host/routes/companion-core-memory-routes.ts`: owner-gated routes registered before home
  routes in `panel-routes.ts`; `PanelRouteDeps.companionCoreMemoryService` is optional and absent
  unless the V2 runtime enabled.
- `src/host/index.ts`: constructs the service only inside the enabled V2 block over the existing
  `coreMemoryStore` and `actionStore`; exposes `SuperfishRuntimeHandle.companionCoreMemoryService`
  (the store handle `companionCoreMemory` is unchanged).
- `src/storage/companion-core-memory-store.ts`: additive read-only `listTerminalPage()` used for
  terminal-only history pagination/total; no schema/migration change.

## Verification

- `tests/companion-core-memory-owner-routes.test.ts`: 25 tests on real temporary SQLite files,
  real panel handler + fake owner/pet/bearer peers, fake route context and default-off/opt-in host
  runtime; covers empty/non-empty GET, pagination/param validation, create/replace/retire and
  forged fields, quotas, text/category/refs validation, approve/reject with replacement, replay,
  expiry, revocation, wrong/expired/state-stale bindings, zero-write auth denials, disabled 404,
  token/hash/SQL non-leakage and `effectiveForContext()` cross-check.
- `tests/companion-core-memory-ui.test.ts`: 4 jsdom tests for the modal (section separation,
  create→replace→retire calls, approve/reject issue→act calls and token never rendered).
- Regression set: `companion-core-memory.test.ts`, `companion-core-memory-context-integration.test.ts`,
  `companion-core-memory-host-wiring.test.ts`, `companion-self-service-routes.test.ts`,
  `companion-action-capability.test.ts`, `companion-self-revision.test.ts`.
