import { URL } from "node:url";
import { HttpRequestError, RpcRequestError, TimeoutError } from "viem";
import {
  type HttpRequestParameters,
  type HttpRequestReturnType,
  type HttpRpcClientOptions,
  stringify,
} from "viem/utils";
import type { Common } from "@/internal/common.js";
import type { Chain, RpcBatchConfig } from "@/internal/types.js";

export type RpcRequest = {
  jsonrpc?: "2.0" | undefined;
  method: string;
  params?: any | undefined;
  id?: number | undefined;
};

export type HttpRpcClient = {
  request<body extends RpcRequest>(
    params: HttpRequestParameters<body>,
  ): Promise<HttpRequestReturnType<body>>;
};

const NON_BATCHABLE_METHODS = new Set([
  "eth_getLogs",
  "eth_getBlockReceipts",
  "debug_traceBlockByNumber",
  "debug_traceBlockByHash",
  "debug_traceTransaction",
  "debug_traceCall",
]);

type PendingBatchItem = {
  id: number;
  params: HttpRequestParameters<RpcRequest>;
  resolve: (value: any) => void;
  reject: (reason?: unknown) => void;
};

export function getHttpRpcClient(
  url: string,
  options: HttpRpcClientOptions & {
    common: Common;
    chain: Chain;
    batch?: RpcBatchConfig | undefined;
  },
): HttpRpcClient {
  const { common, chain, batch } = options;
  const timeoutMs = options?.timeout ?? 10_000;
  let id = 1;
  let batchDisabled = false;
  const pending: PendingBatchItem[] = [];
  let flushTimer: NodeJS.Timeout | undefined;

  common.shutdown.add(() => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  });

  const postJson = (
    payload: unknown,
    fetchOptions: RequestInit & { headers?: Record<string, string> },
    logMeta: { method: string; bodyForError: unknown },
  ): Promise<{ response: Response; data: any }> =>
    // biome-ignore lint/suspicious/noAsyncPromiseExecutor: The Promise executor intentionally wraps async request handling.
    new Promise(async (resolve, reject) => {
      let isTimeoutRejected = false;
      const { headers, method } = fetchOptions;

      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const controller = new AbortController();
      const timeoutId = setTimeout(async () => {
        isTimeoutRejected = true;
        controller.abort();

        reject(new TimeoutError({ body: logMeta.bodyForError as any, url }));

        if (reader) {
          common.logger.warn({
            msg: "JSON-RPC request timed out reading response body",
            chain: chain.name,
            chain_id: chain.id,
            hostname: new URL(url).hostname,
            request_id: headers ? headers["X-Request-ID"] : undefined,
            method: logMeta.method,
            request: JSON.stringify(logMeta.bodyForError),
            duration: timeoutMs,
          });
          try {
            await reader.cancel("Timeout");
          } catch {}
        }
      }, timeoutMs);

      try {
        const init: RequestInit = {
          body: stringify(payload),
          headers: {
            "Content-Type": "application/json",
            ...headers,
          },
          method: method || "POST",
          signal: controller.signal,
        };
        const request = new Request(url, init);
        const response = await fetch(request);

        const responseBody = response.body;
        if (responseBody === null) {
          throw new Error("Response body is missing.");
        }
        reader = responseBody.getReader();
        const chunks: Uint8Array[] = [];
        let totalLength = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            totalLength += value.length;
          }
        } finally {
          reader.releaseLock();
          reader = undefined;
        }

        if (isTimeoutRejected) return;

        let offset = 0;
        const fullData = new Uint8Array(totalLength);
        for (const chunk of chunks) {
          fullData.set(chunk, offset);
          offset += chunk.length;
        }

        const text = new TextDecoder().decode(fullData);

        let data: any = text;
        try {
          data = JSON.parse(data || "{}");
        } catch (err) {
          if (response.ok) throw err;
          data = { error: data };
        }

        clearTimeout(timeoutId);
        resolve({ response, data });
      } catch (_error) {
        const error = _error as Error;
        clearTimeout(timeoutId);

        if (isTimeoutRejected) return;

        if (error.name === "AbortError") {
          reject(new TimeoutError({ body: logMeta.bodyForError as any, url }));
          return;
        }
        if (error instanceof HttpRequestError) {
          reject(error);
          return;
        }
        reject(
          new HttpRequestError({
            body: logMeta.bodyForError as any,
            cause: error,
            url,
          }),
        );
      }
    });

  const sendSingle = async <body extends RpcRequest>(
    params: HttpRequestParameters<body>,
  ): Promise<HttpRequestReturnType<body>> => {
    const { body } = params;
    const fetchOptions = {
      ...(params.fetchOptions ?? {}),
    } as RequestInit & { headers?: Record<string, string> };

    const { response, data } = await postJson(
      {
        jsonrpc: "2.0",
        id: body.id ?? id++,
        ...body,
      },
      fetchOptions,
      { method: body.method, bodyForError: body },
    );

    if (!response.ok) {
      throw new HttpRequestError({
        body,
        details: stringify(data.error) || response.statusText,
        headers: response.headers,
        status: response.status,
        url,
      });
    }

    if (data.error) {
      throw new RpcRequestError({
        body,
        error: data.error,
        url,
      });
    }

    return data.result;
  };

  const flushBatch = async (items: PendingBatchItem[]) => {
    if (items.length === 0) return;

    if (items.length === 1) {
      const item = items[0]!;
      sendSingle(item.params).then(item.resolve, item.reject);
      return;
    }

    const payload = items.map((item) => ({
      ...item.params.body,
      jsonrpc: "2.0" as const,
      id: item.id,
    }));

    const firstFetchOptions = {
      ...(items[0]!.params.fetchOptions ?? {}),
    } as RequestInit & { headers?: Record<string, string> };

    try {
      const { response, data } = await postJson(payload, firstFetchOptions, {
        method: `batch(${items.length})`,
        bodyForError: payload,
      });

      if (!response.ok) {
        const details = stringify(data?.error) || response.statusText;
        for (const item of items) {
          item.reject(
            new HttpRequestError({
              body: item.params.body,
              details,
              headers: response.headers,
              status: response.status,
              url,
            }),
          );
        }
        return;
      }

      // Some RPC providers do not support JSON-RPC batch arrays and return a single object.
      // Disable batching for this HTTP client and replay each item individually.
      if (!Array.isArray(data)) {
        batchDisabled = true;
        common.logger.warn({
          msg: "JSON-RPC provider does not support batch requests, falling back to single requests",
          chain: chain.name,
          chain_id: chain.id,
          hostname: new URL(url).hostname,
        });
        for (const item of items) {
          sendSingle(item.params).then(item.resolve, item.reject);
        }
        return;
      }

      const responseById = new Map<number | string, any>();
      for (const entry of data) {
        if (entry && entry.id !== undefined && entry.id !== null) {
          responseById.set(entry.id, entry);
        }
      }

      for (const item of items) {
        const entry = responseById.get(item.id);
        if (entry === undefined) {
          item.reject(
            new HttpRequestError({
              body: item.params.body,
              details: `Missing JSON-RPC batch response for request id ${item.id}`,
              headers: response.headers,
              status: response.status,
              url,
            }),
          );
          continue;
        }
        if (entry.error) {
          item.reject(
            new RpcRequestError({
              body: item.params.body,
              error: entry.error,
              url,
            }),
          );
        } else {
          item.resolve(entry.result);
        }
      }
    } catch (error) {
      for (const item of items) {
        if (error instanceof TimeoutError) {
          item.reject(new TimeoutError({ body: item.params.body, url }));
        } else if (error instanceof HttpRequestError) {
          item.reject(
            new HttpRequestError({
              body: item.params.body,
              cause: error.cause as Error | undefined,
              details: error.details,
              headers: error.headers,
              status: error.status,
              url,
            }),
          );
        } else {
          item.reject(
            new HttpRequestError({
              body: item.params.body,
              cause: error as Error,
              url,
            }),
          );
        }
      }
    }
  };

  const drainPending = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pending.length === 0) return;

    const batchSize = batch!.batchSize;
    while (pending.length > 0) {
      const items = pending.splice(0, batchSize);
      void flushBatch(items);
    }
  };

  return {
    request(params) {
      if (
        batch === undefined ||
        batch.batchSize <= 1 ||
        batchDisabled ||
        NON_BATCHABLE_METHODS.has(params.body.method)
      ) {
        return sendSingle(params);
      }

      return new Promise((resolve, reject) => {
        pending.push({
          id: id++,
          params: params as HttpRequestParameters<RpcRequest>,
          resolve,
          reject,
        });

        if (pending.length >= batch.batchSize) {
          drainPending();
        } else if (flushTimer === undefined) {
          flushTimer = setTimeout(drainPending, batch.wait);
        }
      });
    },
  };
}
