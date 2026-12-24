---
"bponder": patch
---

Improved HTTP polling during live indexing to request block headers without full transactions (`eth_getBlockByNumber` with `false`) and prevent overlapping poll requests when RPC latency exceeds `pollingInterval`.

Improved transaction receipt fetching to use individual `eth_getTransactionReceipt` calls when fewer than 4 receipts are needed in a block, avoiding high-CU `eth_getBlockReceipts` calls for sparse blocks.

Added an optional `rpcBatch` chain option in `ponder.config.ts` to enable windowed JSON-RPC HTTP request batching for lightweight methods with automatic fallback when an RPC provider does not support batch arrays.
