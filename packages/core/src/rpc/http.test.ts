import http from "node:http";
import type { AddressInfo } from "node:net";
import { RpcRequestError, TimeoutError } from "viem";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { context, setupCommon } from "@/_test/setup.js";
import { getChain } from "@/_test/utils.js";
import { getHttpRpcClient } from "./http.js";

beforeEach(setupCommon);

const startMockServer = async (
  handler: (body: any, res: http.ServerResponse) => void,
) => {
  const receivedBodies: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      receivedBodies.push(parsed);
      handler(parsed, res);
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.listen(0, () => {
      const port = (server.address() as AddressInfo)?.port;
      if (typeof port !== "number") {
        reject(new Error("Failed to get available port"));
      }
      resolve(port);
    });
  });

  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return { url: `http://127.0.0.1:${port}`, receivedBodies };
};

test("slow body returns TimeoutError", async () => {
  const responseDelayMs = 500;
  const timeoutMs = 300;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });

    const start = Date.now();

    const interval = setInterval(() => {
      const elapsed = Date.now() - start;
      res.write(`data:${elapsed}\n`);

      if (elapsed >= responseDelayMs) {
        clearInterval(interval);
        res.end("done\n"); // final chunk terminates the response
      }
    }, 100);
  });

  const port = await new Promise<number>((resolve, reject) => {
    // Pass 0 to listen() for a random available port
    server.listen(0, () => {
      const port = (server.address() as AddressInfo)?.port;
      if (typeof port !== "number") {
        reject(new Error("Failed to get available port"));
      }
      resolve(port);
    });
  });

  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const client = getHttpRpcClient(`http://localhost:${port}`, {
    timeout: timeoutMs,
    common: context.common,
    chain: getChain(),
  });

  await expect(
    client.request({
      body: { method: "test", id: 1, jsonrpc: "2.0", params: ["test"] },
    }),
  ).rejects.toThrow(TimeoutError);
});

test("batches concurrent lightweight requests and resolves out-of-order responses by id", async () => {
  const { url, receivedBodies } = await startMockServer((body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (Array.isArray(body)) {
      const responses = [...body].reverse().map((item) => ({
        jsonrpc: "2.0",
        id: item.id,
        result: `${item.method}:${item.params[0]}`,
      }));
      res.end(JSON.stringify(responses));
      return;
    }
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: `${body.method}:${body.params[0]}`,
      }),
    );
  });

  const client = getHttpRpcClient(url, {
    common: context.common,
    chain: getChain(),
    batch: { batchSize: 10, wait: 15 },
  });

  const results = await Promise.all([
    client.request({ body: { method: "eth_call", params: ["a"] } }),
    client.request({
      body: { method: "eth_getTransactionReceipt", params: ["b"] },
    }),
    client.request({ body: { method: "eth_getBalance", params: ["c"] } }),
  ]);

  expect(results).toStrictEqual([
    "eth_call:a",
    "eth_getTransactionReceipt:b",
    "eth_getBalance:c",
  ]);
  expect(receivedBodies).toHaveLength(1);
  expect(Array.isArray(receivedBodies[0])).toBe(true);
  expect(receivedBodies[0]).toHaveLength(3);
});

test("isolates per-item RPC errors inside a batch", async () => {
  const { url, receivedBodies } = await startMockServer((body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    const responses = body.map((item: any) =>
      item.params[0] === "bad"
        ? {
            jsonrpc: "2.0",
            id: item.id,
            error: { code: -32000, message: "execution reverted" },
          }
        : {
            jsonrpc: "2.0",
            id: item.id,
            result: `ok:${item.params[0]}`,
          },
    );
    res.end(JSON.stringify(responses));
  });

  const client = getHttpRpcClient(url, {
    common: context.common,
    chain: getChain(),
    batch: { batchSize: 10, wait: 10 },
  });

  const settled = await Promise.allSettled([
    client.request({ body: { method: "eth_call", params: ["good"] } }),
    client.request({ body: { method: "eth_call", params: ["bad"] } }),
  ]);

  expect(receivedBodies).toHaveLength(1);
  expect(settled[0]).toStrictEqual({ status: "fulfilled", value: "ok:good" });
  expect(settled[1]!.status).toBe("rejected");
  expect(
    (settled[1] as PromiseRejectedResult).reason instanceof RpcRequestError,
  ).toBe(true);
});

test("flushes immediately when batchSize is reached and bypasses heavy methods", async () => {
  const { url, receivedBodies } = await startMockServer((body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (Array.isArray(body)) {
      res.end(
        JSON.stringify(
          body.map((item) => ({
            jsonrpc: "2.0",
            id: item.id,
            result: item.method,
          })),
        ),
      );
      return;
    }
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: body.method }),
    );
  });

  const client = getHttpRpcClient(url, {
    common: context.common,
    chain: getChain(),
    batch: { batchSize: 2, wait: 5_000 },
  });

  const start = Date.now();
  const [r1, r2, logs] = await Promise.all([
    client.request({ body: { method: "eth_call", params: [] } }),
    client.request({ body: { method: "eth_blockNumber", params: [] } }),
    client.request({ body: { method: "eth_getLogs", params: [{}] } }),
  ]);
  const elapsed = Date.now() - start;

  expect(elapsed).toBeLessThan(1_000);
  expect([r1, r2, logs]).toStrictEqual([
    "eth_call",
    "eth_blockNumber",
    "eth_getLogs",
  ]);
  expect(receivedBodies).toHaveLength(2);
  expect(receivedBodies.some((b) => Array.isArray(b) && b.length === 2)).toBe(
    true,
  );
  expect(
    receivedBodies.some((b) => !Array.isArray(b) && b.method === "eth_getLogs"),
  ).toBe(true);
});

test("falls back to single requests when provider does not support batch arrays", async () => {
  const { url, receivedBodies } = await startMockServer((body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (Array.isArray(body)) {
      // Simulate provider that rejects batch arrays with a single JSON object.
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Batch requests are not supported" },
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: `single:${body.params[0]}`,
      }),
    );
  });

  const client = getHttpRpcClient(url, {
    common: context.common,
    chain: getChain(),
    batch: { batchSize: 2, wait: 10 },
  });

  const first = await Promise.all([
    client.request({ body: { method: "eth_call", params: ["1"] } }),
    client.request({ body: { method: "eth_call", params: ["2"] } }),
  ]);
  expect(first).toStrictEqual(["single:1", "single:2"]);

  // Subsequent concurrent calls should no longer attempt batch arrays.
  const second = await Promise.all([
    client.request({ body: { method: "eth_call", params: ["3"] } }),
    client.request({ body: { method: "eth_call", params: ["4"] } }),
  ]);
  expect(second).toStrictEqual(["single:3", "single:4"]);

  const batchAttempts = receivedBodies.filter((b) => Array.isArray(b));
  expect(batchAttempts).toHaveLength(1);
});
