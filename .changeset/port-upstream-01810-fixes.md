---
"bponder": patch
---

Fixed a bug that caused Postgres backend memory to grow during live indexing by reusing the `live_query_tables` temp table across realtime blocks and narrowing live query notify triggers to `UPDATE OF latest_checkpoint`.

Fixed a bug that caused a `bponder start` or `bponder dev` process that exited with `Failed to acquire lock on schema` to release the lock held by the running app across PGlite, Bun.SQL, and node-postgres drivers.

Fixed a bug that caused live indexing to treat a stale `latest` block, such as one returned by a lagging or load-balanced RPC, as a reorg, reverting and reprocessing blocks that were still canonical.

Fixed a bug that caused the `ponder_realtime_reorg_total` metric to never report reorgs.

Fixed a crash with `Maximum call stack size exceeded` when merging large event batches during `ordering: "omnichain"` indexing.
