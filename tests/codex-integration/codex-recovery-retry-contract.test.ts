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
