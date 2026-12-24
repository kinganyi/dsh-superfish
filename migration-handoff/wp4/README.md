# WP4 handoff — P0-09 lease fencing epoch draft

Files:
- `lease-fencing-epoch.sql.draft` — additive draft DDL for the control DB. Not picked up by the
  migration runner (the runner only loads `^\d+_.+\.sql$`); WP4 integration should assign the next
  official control migration number after `0024_v39_avatar_phase1b.sql` and re-run the official
  migration tests.

Columns / table added:
- `sf_avatar_endpoints.fencing_epoch` (NOT NULL DEFAULT 0, backfilled from `fencing_token`).
- `sf_avatar_fence_sequence` (`name`, `value`, `updated_at`) seeded with `('global', MAX(fencing_epoch))`.
- `sf_avatar_jobs.fencing_epoch` (backfilled from the endpoint epoch).
- `sf_avatar_jobs.review_state` (`indeterminate_review` | `abandoned_quarantined`) and
  `sf_avatar_jobs.review_entered_at`.

Runtime note:
- `AvatarService.ensureLeaseFenceSchema()` applies the same idempotent additive DDL lazily so the
  service keeps working on control DBs that only ran the shipped migrations (test sandboxes and
  hosts before WP4 applies this draft). Once the official migration is present the lazy path is a
  no-op.
- The review state keeps the original terminal `status = 'indeterminate'` value (the shipped CHECK
  constraint is not rebuilt); active-slot counts and `listActiveJobsForRuntime` therefore exclude
  review jobs immediately.
