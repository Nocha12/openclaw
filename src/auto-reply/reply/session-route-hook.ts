import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { rebindChannelContextAdmissionEvidenceForSessionRoute } from "../../channels/message-access/admission-evidence.js";
import { rebindChildSessionPublicationForSessionRoute } from "../../channels/message-access/child-session-publication.js";
import { isInternalSessionEffectsKey } from "../../config/sessions/internal-session-key.js";
import { isSyntheticSessionMaintenanceKey } from "../../config/sessions/store-maintenance-activity.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { transferGatewayLocalUserIngress } from "../../gateway/local-user-ingress.js";
import { getGlobalHookRunnerRegistry } from "../../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner, getGlobalPluginRegistry } from "../../plugins/hook-runner-global.js";
import { isPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import {
  isUnscopedSessionKeySentinel,
  normalizeAgentIdSelectorStrict,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { isExternalHookSession } from "../../security/external-content-source.js";
import { isAgentHarnessSessionKey } from "../../sessions/agent-harness-session-key.js";
import { readDirectChannelInputProvenance } from "../../sessions/channel-input-origin.js";
import {
  isAcpSessionKey,
  isCronRunSessionKey,
  isCronSessionKey,
  isDashboardSessionKey,
  isDreamingNarrativeSessionStoreKey,
  isOneShotRunSessionKey,
  isSubagentSessionKey,
} from "../../sessions/session-key-utils.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { isReservedGitHubPublicationSessionKey } from "../../shared/session-list-visibility.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import { hasBoundRequesterProfile, readChannelOperatorRefusal } from "../requester-profile.js";
import type { FinalizedMsgContext } from "../templating.js";
import { copyFinalizedInboundContextMarker } from "./inbound-context.js";
import { resolveDispatchConversationBinding } from "./session-conversation-binding.js";

const VALID_OVERRIDE_RE = /^agent:[a-z0-9][a-z0-9_-]{0,63}:[a-z0-9_-]+(?::[a-z0-9_-]+)*$/;
const MAX_OVERRIDE_REST_LEN = 120;
const RESERVED_SCOPE_SEGMENT_RE =
  /(?:^|:)(?:subagent|cron|hook|incognito|acp|acp-bridge|harness|dashboard|internal-session-effects|node|heartbeat|active-memory|boot|global|sessions)(?::|$)/i;
const RESERVED_REST_SEGMENT_RE = /(?:^|:)(?:agent|explicit|unknown)(?::|$)/i;

function isReservedSessionRouteKey(sessionKey: string): boolean {
  const normalized = sessionKey.trim().toLowerCase();
  if (!normalized || isUnscopedSessionKeySentinel(normalized)) {
    return true;
  }
  const parsed = parseAgentSessionKey(normalized);
  if (parsed && RESERVED_REST_SEGMENT_RE.test(parsed.rest)) {
    return true;
  }
  return (
    RESERVED_SCOPE_SEGMENT_RE.test(normalized) ||
    isSubagentSessionKey(normalized) ||
    isCronSessionKey(normalized) ||
    isCronRunSessionKey(normalized) ||
    isOneShotRunSessionKey(normalized) ||
    isAcpSessionKey(normalized) ||
    isAgentHarnessSessionKey(normalized) ||
    isIncognitoSessionKey(normalized) ||
    isInternalSessionEffectsKey(normalized) ||
    isDashboardSessionKey(normalized) ||
    isSyntheticSessionMaintenanceKey(normalized) ||
    isExternalHookSession(normalized) ||
    isDreamingNarrativeSessionStoreKey(normalized) ||
    isReservedGitHubPublicationSessionKey(normalized)
  );
}

export function sanitizeSessionRouteOverride(params: {
  agentId: string;
  currentSessionKey: string;
  override?: string;
}): string | undefined {
  const candidate = params.override?.trim().toLowerCase();
  if (!candidate || !VALID_OVERRIDE_RE.test(candidate)) {
    return undefined;
  }
  const strictAgent = normalizeAgentIdSelectorStrict(params.agentId);
  if (!strictAgent.ok) {
    return undefined;
  }
  const normalizedAgentId = strictAgent.value;
  const parsedCurrent = parseAgentSessionKey(params.currentSessionKey.trim());
  if (parsedCurrent && parsedCurrent.agentId !== normalizedAgentId) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(candidate);
  if (
    !parsed ||
    parsed.agentId !== normalizedAgentId ||
    parsed.rest.length > MAX_OVERRIDE_REST_LEN
  ) {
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
    (ctx.InputProvenance !== undefined &&
      (ctx.InputProvenance.kind !== "external_user" || Boolean(ctx.InputProvenance.sourceTool)))
  ) {
    return ctx;
  }
  if (readChannelOperatorRefusal(ctx) !== undefined) {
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
  if (bindingFacts !== undefined && bindingFacts.kind !== "none") {
    return ctx;
  }
  const runtimePolicySessionKey = (ctx as { RuntimePolicySessionKey?: unknown })
    .RuntimePolicySessionKey;
  if (typeof runtimePolicySessionKey === "string" && runtimePolicySessionKey.trim().length > 0) {
    return ctx;
  }
  const rawSessionKey = typeof ctx.SessionKey === "string" ? ctx.SessionKey.trim() : "";
  const parsedSource = rawSessionKey ? parseAgentSessionKey(rawSessionKey) : null;
  const strictSourceAgent = parsedSource
    ? normalizeAgentIdSelectorStrict(parsedSource.agentId)
    : null;
  if (
    !rawSessionKey ||
    !parsedSource ||
    !strictSourceAgent?.ok ||
    strictSourceAgent.value !== parsedSource.agentId ||
    isReservedSessionRouteKey(rawSessionKey)
  ) {
    return ctx;
  }
  if (!hasRegisteredBeforeSessionRouteHook()) {
    return ctx;
  }
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_session_route")) {
    return ctx;
  }
  if (bindingFacts === undefined) {
    try {
      const liveBinding = await resolveDispatchConversationBinding(cfg, ctx);
      if (liveBinding !== null) {
        return ctx;
      }
    } catch {
      return ctx;
    }
  }
  const agentId = resolveSessionAgentId({
    sessionKey: rawSessionKey,
    config: cfg,
    fallbackAgentId: (ctx as { AgentId?: string }).AgentId,
  });
  if (agentId !== strictSourceAgent.value) {
    return ctx;
  }
  const channel = ctx.Surface ?? ctx.Provider;
  const fallbackTo = ctx.To ?? ctx.From;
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
    const preserveOriginatingChannelBinding =
      ctx.OriginatingChannel == null &&
      (hasBoundRequesterProfile(ctx) || readDirectChannelInputProvenance(ctx) !== undefined);
    const routedCtx: FinalizedMsgContext = {
      ...ctx,
      SessionKey: override,
      ...(ctx.OriginatingChannel == null && !preserveOriginatingChannelBinding && channel != null
        ? { OriginatingChannel: channel as FinalizedMsgContext["OriginatingChannel"] }
        : {}),
      ...(ctx.OriginatingTo == null && fallbackTo != null ? { OriginatingTo: fallbackTo } : {}),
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
