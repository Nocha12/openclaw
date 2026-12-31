import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyConversationBindingRouteFacts,
  withConversationBindingRouteFacts,
} from "../../channels/conversation-binding-route-facts.js";
import {
  bindHostChannelContextAdmissionEvidence,
  createChannelAdmissionAudit,
  prepareHostChannelContextAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  readChannelContextGatewayContextResolver,
  recordChannelIngressResolution,
} from "../../channels/message-access/admission-evidence.js";
import { bindChildSessionPublication } from "../../channels/message-access/child-session-publication.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  attachGatewayLocalUserIngress,
  getGatewayLocalUserIngress,
  type GatewayLocalUserIngress,
} from "../../gateway/local-user-ingress.js";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { markPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { bindRequesterProfile, readChannelOperatorRefusal } from "../requester-profile.js";
import type { FinalizedMsgContext } from "../templating.js";
import { finalizeInboundContext, isFinalizedInboundContext } from "./inbound-context.js";
import {
  maybeApplyBeforeSessionRouteHook,
  sanitizeSessionRouteOverride,
} from "./session-route-hook.js";

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

function registerBeforeSessionRouteHook(
  handler: (event: { sessionKey: string }) => Promise<{ sessionKeyOverride?: string } | undefined>,
  priority = 0,
  registry = createEmptyPluginRegistry(),
) {
  registry.typedHooks.push({
    pluginId: "test-router",
    hookName: "before_session_route",
    handler,
    priority,
    source: "test",
  });
  initializeGlobalHookRunner(registry);
  return registry;
}

describe("sanitizeSessionRouteOverride", () => {
  it("accepts a same-agent project session override", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:main:main",
        override: "agent:main:project:demo",
      }),
    ).toBe("agent:main:project:demo");
  });

  it("rejects cross-agent session overrides", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:main:main",
        override: "agent:work:project:demo",
      }),
    ).toBeUndefined();
  });

  it.each([
    "agent:main:subagent:abc",
    "agent:main:cron:job1",
    "agent:main:hook:webhook1",
    "agent:main:acp:worker1",
    "agent:main:harness:run1",
    "agent:main:incognito:tmp1",
    "agent:main:dashboard:incognito-tmp1",
    "agent:main:internal-session-effects:fx1",
    "agent:main:dashboard:view1",
    "agent:main:project:bad space",
  ])("rejects reserved scope or invalid override %s", (override) => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:main:main",
        override,
      }),
    ).toBeUndefined();
  });

  it("returns undefined when override matches current sessionKey", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:main:main",
        override: "agent:main:main",
      }),
    ).toBeUndefined();
  });
});

