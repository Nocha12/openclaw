import { describe, expect, it } from "vitest";
import { buildAnthropicCliBackend } from "../../../extensions/anthropic/api.js";
import {
  CLAUDE_NODE_CLEAR_ENV,
  decodeClaudeCliNodeRunParams,
} from "../../node-host/invoke-agent-cli-claude-params.js";
import { resolveNodeClaudeClearEnv } from "./execute-logging.js";

const backendClearEnv = buildAnthropicCliBackend().config.clearEnv ?? [];

describe("resolveNodeClaudeClearEnv", () => {
  it("reproduces the node rejection for the unfiltered backend clear list", async () => {
    await expect(
      decodeClaudeCliNodeRunParams(
        JSON.stringify({
          argv: ["-p"],
          clearEnv: [...backendClearEnv],
          timeoutMs: 60_000,
          idleTimeoutMs: 60_000,
        }),
      ),
    ).rejects.toThrow("INVALID_REQUEST: clearEnv must be a bounded array");
  });

  it("keeps the full backend clear list within the paired-node contract", async () => {
    const clearEnv = resolveNodeClaudeClearEnv([
      ...backendClearEnv,
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      "CLAUDE_CODE_DISABLE_1M_CONTEXT",
    ]);
    expect(clearEnv.length).toBeLessThanOrEqual(CLAUDE_NODE_CLEAR_ENV.size);
    expect(clearEnv.every((key) => CLAUDE_NODE_CLEAR_ENV.has(key))).toBe(true);
    expect(new Set(clearEnv).size).toBe(clearEnv.length);
    expect(clearEnv).toEqual(
      expect.arrayContaining([
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
        "ANTHROPIC_BASE_URL",
      ]),
    );
    expect(clearEnv).not.toContain("MAX_THINKING_TOKENS");
    expect(clearEnv).not.toContain("CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING");

    const decoded = await decodeClaudeCliNodeRunParams(
      JSON.stringify({ argv: ["-p"], clearEnv, timeoutMs: 60_000, idleTimeoutMs: 60_000 }),
    );
    expect(decoded.clearEnv).toEqual(clearEnv);
  });

  it("drops only the thinking knobs nodes do not accept", () => {
    const dropped = backendClearEnv.filter((key) => !CLAUDE_NODE_CLEAR_ENV.has(key));
    expect(dropped.toSorted()).toEqual([
      "CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING",
      "MAX_THINKING_TOKENS",
    ]);
  });

  it("returns an empty list for no keys", () => {
    expect(resolveNodeClaudeClearEnv([])).toEqual([]);
  });
});
