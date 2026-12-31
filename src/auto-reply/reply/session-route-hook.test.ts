import { afterEach, describe, expect, it, vi } from "vitest";
import {
  copyConversationBindingRouteFacts,
  withConversationBindingRouteFacts,
} from "../../channels/conversation-binding-route-facts.js";
import { finalizedContextScopeKeyMatchesForSessionRoute } from "../../channels/message-access/admission-evidence-scope-key.js";
import {
  bindHostChannelContextAdmissionEvidence,
  createChannelAdmissionAudit,
  prepareHostChannelContextAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  readChannelContextGatewayContextResolver,
  rebindChannelContextAdmissionEvidenceForSessionRoute,
  recordChannelIngressResolution,
} from "../../channels/message-access/admission-evidence.js";
import {
  bindChildSessionPublication,
  rebindChildSessionPublicationForSessionRoute,
} from "../../channels/message-access/child-session-publication.js";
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
import {
  markDirectChannelUserMessage,
  readDirectChannelInputProvenance,
} from "../../sessions/channel-input-origin.js";
import {
  bindRequesterProfile,
  getRequesterProfile,
  readChannelOperatorRefusal,
} from "../requester-profile.js";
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
  handler: (event: {
    sessionKey: string;
  }) => Promise<{ sessionKeyOverride?: string; projectId?: unknown } | undefined>,
  priority = 0,
  registry = createEmptyPluginRegistry(),
) {
  registry.typedHooks.push({
    pluginId: "test-router",
    hookName: "before_session_route",
    handler: handler as never,
    priority,
    source: "test",
  });
  initializeGlobalHookRunner(registry);
  return registry;
}

