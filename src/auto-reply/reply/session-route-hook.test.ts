import { describe, expect, it } from "vitest";
import { sanitizeSessionRouteOverride } from "./session-route-hook.js";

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
