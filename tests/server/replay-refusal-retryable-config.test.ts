import { afterEach, expect, test } from "bun:test";
import { formatErrorResponse } from "../../src/bridge";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../src/lib/errors";
import { setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import { formatPassthroughUpstreamError } from "../../src/server/responses/passthrough-error";
import type { OcxConfig } from "../../src/types";
import {
  applyTerminalRefusalClientHeaders,
  replayRefusalResponse,
  replayRefusedStatus,
  setReplayRefusalRetryable,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../../src/lib/upstream-retry";

afterEach(() => setReplayRefusalRetryable(false));

test("a replay refusal stays terminal by default", async () => {
  expect(replayRefusedStatus()).toBe(429);
  const response = replayRefusalResponse();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
});

test("replayRefusalRetryable makes the refusal a retryable 502", async () => {
  setReplayRefusalRetryable(true);
  expect(replayRefusedStatus()).toBe(502);
  const response = replayRefusalResponse();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("true");
  const passthrough = formatPassthroughUpstreamError(
    429,
    JSON.stringify({ error: { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, message: "stopped" } }),
    { replayRefusal: true },
  );
  expect(passthrough.status).toBe(502);
  expect(passthrough.headers.get("x-should-retry")).toBe("true");
});

test("deterministic contract errors stay terminal when retryable refusals are enabled", () => {
  setReplayRefusalRetryable(true);
  const headers = new Headers();
  applyTerminalRefusalClientHeaders(headers);
  expect(headers.get("x-should-retry")).toBe("false");
  const formatted = formatErrorResponse(400, "invalid_request_error", "missing required tool", {
    code: REQUIRED_TOOL_CONTRACT_CODE,
  });
  expect(formatted.status).toBe(400);
  expect(formatted.headers.get("x-should-retry")).toBe("false");
});

test("the server's installed config sets the refusal status", () => {
  setLiveStateStoreConfig({ providers: {}, replayRefusalRetryable: true } as unknown as OcxConfig);
  expect(replayRefusalResponse().status).toBe(502);
  setLiveStateStoreConfig({ providers: {} } as unknown as OcxConfig);
  expect(replayRefusalResponse().status).toBe(429);
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { managementFetch } from "../helpers/management-auth";
import { config as fixtureConfig } from "../helpers/management-relative-send-paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";

test("dashboard toggle persists and updates the live client response without restart", async () => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-toggle-"));
  process.env.OPENCODEX_HOME = home;
  let server: ReturnType<typeof startServer> | undefined;
  try {
    saveConfig({ ...fixtureConfig("127.0.0.1"), replayRefusalRetryable: false });
    server = startServer(0);
    const url = new URL("/api/settings", server.url);
    const read = async () => (await (await managementFetch(url)).json()) as { replayRefusalRetryable: boolean };
    const set = (value: unknown) => managementFetch(url, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ replayRefusalRetryable: value }),
    });
    expect((await read()).replayRefusalRetryable).toBe(false);
    expect(replayRefusalResponse().status).toBe(429);
    for (const value of [true, false, true]) {
      const res = await set(value);
      expect(res.status).toBe(200);
      expect((await res.json()).replayRefusalRetryable).toBe(value);
      expect((await read()).replayRefusalRetryable).toBe(value);
      expect(loadConfig().replayRefusalRetryable).toBe(value);
      expect(replayRefusalResponse().status).toBe(value ? 502 : 429);
      expect(replayRefusalResponse().headers.get("x-should-retry")).toBe(String(value));
    }
    expect((await set("true")).status).toBe(400);
    expect(replayRefusalResponse().status).toBe(502);
  } finally {
    if (server) await server.stop(true);
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});
