import { test, expect } from "bun:test";
import { CodexAccountCooldownError, CodexRecoveryWithheldError } from "../../src/codex/auth-context";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";
import { proxyErrorPresentation } from "../../src/lib/client-error-body";

test("temporary recovery gate is retryable without changing the deadline", async () => {
  const now = Date.now();
  const response = mapCodexAuthContextErrorToResponse(new CodexRecoveryWithheldError("main", now + 30100), { now })!;
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("31");
  expect((await response.json()).error.code).toBe("server_is_overloaded");
  expect(proxyErrorPresentation(response)).toBe("recovery");
});

test("real quota cooldown remains 429", async () => {
  const now = Date.now();
  const response = mapCodexAuthContextErrorToResponse(new CodexAccountCooldownError("main", now + 60000), { now })!;
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(proxyErrorPresentation(response)).toBe("cooldown");
});

import { buildProviderTableBlock } from "../../src/codex/inject/config-toml";

test("OCX managed provider table retains the retry policy after reinjection", () => {
  const block = buildProviderTableBlock(10102, true);
  expect(block).toContain("request_max_retries = 100");
  expect(block).toContain("stream_max_retries = 100");
  expect(block).toContain("stream_idle_timeout_ms = 900000");
  expect(block).toContain("supports_websockets = true");
});

import { waitForCodexRecovery } from "../../src/codex/auth-context";

test("local recovery waits across any number of windows, never before the deadline", async () => {
  const controller = new AbortController();
  const waits: number[] = [];
  let selections = 0;
  const result = await waitForCodexRecovery(async () => {
    if (++selections <= 12) throw new CodexRecoveryWithheldError("main", Date.now() + 30000);
    return "ready";
  }, () => true, controller.signal, async (ms, signal) => {
    expect(signal).toBe(controller.signal);
    waits.push(ms);
  });
  expect(result).toBe("ready");
  expect(selections).toBe(13);
  expect(waits).toHaveLength(12);
  expect(waits.every(ms => ms >= 29900)).toBe(true);
});

test("local recovery cancellation and terminal errors stop without another attempt", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const error = new Error("cancelled");
  await expect(waitForCodexRecovery(async () => {
    attempts++;
    throw new CodexRecoveryWithheldError("main", Date.now() + 30000);
  }, () => true, controller.signal, async () => controller.abort(error))).rejects.toBe(error);
  expect(attempts).toBe(1);

  const terminal = new CodexAccountCooldownError("main", Date.now() + 60000);
  await expect(waitForCodexRecovery(async () => { throw terminal; }, () => true,
    new AbortController().signal, async () => { throw new Error("should not wait"); })).rejects.toBe(terminal);
});