function makeAdmittedContext(overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  }) as FinalizedMsgContext;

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
  return { ctx, resolver };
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
    "agent:main::subagent:abc",
    "agent:main::cron:job1",
    "agent:main::acp:worker1",
    "agent:main::harness:run1",
    "agent:main::dashboard:incognito-tmp1",
    "agent:main::project:demo",
    "agent:main:project:demo:",
    "agent:main:subagent:abc",
    "agent:main:project:subagent:abc",
    "agent:main:cron:job1",
    "agent:main:hook",
    "agent:main:hook:webhook1",
    "agent:main:acp:worker1",
    "agent:main:acp-bridge:1",
    "agent:main:harness:run1",
    "agent:main:incognito",
    "agent:main:incognito:tmp1",
    "agent:main:dashboard:incognito-tmp1",
    "agent:main:internal-session-effects:fx1",
    "agent:main:dashboard:view1",
    "agent:main:node:1",
    "agent:main:heartbeat",
    "agent:main:active-memory:0123456789ab",
    "agent:main:boot",
    "agent:main:global",
    "agent:main:sessions",
    "agent:main:agent:other:main",
    "agent:main:project:agent:other",
    "agent:main:explicit:sess1",
    "agent:main:unknown",
    "agent:main:project:bad space",
  ])("rejects reserved, malformed, or invalid override %s", (override) => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:main:main",
        override,
      }),
    ).toBeUndefined();
  });

  it("rejects empty/unrepresentable/mismatched agentId selectors and invalid agentId format", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "",
        currentSessionKey: "agent:work:main",
        override: "agent:main:project:demo",
      }),
    ).toBeUndefined();
    expect(
      sanitizeSessionRouteOverride({
        agentId: "!!!",
        currentSessionKey: "agent:work:main",
        override: "agent:main:project:demo",
      }),
    ).toBeUndefined();
    expect(
      sanitizeSessionRouteOverride({
        agentId: "-work",
        currentSessionKey: "agent:-work:main",
        override: "agent:work:project:demo",
      }),
    ).toBeUndefined();
    expect(
      sanitizeSessionRouteOverride({
        agentId: "main",
        currentSessionKey: "agent:work:main",
        override: "agent:main:project:demo",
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
    "cron:job1",
    "agent:main:subagent:abc",
    "agent:main:acp:worker1",
    "agent:main:acp-bridge:1",
    "agent:main:harness:run1",
    "agent:main:incognito:tmp1",
    "agent:main:dashboard:incognito-tmp1",
    "agent:main:internal-session-effects:fx1",
    "AGENT:main:INTERNAL-SESSION-EFFECTS:fx1",
    "agent:main:dashboard:view1",
    "agent:main:hook:webhook1",
    "hook:gmail:123",
    "agent:main:heartbeat",
    "agent:main:node:1",
    "agent:main::malformed",
    "global",
    "unknown",
    "main",
    "telegram:direct:123",
    "agent:main:boot:startup1",
    "agent:main:sessions",
    "agent:main:agent:other:main",
    "agent:main:explicit:sess1",
    "agent:main:unknown",
  ])(
    "skips reserved or malformed source session key %s without invoking hook",
    async (sessionKey) => {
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
    },
  );

  it("skips internal turns, sessions_send relays, operator refusals, command targets, and non-none bindings", async () => {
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

    const relayedTurnCtx = {
      SessionKey: "agent:main:main",
      Body: "relayed",
      Provider: "telegram",
      InputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
    } as FinalizedMsgContext;
    expect(await maybeApplyBeforeSessionRouteHook(relayedTurnCtx, {} as OpenClawConfig)).toBe(
      relayedTurnCtx,
    );

    const refusedOperatorCtx = {
      SessionKey: "agent:main:main",
      Body: "denied",
      Provider: "telegram",
      SenderId: "u-1",
    } as FinalizedMsgContext;
    bindRequesterProfile(refusedOperatorCtx, {
      id: "profile-denied",
      displayName: "Denied",
      operatorAuthority: { state: "denied", refusal: "access-ended" },
      isCurrent: () => false,
    });
    expect(readChannelOperatorRefusal(refusedOperatorCtx)).toBeDefined();
    expect(await maybeApplyBeforeSessionRouteHook(refusedOperatorCtx, {} as OpenClawConfig)).toBe(
      refusedOperatorCtx,
    );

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

    const routeWithUnavailableBinding = withConversationBindingRouteFacts(
      { sessionKey: "agent:main:main", agentId: "main" },
      { kind: "unavailable" },
      "main",
      { channel: "telegram", accountId: "default", conversationId: "c1" },
    );
    const unavailableBoundCtx = {
      SessionKey: "agent:main:main",
      AgentId: "main",
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;
    copyConversationBindingRouteFacts(routeWithUnavailableBinding, unavailableBoundCtx);
    expect(await maybeApplyBeforeSessionRouteHook(unavailableBoundCtx, {} as OpenClawConfig)).toBe(
      unavailableBoundCtx,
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

  it("preserves finalized marker, admission evidence, local ingress, child publication, and active requester profile", async () => {
    registerBeforeSessionRouteHook(async () => ({
      sessionKeyOverride: "agent:main:project:demo",
    }));

    const { ctx, resolver } = makeAdmittedContext();
    bindRequesterProfile(ctx, {
      id: "profile-1",
      displayName: "Operator",
      isCurrent: () => true,
    });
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
    expect(getRequesterProfile(routed)?.id).toBe("profile-1");

    const pubSymbol = Object.getOwnPropertySymbols(routed).find((s) =>
      String(s).includes("childSessionPublication"),
    );
    expect(pubSymbol).toBeDefined();
    expect(
      (routed as Record<symbol, { requesterSessionKey?: string }>)[pubSymbol!]?.requesterSessionKey,
    ).toBe("agent:main:project:demo");
  });

  it("preserves admission evidence when Surface/To are null and never backfills null", async () => {
    registerBeforeSessionRouteHook(async () => ({
      sessionKeyOverride: "agent:main:project:demo",
    }));

    const { ctx, resolver } = makeAdmittedContext({
      Surface: null,
      Provider: "telegram",
      To: null,
      From: "telegram:u-1",
    });
    const originalEvidence = readChannelContextAdmissionEvidence(ctx);
    const routed = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(routed.OriginatingChannel).toBe("telegram");
    expect(routed.OriginatingTo).toBe("telegram:u-1");
    expect(readChannelContextAdmissionEvidence(routed)).toBe(originalEvidence);
    expect(readChannelContextGatewayContextResolver(routed)).toBe(resolver);

    const nullFallbackCtx = {
      SessionKey: "agent:main:main",
      Body: "hello",
      Surface: null,
      Provider: null,
      To: null,
      From: null,
    } as unknown as FinalizedMsgContext;
    const routedNull = await maybeApplyBeforeSessionRouteHook(
      nullFallbackCtx,
      {} as OpenClawConfig,
    );
    expect(routedNull.SessionKey).toBe("agent:main:project:demo");
    expect(routedNull.OriginatingChannel).toBeUndefined();
    expect(routedNull.OriginatingTo).toBeUndefined();
  });

  it("enforces same-agent, single-pass proxy reads, and incognito defense-in-depth in helper exports", () => {
    expect(
      finalizedContextScopeKeyMatchesForSessionRoute(
        { SessionKey: "agent:main:main", Provider: "telegram" },
        { SessionKey: "agent:other:project:demo", Provider: "telegram" },
      ),
    ).toBe(false);

    const { ctx } = makeAdmittedContext();
    const target = { ...ctx, SessionKey: "agent:main:project:demo" };
    let targetSessionKeyReads = 0;
    const targetProxy = new Proxy(target, {
      getOwnPropertyDescriptor(obj, prop) {
        if (prop === "SessionKey") {
          targetSessionKeyReads += 1;
        }
        return Reflect.getOwnPropertyDescriptor(obj, prop);
      },
    });
    rebindChannelContextAdmissionEvidenceForSessionRoute(ctx, targetProxy);
    expect(targetSessionKeyReads).toBe(1);

    const incognitoHost: Record<symbol, unknown> = {};
    bindChildSessionPublication(incognitoHost, "agent:main:dashboard:incognito-1", () => {});
    rebindChildSessionPublicationForSessionRoute(incognitoHost, "agent:main:project:demo");
    const pubSym = Object.getOwnPropertySymbols(incognitoHost)[0]!;
    expect((incognitoHost[pubSym] as { requesterSessionKey: string }).requesterSessionKey).toBe(
      "agent:main:dashboard:incognito-1",
    );

    const crossAgentHost: Record<symbol, unknown> = {};
    bindChildSessionPublication(crossAgentHost, "agent:main:main", () => {});
    rebindChildSessionPublicationForSessionRoute(crossAgentHost, "agent:other:project:demo");
    expect((crossAgentHost[pubSym] as { requesterSessionKey: string }).requesterSessionKey).toBe(
      "agent:main:main",
    );
  });

  it("skips pre-pinned RuntimePolicySessionKey and non-canonical source agentId keys", async () => {
    const handler = vi.fn(async () => ({ sessionKeyOverride: "agent:main:project:demo" }));
    registerBeforeSessionRouteHook(handler);

    const pinnedPolicyCtx = {
      SessionKey: "agent:main:main",
      RuntimePolicySessionKey: "agent:main:group:thread-1",
      Body: "digest",
      Provider: "telegram",
    } as FinalizedMsgContext;
    expect(await maybeApplyBeforeSessionRouteHook(pinnedPolicyCtx, {} as OpenClawConfig)).toBe(
      pinnedPolicyCtx,
    );

    for (const badKey of [
      "agent:!!!:main",
      "agent:-work:main",
      "agent:ops 中文:main",
      `agent:${"a".repeat(65)}:main`,
    ]) {
      const badCtx = {
        SessionKey: badKey,
        Body: "hello",
        Provider: "telegram",
      } as FinalizedMsgContext;
      expect(await maybeApplyBeforeSessionRouteHook(badCtx, {} as OpenClawConfig)).toBe(badCtx);
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves direct channel user message 5-tuple provenance when OriginatingChannel is undefined", async () => {
    registerBeforeSessionRouteHook(async () => ({
      sessionKeyOverride: "agent:main:project:demo",
    }));
    const ctx = {
      SessionKey: "agent:main:main",
      Body: "hello",
      RawBody: "hello",
      Provider: "telegram",
      Surface: "telegram",
      AccountId: "default",
      SenderId: "u-1",
      MessageSid: "msg-1",
      To: "telegram:123",
    } as FinalizedMsgContext;
    markDirectChannelUserMessage(ctx);
    expect(readDirectChannelInputProvenance(ctx)).toEqual({ kind: "external_user" });

    const routed = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(routed.SessionKey).toBe("agent:main:project:demo");
    expect(routed.OriginatingChannel).toBeUndefined();
    expect(readDirectChannelInputProvenance(routed)).toEqual({ kind: "external_user" });
  });

  it("ignores blank overrides and non-string fields from earlier hooks without throwing", async () => {
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push(
      {
        pluginId: "blank-router",
        hookName: "before_session_route",
        handler: async () => ({ sessionKeyOverride: "   ", projectId: 123 as never }),
        priority: 10,
        source: "test",
      },
      {
        pluginId: "real-router",
        hookName: "before_session_route",
        handler: async () => ({ sessionKeyOverride: "agent:main:project:demo", projectId: "demo" }),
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
