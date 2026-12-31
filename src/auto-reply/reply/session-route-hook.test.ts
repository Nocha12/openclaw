import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import type { FinalizedMsgContext } from "../templating.js";
import {
  maybeApplyBeforeSessionRouteHook,
  sanitizeSessionRouteOverride,
} from "./session-route-hook.js";

afterEach(() => {
  resetGlobalHookRunner();
  vi.restoreAllMocks();
});

describe("sanitizeSessionRouteOverride", () => {
  it("accepts a same-agent project session override", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:secretary:project:cash-mission",
      }),
    ).toBe("agent:secretary:project:cash-mission");
  });

  it("rejects cross-agent session overrides", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:health:project:cash-mission",
      }),
    ).toBeUndefined();
  });

  it("rejects reserved subagent, cron, and hook scopes or invalid characters", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:secretary:subagent:abc",
      }),
    ).toBeUndefined();
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:secretary:cron:job1",
      }),
    ).toBeUndefined();
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:secretary:project:bad space",
      }),
    ).toBeUndefined();
  });

  it("returns undefined when override matches current sessionKey", () => {
    expect(
      sanitizeSessionRouteOverride({
        agentId: "secretary",
        currentSessionKey: "agent:secretary:main",
        override: "agent:secretary:main",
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
      SessionKey: "agent:secretary:main",
      Body: "hello",
      Provider: "telegram",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).toBe(ctx);
    expect(hasHooksSpy).not.toHaveBeenCalled();
  });

  it("skips reserved cron/subagent scopes without invoking registered route hooks", async () => {
    const registry = createEmptyPluginRegistry();
    const handler = vi.fn(async () => ({ sessionKeyOverride: "agent:secretary:project:demo" }));
    registry.typedHooks.push({
      pluginId: "test-router",
      hookName: "before_session_route",
      handler,
      priority: 0,
      source: "test",
    });
    initializeGlobalHookRunner(registry);
    const ctx = {
      SessionKey: "agent:secretary:cron:job1",
      Body: "scheduled",
      Provider: "telegram",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).toBe(ctx);
    expect(handler).not.toHaveBeenCalled();
  });

  it("applies a valid override when before_session_route is registered", async () => {
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "test-router",
      hookName: "before_session_route",
      handler: async () => ({ sessionKeyOverride: "agent:secretary:project:demo" }),
      priority: 0,
      source: "test",
    });
    initializeGlobalHookRunner(registry);
    const ctx = {
      SessionKey: "agent:secretary:main",
      Body: "route me",
      Provider: "telegram",
      To: "telegram:123",
    } as FinalizedMsgContext;

    const result = await maybeApplyBeforeSessionRouteHook(ctx, {} as OpenClawConfig);
    expect(result).not.toBe(ctx);
    expect(result.SessionKey).toBe("agent:secretary:project:demo");
    expect(result.OriginatingChannel).toBe("telegram");
    expect(result.OriginatingTo).toBe("telegram:123");
  });
});
