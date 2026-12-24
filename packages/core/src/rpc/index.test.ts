import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { context, setupAnvil, setupCommon } from "@/_test/setup.js";
import { simulateBlock } from "@/_test/simulate.js";
import { getChain } from "@/_test/utils.js";
import { createRpc, sanitizeLogTopics } from "./index.js";

beforeEach(setupCommon);
beforeEach(setupAnvil);

test("createRpc()", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  await rpc.request({ method: "eth_blockNumber" });
});

test("createRpc() handles rate limiting", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "Content-Type": "application/json" },
    }),
  );

  await rpc.request({ method: "eth_blockNumber" });
});

test("createRpc() retry BlockNotFoundError", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  await simulateBlock();

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ jsonrpc: "2.0", result: null, id: 1 })),
  );

  const block = await rpc.request(
    { method: "eth_getBlockByNumber", params: ["0x1", true] },
    {
      retryNullBlockRequest: true,
    },
  );

  expect(block).not.toBeNull();
});

test("https://github.com/ponder-sh/ponder/pull/2143", async () => {
  const chain = getChain();
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  let now = Date.now();
  const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  onTestFinished(() => {
    dateSpy.mockRestore();
  });

  for (let i = 0; i < 10; i++) {
    for (let j = 0; j < 20; j++) {
      await rpc.request({ method: "eth_blockNumber" });
    }
    now += 1000;
  }

  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      statusText: "Too Many Requests",
      headers: { "Content-Type": "application/json" },
    }),
  );

  await rpc.request({ method: "eth_blockNumber" });
});

const topic0 =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as const;
const topic1 =
  "0x1111111111111111111111111111111111111111111111111111111111111111" as const;

test("sanitizeLogTopics removes trailing null values", () => {
  expect(sanitizeLogTopics([topic0, topic1, null, null])).toStrictEqual([
    topic0,
    topic1,
  ]);
});

test("sanitizeLogTopics preserves null wildcards before a topic", () => {
  expect(sanitizeLogTopics([topic0, null, topic1, null])).toStrictEqual([
    topic0,
    null,
    topic1,
  ]);
});

test("sanitizeLogTopics does not mutate the input", () => {
  const topics = [topic0, null, null] as const;

  expect(sanitizeLogTopics(topics)).toStrictEqual([topic0]);
  expect(topics).toStrictEqual([topic0, null, null]);
});

test("sanitizeLogTopics preserves omitted and empty topics", () => {
  expect(sanitizeLogTopics([])).toStrictEqual([]);
  expect(sanitizeLogTopics([null, null])).toStrictEqual([]);
});

test("createRpc().subscribe() polls block headers without transactions and avoids overlapping polls", async () => {
  const chain = { ...getChain(), pollingInterval: 20 };
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  await simulateBlock();

  const requestSpy = vi.spyOn(rpc, "request");

  let releaseFirstBlock!: () => void;
  const firstBlockGate = new Promise<void>((resolve) => {
    releaseFirstBlock = resolve;
  });

  let receivedBlock: Awaited<
    Parameters<Parameters<typeof rpc.subscribe>[0]["onBlock"]>[0]
  > | null = null;
  let notifyReceived!: () => void;
  const receivedPromise = new Promise<void>((resolve) => {
    notifyReceived = resolve;
  });

  rpc.subscribe({
    onBlock: async (block) => {
      if (receivedBlock === null) {
        receivedBlock = block;
        notifyReceived();
        await firstBlockGate;
      }
      return true;
    },
    onError: (error) => {
      throw error;
    },
  });

  onTestFinished(async () => {
    releaseFirstBlock();
    await rpc.unsubscribe();
  });

  await receivedPromise;
  // Wait across multiple polling intervals while the first onBlock is still in flight.
  await new Promise((resolve) => setTimeout(resolve, 75));

  const pollCalls = requestSpy.mock.calls.filter(
    ([req]) => req.method === "eth_getBlockByNumber",
  );
  expect(pollCalls).toHaveLength(1);
  expect(pollCalls[0]![0]).toStrictEqual({
    method: "eth_getBlockByNumber",
    params: ["latest", false],
  });
  expect(receivedBlock!.transactions).toBeUndefined();

  releaseFirstBlock();
});

test("createRpc() batches concurrent HTTP requests when rpcBatch is enabled", async () => {
  const chain = getChain({ rpcBatch: { batchSize: 10, wait: 15 } });
  const rpc = createRpc({
    common: context.common,
    chain,
  });

  const fetchSpy = vi.spyOn(globalThis, "fetch");
  fetchSpy.mockClear();
  onTestFinished(() => {
    fetchSpy.mockRestore();
  });

  const results = await Promise.all([
    rpc.request({ method: "eth_blockNumber" }),
    rpc.request({ method: "eth_chainId" }),
    rpc.request({ method: "eth_gasPrice" }),
  ]);

  expect(results).toHaveLength(3);
  expect(results[1]).toBe("0x1");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});
