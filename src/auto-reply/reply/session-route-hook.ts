import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getGlobalHookRunnerRegistry } from "../../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner, getGlobalPluginRegistry } from "../../plugins/hook-runner-global.js";
import type { FinalizedMsgContext } from "../templating.js";

const VALID_OVERRIDE_RE = /^agent:[a-z0-9_-]+:[a-z0-9:_-]{1,120}$/;
const RESERVED_SCOPE_RE = /:(?:subagent|cron|hook):/i;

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
  if (RESERVED_SCOPE_RE.test(candidate)) {
    return undefined;
  }
  if (candidate === params.currentSessionKey.trim().toLowerCase()) {
    return undefined;
  }
  return candidate;
}

function hasRegisteredBeforeSessionRouteHook(): boolean {
  const registry = getGlobalHookRunnerRegistry() ?? getGlobalPluginRegistry();
  return (
    Array.isArray(registry?.typedHooks) &&
    registry.typedHooks.some((hook) => hook.hookName === "before_session_route")
  );
}

export async function maybeApplyBeforeSessionRouteHook(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): Promise<FinalizedMsgContext> {
  const rawSessionKey = typeof ctx.SessionKey === "string" ? ctx.SessionKey.trim() : "";
  if (!rawSessionKey || RESERVED_SCOPE_RE.test(rawSessionKey)) {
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
    return {
      ...ctx,
      SessionKey: override,
      OriginatingChannel: ctx.OriginatingChannel ?? (channel as typeof ctx.OriginatingChannel),
      OriginatingTo: ctx.OriginatingTo ?? ctx.To ?? ctx.From,
    };
  } catch {
    return ctx;
  }
}