describe("maybeApplyBeforeSessionRouteHook", () => {
  it("skips hookRunner.hasHooks when no before_session_route hook is registered", async () => {
    initializeGlobalHookRunner(createEmptyPluginRegistry());
    const runner = getGlobalHookRunner();
    expect(runner).not.toBeNull();
    const hasHooksSpy = vi.spyOn(runner!, "hasHooks");
    const ctx = {
      SessionKey: "agent:main:main",
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).toBe(ctx);
    expect(hasHooksSpy).not.toHaveBeenCalled();
  });

  it("does not invoke hookRunner.hasHooks when global registry is retired", async () => {
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "test-router",
      hookName: "before_session_route",
      handler: async () => ({ sessionKeyOverride: "agent:main:project:demo" }),
      priority: 0,
      source: "test",
    });
    initializeGlobalHookRunner(registry);
    markPluginRegistryRetired(registry);
    const runner = getGlobalHookRunner();
    const hasHooksSpy = vi.spyOn(runner!, "hasHooks");
    const ctx = {
      SessionKey: "agent:main:main",
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).toBe(ctx);
    expect(hasHooksSpy).not.toHaveBeenCalled();
  });

  it.each([
    "agent:main:cron:job1",
    "agent:main:subagent:abc",
    "agent:main:acp:worker1",
    "agent:main:harness:run1",
    "agent:main:incognito:tmp1",
    "agent:main:dashboard:incognito-tmp1",
    "agent:main:internal-session-effects:fx1",
    "agent:main:dashboard:view1",
    "agent:main:hook:webhook1",
  ])("skips reserved source session key %s without invoking hook", async (sessionKey) => {
    const handler = vi.fn(async () => ({ sessionKeyOverride: "agent:main:project:demo" }));
    registerBeforeSessionRouteHook(handler);
    const ctx = {
      SessionKey: sessionKey,
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).toBe(ctx);
    expect(handler).not.toHaveBeenCalled();
  });

  it("skips internal turns, non-external provenance, command targets, and plugin bindings", async () => {
    const handler = vi.fn(async () => ({ sessionKeyOverride: "agent:main:project:demo" }));
    registerBeforeSessionRouteHook(handler);

    const internalTurnCtx = {
      SessionKey: "agent:main:main",
      Body: "internal",
      Provider: "telegram",
      InternalTurnSource: "event",
    } as FinalizedMsgContext;
    expect(await maybeApplyBeforeSessionRouteHook(internalTurnCtx, {} as OpenClawConfig)).toBe(
      internalTurnCtx,
    );

    const internalProvenanceCtx = {
      SessionKey: "agent:main:main",
      Body: "system",
      Provider: "telegram",
      InputProvenance: { kind: "internal_system" },
    } as FinalizedMsgContext;
    expect(
      await maybeApplyBeforeSessionRouteHook(internalProvenanceCtx, {} as OpenClawConfig),
    ).toBe(internalProvenanceCtx);

    const commandTargetCtx = {
      SessionKey: "agent:main:main",
      CommandSource: "native",
      CommandTargetSessionKey: "agent:main:other",
      Body: "/status",
      Provider: "telegram",
    } as FinalizedMsgContext;
    expect(await maybeApplyBeforeSessionRouteHook(commandTargetCtx, {} as OpenClawConfig)).toBe(
      commandTargetCtx,
    );

    const routeWithPluginBinding = withConversationBindingRouteFacts(
      { sessionKey: "agent:main:main", agentId: "main" },
      {
        kind: "plugin",
        pluginId: "demo-plugin",
        pluginRoot: "/tmp/demo",
        binding: {
          bindingId: "b1",
          targetSessionKey: "agent:main:main",
          targetKind: "session",
          conversation: { channel: "telegram", accountId: "default", conversationId: "c1" },
          status: "active",
          boundAt: Date.now(),
        },
      },
      "main",
      { channel: "telegram", accountId: "default", conversationId: "c1" },
    );
    const pluginBoundCtx = {
      SessionKey: "agent:main:main",
      AgentId: "main",
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;
    copyConversationBindingRouteFacts(routeWithPluginBinding, pluginBoundCtx);
    expect(await maybeApplyBeforeSessionRouteHook(pluginBoundCtx, {} as OpenClawConfig)).toBe(
      pluginBoundCtx,
    );

    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves finalized marker, admission evidence, local ingress, child publication, and requester refusal", async () => {
    registerBeforeSessionRouteHook(async () => ({
      sessionKeyOverride: "agent:main:project:demo",
    }));

    const ctx = finalizeInboundContext({
      SessionKey: "agent:main:main",
      Body: "route me",
      Provider: "telegram",
      Surface: "telegram",
      AccountId: "default",
      SenderId: "u-1",
      To: "telegram:123",
      From: "telegram:u-1",
      ChatType: "direct",
    }) as FinalizedMsgContext;

    // Bind requester refusal while OriginatingChannel is still undefined to test 5-tuple preservation.
    bindRequesterProfile(ctx, {
      id: "profile-1",
      displayName: "Operator",
      operatorAuthority: { state: "denied", refusal: "access-ended" },
      isCurrent: () => false,
    });

    const audit = createChannelAdmissionAudit({ enabled: true });
    const fakeGateway = { channelAdmissionAudit: audit } as never;
    const resolver = () => fakeGateway;
    const owner = {
      channelId: "telegram",
      isLive: () => true,
      resolveGatewayContext: resolver,
    };
    const ingress = recordChannelIngressResolution({
      result: {
        ingress: { admission: "dispatch" },
        state: {
          accountId: "default",
          channelId: "telegram",
          conversationKind: "direct",
          event: "message",
          routeFacts: [],
        },
      } as never,
      owner,
      channelId: "telegram",
      accountId: "default",
      rawPrincipalRef: "u-1",
      participantOutcomeAffecting: true,
      identifierAuthentication: "affected",
      scope: {
        conversation: { kind: "direct", id: "123" },
        contextBinding: {
          agentId: "main",
          sessionKey: "agent:main:main",
          inboundEventKind: "user_request",
        },
      } as never,
    });
    const { preparation } = prepareHostChannelContextAdmissionEvidence({
      owner,
      channelId: "telegram",
      ingress,
    });
    bindHostChannelContextAdmissionEvidence({ context: ctx, preparation });
    const originalEvidence = readChannelContextAdmissionEvidence(ctx);
    expect(originalEvidence).toBeDefined();
    expect(readChannelContextGatewayContextResolver(ctx)).toBe(resolver);

    const localIngress = { kind: "local-test" } as unknown as GatewayLocalUserIngress;
    attachGatewayLocalUserIngress(ctx, localIngress);
    bindChildSessionPublication(ctx, "agent:main:main", () => {});

    const routed = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(routed).not.toBe(ctx);
    expect(routed.SessionKey).toBe("agent:main:project:demo");
    expect(routed.OriginatingChannel).toBeUndefined();
    expect(routed.OriginatingTo).toBe("telegram:123");
    expect(isFinalizedInboundContext(routed)).toBe(true);
    expect(readChannelContextAdmissionEvidence(routed)).toBe(originalEvidence);
    expect(readChannelContextGatewayContextResolver(routed)).toBe(resolver);
    expect(getGatewayLocalUserIngress(routed)).toBe(localIngress);
    expect(readChannelOperatorRefusal(routed)).toBeDefined();
    const pubSymbol = Object.getOwnPropertySymbols(routed).find((s) =>
      String(s).includes("childSessionPublication"),
    );
    expect(pubSymbol).toBeDefined();
    expect(
      (routed as Record<symbol, { requesterSessionKey?: string }>)[pubSymbol!]?.requesterSessionKey,
    ).toBe("agent:main:project:demo");
  });

  it("ignores whitespace-only sessionKeyOverride from earlier hooks so a later hook wins", async () => {
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push(
      {
        pluginId: "blank-router",
        hookName: "before_session_route",
        handler: async () => ({ sessionKeyOverride: "   " }),
        priority: 10,
        source: "test",
      },
      {
        pluginId: "real-router",
        hookName: "before_session_route",
        handler: async () => ({ sessionKeyOverride: "agent:main:project:demo" }),
        priority: 0,
        source: "test",
      },
    );
    initializeGlobalHookRunner(registry);
    const ctx = {
      SessionKey: "agent:main:main",
      Body: "route me",
      Provider: "telegram",
      To: "telegram:123",
    } as FinalizedMsgContext;

    const routed = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(routed.SessionKey).toBe("agent:main:project:demo");
  });
});
