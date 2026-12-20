import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import {
  API_TIMEOUT_MS,
  FeishuApiError,
  MEDIA_TIMEOUT_MS,
  PATCH_MAX_RETRIES,
  PATCH_TIMEOUT_MS,
  REACTION_MAX_RETRIES,
  REACTION_TIMEOUT_MS,
  RETRY_BASE_DELAYS_MS,
  createFeishuGateway,
  createFeishuHttpInstance,
  extractFeishuErrorDetails,
  feishuRequest,
  isRetryableFeishuError,
} from "../src/feishu/gateway.js";

describe("Feishu gateway HTTP resilience & diagnostics", () => {
  it("preserves network, fetch/undici cause, and HTTP error details in extractFeishuErrorDetails and FeishuApiError", () => {
    const timeoutErr = Object.assign(new Error("timeout of 12000ms exceeded"), {
      code: "ECONNABORTED",
    });
    const details = extractFeishuErrorDetails(timeoutErr);
    assert.equal(details.networkCode, "ECONNABORTED");
    assert.equal(details.msg, "timeout of 12000ms exceeded");
    assert.equal(details.httpStatus, undefined);
    assert.equal(details.code, undefined);

    const apiErr = new FeishuApiError(
      "patch card",
      details.code,
      details.httpStatus,
      details.msg,
      details.networkCode,
    );
    assert.equal(apiErr.message, "Feishu patch card failed (ECONNABORTED): timeout of 12000ms exceeded");
    assert.equal(isRetryableFeishuError(apiErr), true);

    // Fetch/undici error with nested cause wrapped inside Axios ERR_NETWORK.
    const undiciWrapped = Object.assign(new Error("Network Error"), {
      code: "ERR_NETWORK",
      cause: new Error("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      }),
    });
    const undiciDetails = extractFeishuErrorDetails(undiciWrapped);
    assert.equal(undiciDetails.networkCode, "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(undiciDetails.msg, "Connect Timeout Error");
    assert.equal(
      isRetryableFeishuError(
        new FeishuApiError("send card", undefined, undefined, undiciDetails.msg, undiciDetails.networkCode),
      ),
      true,
    );

    // Direct fetch failed error with cause.code.
    const causeErr = new Error("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const causeDetails = extractFeishuErrorDetails(causeErr);
    assert.equal(causeDetails.networkCode, "ECONNRESET");
    assert.equal(causeDetails.msg, "fetch failed");
    assert.equal(
      isRetryableFeishuError(
        new FeishuApiError("send card", undefined, undefined, causeDetails.msg, causeDetails.networkCode),
      ),
      true,
    );

    // HTTP JSON response error.
    const httpErr = {
      message: "Request failed with status code 400",
      response: { status: 400, data: { code: 230001, msg: "invalid card json" } },
    };
    const httpDetails = extractFeishuErrorDetails(httpErr);
    assert.deepEqual(httpDetails, { code: 230001, msg: "invalid card json", httpStatus: 400 });
  });

  it("retries transient network timeouts, ECONNRESET, HTTP 5xx, and 429 up to 3 retries with jittered [400, 1000, 2000]ms backoff", async () => {
    const sleepCalls: number[] = [];
    const fakeSleep = async (ms: number) => {
      sleepCalls.push(ms);
    };

    let attempts = 0;
    const result = await feishuRequest(
      "send card",
      async () => {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(new Error("timeout of 12000ms exceeded"), { code: "ECONNABORTED" });
        }
        if (attempts === 2) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        if (attempts === 3) {
          throw { response: { status: 502, statusText: "Bad Gateway" }, message: "Request failed with status code 502" };
        }
        return { code: 0, data: { ok: true } };
      },
      true,
      fakeSleep,
    );

    assert.equal(attempts, 4);
    assert.deepEqual(result, { code: 0, data: { ok: true } });
    assert.equal(sleepCalls.length, RETRY_BASE_DELAYS_MS.length);
    // Jittered around 400, 1000, 2000ms (±20%).
    assert.ok(sleepCalls[0] >= 320 && sleepCalls[0] <= 480, `unexpected delay[0]=${sleepCalls[0]}`);
    assert.ok(sleepCalls[1] >= 800 && sleepCalls[1] <= 1200, `unexpected delay[1]=${sleepCalls[1]}`);
    assert.ok(sleepCalls[2] >= 1600 && sleepCalls[2] <= 2400, `unexpected delay[2]=${sleepCalls[2]}`);

    // Exhausted retries (4 attempts total) throws diagnostic FeishuApiError.
    let exhaustedAttempts = 0;
    await assert.rejects(
      () =>
        feishuRequest(
          "send card",
          async () => {
            exhaustedAttempts++;
            throw Object.assign(new Error("timeout of 12000ms exceeded"), { code: "ECONNABORTED" });
          },
          true,
          async () => {},
        ),
      (err: unknown) => {
        assert.ok(err instanceof FeishuApiError);
        assert.equal(err.networkCode, "ECONNABORTED");
        assert.match(err.message, /Feishu send card failed \(ECONNABORTED\): timeout of 12000ms exceeded/);
        return true;
      },
    );
    assert.equal(exhaustedAttempts, 4);

    // Rate limit (HTTP 429) retries as well.
    let rateAttempts = 0;
    const rateRes = await feishuRequest(
      "send card",
      async () => {
        rateAttempts++;
        if (rateAttempts < 3) {
          throw { response: { status: 429, data: { code: 99991400, msg: "rate limited" } } };
        }
        return { code: 0 };
      },
      true,
      async () => {},
    );
    assert.equal(rateAttempts, 3);
    assert.equal(rateRes.code, 0);
  });

  it("does not retry non-retryable HTTP 400 or business API errors", async () => {
    let attempts400 = 0;
    await assert.rejects(
      () =>
        feishuRequest(
          "send card",
          async () => {
            attempts400++;
            throw { response: { status: 400, data: { code: 230001, msg: "invalid card json" } } };
          },
          true,
          async () => {},
        ),
      (err: unknown) => {
        assert.ok(err instanceof FeishuApiError);
        assert.equal(err.httpStatus, 400);
        assert.equal(err.code, 230001);
        return true;
      },
    );
    assert.equal(attempts400, 1);
  });

  it("v2.7.0: routes JSON requests via fetch adapter (12s/10s/6s) and stream/multipart requests via http adapter (20s)", async () => {
    const httpInstance = createFeishuHttpInstance();
    assert.equal(httpInstance.defaults.adapter, "fetch");
    assert.equal(httpInstance.defaults.timeout, API_TIMEOUT_MS);
    assert.equal(API_TIMEOUT_MS, 12_000);
    assert.equal(PATCH_TIMEOUT_MS, 10_000);
    assert.equal(REACTION_TIMEOUT_MS, 6_000);
    assert.equal(MEDIA_TIMEOUT_MS, 20_000);

    // Inspect the exact request interceptor routing rules directly.
    const reqHandlers = (
      httpInstance.interceptors.request as unknown as {
        handlers: Array<{ fulfilled?: (cfg: Record<string, unknown>) => Record<string, unknown> }>;
      }
    ).handlers;
    const routeInterceptor = reqHandlers[0]?.fulfilled;
    assert.equal(typeof routeInterceptor, "function");

    const runRoute = (cfg: Record<string, unknown>) =>
      routeInterceptor!({
        adapter: httpInstance.defaults.adapter,
        timeout: httpInstance.defaults.timeout,
        ...cfg,
      });

    // 1. Standard JSON GET -> fetch + 12s.
    const jsonCfg = runRoute({ method: "get", url: "/open-apis/bot/v3/info" });
    assert.equal(jsonCfg.adapter, "fetch");
    assert.equal(jsonCfg.timeout, 12_000);

    // 2. Card PATCH -> fetch + 10s.
    const patchCfg = runRoute({ method: "patch", url: "/open-apis/im/v1/messages/om_1" });
    assert.equal(patchCfg.adapter, "fetch");
    assert.equal(patchCfg.timeout, 10_000);

    // 3. Reaction POST/DELETE -> fetch + 6s.
    const reactCfg = runRoute({ method: "post", url: "/open-apis/im/v1/messages/om_1/reactions" });
    assert.equal(reactCfg.adapter, "fetch");
    assert.equal(reactCfg.timeout, 6_000);

    // 4. Stream download -> http + 20s.
    const streamCfg = runRoute({ method: "get", url: "/open-apis/im/v1/messages/om_1/resources/img_1", responseType: "stream" });
    assert.equal(streamCfg.adapter, "http");
    assert.equal(streamCfg.timeout, 20_000);

    // 5. Multipart Content-Type -> http + 20s.
    const multipartCfg = runRoute({
      method: "post",
      url: "/open-apis/im/v1/images",
      headers: { "Content-Type": "multipart/form-data; boundary=---test" },
    });
    assert.equal(multipartCfg.adapter, "http");
    assert.equal(multipartCfg.timeout, 20_000);

    // 6. FormData-like payload with getHeaders() -> http + 20s even without explicit Content-Type header.
    const formDataCfg = runRoute({
      method: "post",
      url: "/open-apis/im/v1/images",
      data: { getHeaders: () => ({ "content-type": "multipart/form-data" }) },
    });
    assert.equal(formDataCfg.adapter, "http");
    assert.equal(formDataCfg.timeout, 20_000);

    // End-to-end verification against a real loopback HTTP server for both fetch JSON and http stream paths.
    const server = http.createServer((req, res) => {
      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.from("stream-ok"));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, ok: true }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const jsonRes = await httpInstance.get(`${base}/open-apis/bot/v3/info`);
      assert.deepEqual(jsonRes, { code: 0, ok: true });

      const streamRes = (await httpInstance.get(`${base}/stream`, {
        responseType: "stream",
      })) as NodeJS.ReadableStream;
      assert.equal(typeof streamRes.pipe, "function");
      const chunks: Buffer[] = [];
      for await (const chunk of streamRes) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      assert.equal(Buffer.concat(chunks).toString("utf8"), "stream-ok");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("v2.7.0: enforces tiered retry budgets (P0=3 retries w/ stable uuid, P1 patchCard=1 retry, P2 reactions=0 retries)", async () => {
    assert.equal(PATCH_MAX_RETRIES, 1);
    assert.equal(REACTION_MAX_RETRIES, 0);

    const createUuids: string[] = [];
    const replyUuids: string[] = [];
    let patchAttempts = 0;
    let addReactionAttempts = 0;
    let removeReactionAttempts = 0;
    const sleepCalls: number[] = [];

    const mockClient = {
      im: {
        v1: {
          message: {
            create: async (payload: { data?: { uuid?: string } }) => {
              createUuids.push(payload.data?.uuid ?? "");
              if (createUuids.length < 3) {
                throw Object.assign(new Error("timeout of 12000ms exceeded"), { code: "ECONNABORTED" });
              }
              return { code: 0, data: { message_id: "om_card_retry_ok" } };
            },
            reply: async (payload: { data?: { uuid?: string } }) => {
              replyUuids.push(payload.data?.uuid ?? "");
              throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
            },
            patch: async () => {
              patchAttempts++;
              throw Object.assign(new Error("timeout of 10000ms exceeded"), { code: "ECONNABORTED" });
            },
          },
          messageReaction: {
            create: async () => {
              addReactionAttempts++;
              throw Object.assign(new Error("timeout of 6000ms exceeded"), { code: "ECONNABORTED" });
            },
            delete: async () => {
              removeReactionAttempts++;
              throw Object.assign(new Error("timeout of 6000ms exceeded"), { code: "ECONNABORTED" });
            },
          },
        },
      },
      request: async () => ({ code: 0 }),
    };

    const gateway = createFeishuGateway(
      { appId: "cli_test001", appSecret: "secret", domain: "feishu", log: () => {} },
      {
        client: mockClient as never,
        sleep: async ms => {
          sleepCalls.push(ms);
        },
      },
    );

    // P0 sendCard: succeeds on 3rd attempt with stable uuid <= 50 chars.
    const sent = await gateway.sendCard("oc_chat1", { schema: "2.0" });
    assert.equal(sent.messageId, "om_card_retry_ok");
    assert.equal(createUuids.length, 3);
    assert.ok(createUuids[0].length > 0 && createUuids[0].length <= 50);
    assert.equal(createUuids[1], createUuids[0]);
    assert.equal(createUuids[2], createUuids[0]);

    // P0 replyCardInThread: exhausts 3 retries (4 attempts total) with identical uuid across all 4 attempts.
    await assert.rejects(() => gateway.replyCardInThread("om_root1", { schema: "2.0" }), FeishuApiError);
    assert.equal(replyUuids.length, 4);
    assert.ok(replyUuids[0].length > 0 && replyUuids[0].length <= 50);
    assert.equal(new Set(replyUuids).size, 1);

    // P1 patchCard: caps at 1 retry (2 attempts total).
    await assert.rejects(() => gateway.patchCard("om_card1", { schema: "2.0" }), FeishuApiError);
    assert.equal(patchAttempts, 2);

    // P2 addReaction & removeReaction: 1 attempt ONLY, ZERO retries, ZERO sleep calls!
    const sleepsBeforeReactions = sleepCalls.length;
    await assert.rejects(() => gateway.addReaction("om_react1", "Get"), FeishuApiError);
    await assert.rejects(() => gateway.removeReaction("om_react1", "rid_1"), FeishuApiError);
    assert.equal(addReactionAttempts, 1);
    assert.equal(removeReactionAttempts, 1);
    assert.equal(sleepCalls.length, sleepsBeforeReactions);
  });

  it("ACKs WS im.message.receive_v1 immediately (< 50ms) without blocking on slow onMessage handler", async () => {
    let capturedDispatcher: EventDispatcher | undefined;
    let onMessageStarted = false;
    let onMessageDone!: () => void;
    const onMessageFinished = new Promise<void>(resolve => {
      onMessageDone = resolve;
    });

    const gateway = createFeishuGateway(
      { appId: "cli_test001", appSecret: "secret", domain: "feishu", log: () => {} },
      {
        client: { im: {}, request: async () => ({ code: 0 }) } as never,
        wsClientFactory: wsOpts => ({
          async start({ eventDispatcher }: { eventDispatcher: EventDispatcher }) {
            capturedDispatcher = eventDispatcher;
            (wsOpts.onReady as () => void)();
          },
          close() {},
        }),
      },
    );

    await gateway.start({
      async onMessage() {
        onMessageStarted = true;
        await delay(500);
        onMessageDone();
      },
    });

    assert.ok(capturedDispatcher);
    const rawEvent = {
      schema: "2.0",
      header: {
        event_id: "evt_fast_ack_1",
        event_type: "im.message.receive_v1",
        app_id: "cli_test001",
      },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner1" } },
        message: {
          message_id: "om_fastack1",
          chat_id: "oc_p2p1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "ping" }),
        },
      },
    };

    const t0 = performance.now();
    await capturedDispatcher!.invoke(rawEvent, { needCheck: false });
    const ackMs = performance.now() - t0;
    assert.ok(ackMs < 50, `Expected WS ACK < 50ms, got ${ackMs.toFixed(1)}ms`);

    await Promise.race([
      onMessageFinished,
      delay(2_000).then(() => {
        throw new Error("Timed out waiting for detached onMessage handler");
      }),
    ]);
    assert.equal(onMessageStarted, true);
    gateway.close();
  });
});
