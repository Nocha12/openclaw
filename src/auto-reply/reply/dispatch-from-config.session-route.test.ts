import { expect, it } from "vitest";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import {
  createHookHarness,
  registerCurrentAdapter,
} from "./dispatch-from-config.route-change.test-support.js";
import { bindReplySourceInput } from "./reply-source-binding.js";

const mainKey = "agent:main:main";
const projectKey = "agent:main:project:demo";

async function createRouteHarness(label: string, override: string | undefined | Error) {
  const routed: string[] = [];
  const dispatched: Array<[string | undefined, string | undefined, string | undefined]> = [];
  const harness = await createHookHarness({
    label,
    messageId: label,
    beforeSessionRoute: async (event) => {
      routed.push(event.sessionKey);
      if (override instanceof Error) {
        throw override;
      }
      return override ? { sessionKeyOverride: override } : undefined;
    },
    replyDispatch: async (event, context) => {
      dispatched.push([event.sessionKey, event.ctx.SessionKey, event.ctx.OriginatingTo]);
      context.recordProcessed("completed", { reason: "synthetic-session-route" });
      context.markIdle("message_completed");
      return { handled: true, queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    },
  });
  registerCurrentAdapter(() => null);
  const ctx = await harness.buildContext();
  ctx.SessionKey = mainKey;
  return { harness, ctx, routed, dispatched };
}

it("dispatches channel input in the session chosen by before_session_route", async () => {
  const { harness, ctx, routed, dispatched } = await createRouteHarness("route-ok", projectKey);
  const originatingTo = ctx.OriginatingTo ?? ctx.To;
  await harness.invoke(ctx);
  expect(routed).toEqual([mainKey]);
  expect(dispatched).toEqual([[projectKey, projectKey, originatingTo]]);
  expect(ctx.SessionKey).toBe(mainKey);
});

it.each([
  ["route-none", undefined],
  ["route-cross-agent", "agent:work:project:demo"],
  ["route-throws", new Error("router failed")],
] as const)("keeps the original session for %s", async (label, override) => {
  const { harness, ctx, routed, dispatched } = await createRouteHarness(label, override);
  await harness.invoke(ctx);
  expect(routed).toEqual([mainKey]);
  expect(dispatched.map(([key]) => key)).toEqual([mainKey]);
});

it("does not move input whose session source is already admitted", async () => {
  const { harness, ctx, routed, dispatched } = await createRouteHarness("route-bound", projectKey);
  const input = reserveSessionControllerSource(mainKey, { policy: { mode: "followup" } });
  await harness.invoke(ctx, bindReplySourceInput({}, input));
  expect(routed).toEqual([]);
  expect(dispatched.map(([key]) => key)).toEqual([mainKey]);
});

it("does not move internalEventExecution turns", async () => {
  const { harness, ctx, routed, dispatched } = await createRouteHarness(
    "route-internal",
    projectKey,
  );
  const resolvedKeys: Array<string | undefined> = [];
  await harness.invoke(
    ctx,
    { internalEventExecution: { kind: "event" } as never },
    async (resolvedCtx) => {
      resolvedKeys.push(resolvedCtx.SessionKey);
      return undefined;
    },
  );
  expect(routed).toEqual([]);
  expect(dispatched).toEqual([]);
  expect(resolvedKeys).toEqual([mainKey]);
});

it("does not move turns whose abortSignal is already aborted", async () => {
  const { harness, ctx, routed } = await createRouteHarness("route-aborted", projectKey);
  const controller = new AbortController();
  controller.abort();
  await harness.invoke(ctx, { abortSignal: controller.signal }, async () => undefined);
  expect(routed).toEqual([]);
});

it("does not move sessionPrincipalTurn inputs", async () => {
  const { harness, ctx, routed, dispatched } = await createRouteHarness(
    "route-principal",
    projectKey,
  );
  await harness.invoke(ctx, { sessionPrincipalTurn: true });
  expect(routed).toEqual([]);
  expect(dispatched.map(([key]) => key)).toEqual([mainKey]);
});

it("does not move turns that pin expectedExistingSessionId", async () => {
  const { harness, ctx, routed } = await createRouteHarness("route-pinned", projectKey);
  await expect(harness.invoke(ctx, { expectedExistingSessionId: "sess-123" })).rejects.toThrow(
    /agent:main:main/,
  );
  expect(routed).toEqual([]);
});
