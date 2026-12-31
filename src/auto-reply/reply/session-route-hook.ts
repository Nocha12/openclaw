import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { rebindChannelContextAdmissionEvidenceForSessionRoute } from "../../channels/message-access/admission-evidence.js";
import { rebindChildSessionPublicationForSessionRoute } from "../../channels/message-access/child-session-publication.js";
import { isInternalSessionEffectsKey } from "../../config/sessions/internal-session-key.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { transferGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { getGlobalHookRunnerRegistry } from "../../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner, getGlobalPluginRegistry } from "../../plugins/hook-runner-global.js";
import { isPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { isAgentHarnessSessionKey } from "../../sessions/agent-harness-session-key.js";
import {
  isAcpSessionKey,
  isCronRunSessionKey,
  isCronSessionKey,
  isDashboardSessionKey,
  isOneShotRunSessionKey,
  isSubagentSessionKey,
} from "../../sessions/session-key-utils.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import { hasBoundRequesterProfile } from "../requester-profile.js";
import type { FinalizedMsgContext } from "../templating.js";
import { copyFinalizedInboundContextMarker } from "./inbound-context.js";

const VALID_OVERRIDE_RE = /^agent:[a-z0-9_-]+:[a-z0-9:_-]{1,120}$/;
const RESERVED_SCOPE_SEGMENT_RE = /:(?:hook|incognito):/i;

function isReservedSessionRouteKey(sessionKey: string): boolean {
  return (
    RESERVED_SCOPE_SEGMENT_RE.test(sessionKey) ||
    isSubagentSessionKey(sessionKey) ||
    isCronSessionKey(sessionKey) ||
    isCronRunSessionKey(sessionKey) ||
    isOneShotRunSessionKey(sessionKey) ||
    isAcpSessionKey(sessionKey) ||
    isAgentHarnessSessionKey(sessionKey) ||
    isIncognitoSessionKey(sessionKey) ||
    isInternalSessionEffectsKey(sessionKey) ||
    isDashboardSessionKey(sessionKey)
  );
}

export function sanitizeSessionRouteOverride(params: {
  agentId: string;
  currentSessionKey: string;
  override?: string;
}): string | undefined {
  const candidate = params.override?.trim().toLowerCase();
  if (!candidate) {
    return undefined;
  }
  if (!VALID_OVERRIDE_RE.test(candidate)) {
    return undefined;
  }
  const expectedPrefix = `agent:${params.agentId.trim().toLowerCase()}:`;
  if (!candidate.startsWith(expectedPrefix)) {
    return undefined;
  }
  if (isReservedSessionRouteKey(candidate)) {
    return undefined;
  }
  if (candidate === params.currentSessionKey.trim().toLowerCase()) {
    return undefined;
  }
  return candidate;
}

function hasRegisteredBeforeSessionRouteHook(): boolean {
  const liveRegistry = getGlobalHookRunnerRegistry();
  if (liveRegistry) {
    return (
      Array.isArray(liveRegistry.typedHooks) &&
      liveRegistry.typedHooks.some((hook) => hook.hookName === "before_session_route")
    );
  }
  const globalRegistry = getGlobalPluginRegistry();
  if (!globalRegistry || isPluginRegistryRetired(globalRegistry as PluginRegistry)) {
    return false;
  }
  return (
    Array.isArray(globalRegistry.typedHooks) &&
    globalRegistry.typedHooks.some((hook) => hook.hookName === "before_session_route")
  );
}

export async function maybeApplyBeforeSessionRouteHook(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): Promise<FinalizedMsgContext> {
  if (
    ctx.InternalTurnSource !== undefined ||
    (ctx.InputProvenance !== undefined && ctx.InputProvenance.kind !== "external_user")
  ) {
    return ctx;
  }
  if (
    resolveCommandTurnTargetSessionKey(ctx) !== undefined ||
    (typeof ctx.CommandTargetSessionKey === "string" &&
      ctx.CommandTargetSessionKey.trim().length > 0)
  ) {
    return ctx;
  }
  const bindingFacts = readConversationBindingRouteFacts(ctx);
  if (bindingFacts?.kind === "plugin" || bindingFacts?.kind === "agent") {
    return ctx;
  }
  const rawSessionKey = typeof ctx.SessionKey === "string" ? ctx.SessionKey.trim() : "";
  if (!rawSessionKey || isReservedSessionRouteKey(rawSessionKey)) {
    return ctx;
  }
  if (!hasRegisteredBeforeSessionRouteHook()) {
    return ctx;
  }
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_session_route")) {
    return ctx;
  }
  const agentId = resolveSessionAgentId({
    sessionKey: rawSessionKey,
    config: cfg,
    fallbackAgentId: (ctx as { AgentId?: string }).AgentId,
  });
  const channel = ctx.Surface ?? ctx.Provider;
  const content =
    typeof ctx.BodyForCommands === "string" && ctx.BodyForCommands.trim()
      ? ctx.BodyForCommands
      : typeof ctx.RawBody === "string" && ctx.RawBody.trim()
        ? ctx.RawBody
        : typeof ctx.Body === "string"
          ? ctx.Body
          : "";
  try {
    const result = await hookRunner.runBeforeSessionRoute(
      {
        content,
        rawBody: typeof ctx.RawBody === "string" ? ctx.RawBody : undefined,
        replyToBody: typeof ctx.ReplyToBody === "string" ? ctx.ReplyToBody : undefined,
        channel,
        accountId: ctx.AccountId,
        senderId: ctx.SenderId,
        isGroup: ctx.ChatType === "group" || ctx.ChatType === "channel",
        threadId: ctx.MessageThreadId,
        sessionKey: rawSessionKey,
      },
      {
        agentId,
        channelId: channel,
        accountId: ctx.AccountId,
        sessionKey: rawSessionKey,
        senderId: ctx.SenderId,
      },
    );
    const override = sanitizeSessionRouteOverride({
      agentId,
      currentSessionKey: rawSessionKey,
      override: result?.sessionKeyOverride,
    });
    if (!override) {
      return ctx;
    }
    const preserveRequesterBinding =
      ctx.OriginatingChannel === undefined && hasBoundRequesterProfile(ctx);
    const routedCtx: FinalizedMsgContext = {
      ...ctx,
      SessionKey: override,
      ...(ctx.OriginatingChannel === undefined && !preserveRequesterBinding && channel !== undefined
        ? { OriginatingChannel: channel as FinalizedMsgContext["OriginatingChannel"] }
        : {}),
      ...(ctx.OriginatingTo === undefined && (ctx.To ?? ctx.From) !== undefined
        ? { OriginatingTo: ctx.To ?? ctx.From }
        : {}),
    };
    rebindChannelContextAdmissionEvidenceForSessionRoute(ctx, routedCtx);
    rebindChildSessionPublicationForSessionRoute(routedCtx, override);
    copyFinalizedInboundContextMarker(ctx, routedCtx);
    transferGatewayLocalUserIngress(ctx, routedCtx);
    return routedCtx;
  } catch {
    return ctx;
  }
}
