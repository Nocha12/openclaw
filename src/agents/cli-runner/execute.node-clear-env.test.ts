import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAnthropicCliBackend } from "../../../extensions/anthropic/api.js";
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { decodeClaudeCliNodeRunParams } from "../../node-host/invoke-agent-cli-claude-params.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import {
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";

vi.mock("../bash-tools.exec-approval-request.js", () => ({
  registerExecApprovalRequestForHostOrThrow: vi.fn(),
  resolveRegisteredExecApprovalDecision: vi.fn(),
}));

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);

beforeEach(() => {
  supervisorSpawnMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("sends a clearEnv the paired node accepts when a stored Claude token is selected", async () => {
  let decoded: Awaited<ReturnType<typeof decodeClaudeCliNodeRunParams>> | undefined;
  const invokeNode = vi
    .spyOn(nodeRuntime, "invokeNodeClaudeCliRun")
    .mockImplementation(async (params) => {
      decoded = await decodeClaudeCliNodeRunParams(
        JSON.stringify({
          argv: ["-p"],
          clearEnv: params.clearEnv,
          timeoutMs: 60_000,
          idleTimeoutMs: 60_000,
        }),
      );
      params.onProgress(`${JSON.stringify({ type: "result", result: "ok" })}\n`);
      return {
        ok: true,
        payloadJSON: JSON.stringify({ exitCode: 0, stderrTail: "", truncated: false }),
      };
    });
  const context = buildPreparedCliRunContext({
    sessionEntry: {
      sessionId: "openclaw-session",
      updatedAt: 1,
      execHost: "node",
      execNode: "node-a",
    },
  });
  context.preparedBackend.backend.clearEnv = buildAnthropicCliBackend().config.clearEnv;
  context.preparedBackend.env = {
    ...context.preparedBackend.env,
    CLAUDE_CODE_OAUTH_TOKEN: "placeholder",
  };

  await expect(executePreparedCliRun(context)).resolves.toMatchObject({ text: "ok" });
  expect(invokeNode).toHaveBeenCalledOnce();
  expect(supervisorSpawnMock).not.toHaveBeenCalled();
  expect(decoded?.clearEnv).toEqual(
    expect.arrayContaining(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL"]),
  );
});
