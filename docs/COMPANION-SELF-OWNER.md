# Companion Self — owner-authenticated revision API + minimum UI (Gate1 P1-1)

This slice adds the trusted owner surface for `CompanionSelfStore` and
`CompanionActionCapabilityStore`. It is mounted only when the opt-in Companion V2 runtime is
enabled (`<dataDir>/companion-v2.json`, see `companion-v2-config.ts`). Without that local
config the service is not constructed and every self route answers `404 COMPANION_SELF_DISABLED`.
No production profile/config was changed by this slice.

## Routes (existing panel prefix, default `/superfish/api`)

All four routes live behind `requireOwner()` in the existing home/panel gateway and are checked by
`createPanelRequestHandler`'s peer gate before dispatch. Owner identity is derived from the
host-authenticated peer (`peer.principal.kind === "owner"`) — or the existing explicit
local-owner test seam — never from a body field. Desktop-presence / pairing bearer tokens are not
accepted here and cannot reach `CompanionSelfService`. Every response (including errors) is sent
by the existing envelope with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.

| Method | Path (under panel prefix) | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/companion/self` | — | `CompanionSelfSnapshot` |
| `POST` | `/companion/self/drafts` | `{ content, expectedHeadRevision, note? }` | `201 CompanionSelfRevision` (inert `draft`) |
| `POST` | `/companion/self/capabilities/issue` | `{ action, targetId, targetRevision, ttlSeconds? }` | `IssuedCompanionSelfCapability` (contains the one-time plaintext token) |
| `POST` | `/companion/self/capabilities/act` | `{ capabilityToken, action, targetId, targetRevision, note? }` | `CompanionSelfActResult` |

Unknown keys are rejected, including `actor`, `ownerId`, `activate` and any Constitution field.
There is no generic create/update/delete/Constitution endpoint and no direct activate/rollback
route. `POST /companion/self/drafts` always calls `createOwnerRevision({ activate: false })`.

### GET snapshot

`CompanionSelfSnapshot` contains only safe projections:

- `identity` (`id`, `createdAt`, `ownerId: "owner"`), `constitution` (`version`, `immutable: true`,
  the 7 built-in read-only `clauses`)
- `activeRevision` (full revision or `null`), `activeRevisionId`, `activeVersion`,
  `headRevision`, `effective` (`source: "active" | "safe_fallback"`, `content`, …)
- `revisions` (all revisions, newest first), `pendingDrafts`, `pendingProposals`
- `capabilities` (static list of the four allowed action names), `fieldLimits`

It never includes capability tokens, token hashes, action-store rows, raw DB rows or audit rows.

### Two-step owner gesture flow

1. **Create an inert draft** — the owner edits only the four fields (`expression`,
   `personality`, `workPrinciples`, `relationshipBoundaries`) and calls `drafts` with the
   `expectedHeadRevision` observed in the snapshot. The store still enforces field lengths,
   total length and rejects control/override characters and unknown content keys. Nothing becomes
   active.
2. **Issue a short-lived capability** — call `capabilities/issue` with one of the existing closed
   whitelist actions and the observed target revision. `targetRevision` is:
   - `revision.version` (row optimistic version) for `self_revision.activate` (owner `draft`),
     `self_revision.propose_approve` and `self_revision.reject` (Companion `proposed`);
   - current `headRevision` for `self_revision.rollback` (target must be `retired`).
   The server verifies action/state/expected value and issues via `CompanionActionCapabilityStore`
   with default TTL 120s (allowed 1–300s). The response returns `token` exactly once plus
   `action` and `target: { kind: "self_revision", id, revision }`. `target.revision` is an opaque
   **binding revision** (`sr1.<status>.<rowVersion>.<head>.<activeDigest>`) that also binds the
   current head and active state, so a token cannot apply after another revision/active change.
   Only its SHA-256 is stored; it is never put in a URL, log, snapshot or error body.
3. **Consume then apply** — call `capabilities/act` with the token and the exact
   `action/targetId/targetRevision` returned by issue. `CompanionActionCapabilityStore.consume`
   is the atomic single-use gate (wrong action/id/revision, expired, revoked, replay and foreign
   owner all fail with zero SelfStore change; failed consumes leave the capability unconsumed).
   Only after a successful consume does the service re-read the current binding and call
   `CompanionSelfStore.activate`, `reviewProposal(approve|reject)` or `rollback` as the fixed
   actor `{ kind: "owner", id: "owner" }`. Store CAS values come from the freshly read state.
   If the state changed after consume or the store rejects, the capability stays spent and the
   revision is unchanged. The owner must confirm again.

The service does not create Companion proposals on her behalf. Pending `proposed` rows are
produced by the companion-model path (`proposeCompanionRevision`) and can only be approved or
rejected by the owner through the capability flow. No migration or action whitelist change was
needed: the existing four `self_revision.*` actions are reused unchanged.

### Error mapping (fixed safe messages, no raw storage text)

| Codes | HTTP |
| --- | --- |
| `SELF_INVALID`, `CAPABILITY_INVALID` | 400 |
| `SELF_FORBIDDEN`, `CAPABILITY_FORBIDDEN`, `CAPABILITY_NOT_FOUND`, `CAPABILITY_ACTION_MISMATCH`, `CAPABILITY_TARGET_MISMATCH`, `OWNER_REQUIRED` | 403 |
| `SELF_NOT_FOUND`, `COMPANION_SELF_DISABLED` | 404 |
| `SELF_CONFLICT`, `CAPABILITY_CONFLICT` | 409 |
| `CAPABILITY_EXPIRED`, `CAPABILITY_REVOKED`, `CAPABILITY_ALREADY_USED` | 410 |
| storage/internal | 500 |

## Minimum UI

- `src/client/companion/Self.tsx` (with `self-client.ts`, `self-styles.ts`) is a modal opened from
  the Home companion toolbar button **「她的自我」** (`src/client/companion/Home.tsx`).
- It displays the 7 Constitution clauses read-only, the active self or neutral safe fallback,
  version/source/owner binding, an edit form for the four fields, saved drafts, pending Companion
  proposals (approve/reject), and full version history with rollback on retired revisions.
- Save draft → inline confirmation bar → confirm mints a capability, immediately consumes it for
  the exact returned binding, then reloads the snapshot. The token exists only in local variables
  inside that click handler: it is not rendered, put into React state/localStorage or logged.
- Errors are shown from the server's fixed safe message; no raw exception text is rendered.
- Disabled runtime shows the safe error with a retry button. No live GUI was launched in this
  slice; the client bundle is built and typechecked. No React DOM test was added for this modal.

## Wiring

- `src/app/companion-self-service.ts`: `CompanionSelfService` (fixed owner `"owner"`, verifies
  both stores are bound to the same owner, snapshot/draft/issue/act, error map).
- `src/host/routes/companion-self-routes.ts`: owner-gated routes, registered before home routes
  in `panel-routes.ts`; `PanelRouteDeps.companionSelf` is optional.
- `src/host/index.ts`: when and only when `companionV2Config.enabled` succeeds, constructs
  `CompanionActionCapabilityStore` + `CompanionSelfService` over the same `controlDb` and exposes
  it as optional `SuperfishRuntimeHandle.companionSelf`; otherwise the dep is absent → 404.
- `src/storage/companion-self-store.ts`: added read-only `getHeadRevision()`.
  `src/storage/companion-action-store.ts`: added read-only `getOwnerId()`.

## Verification

- `tests/companion-self-service-routes.test.ts`: 28 tests on real temporary SQLite files, fake
  owner route context and the real panel handler/peer gate; covers safe snapshot, inert draft,
  content limits, TTL/binding mismatch, expired/replay/foreign-owner, state-sensitive binding,
  concurrent consume, proposal approve/reject, rollback history, error mapping/no-store/no token
  leak, pet/bearer denial, default-off 404 and enabled runtime wiring.
- Existing companion self/action/host-route tests remain the regression set.
