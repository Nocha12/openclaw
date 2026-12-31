import { parseAgentSessionKey } from "../../routing/session-key.js";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "./runtime-types.js";

const MAX_CHANNEL_ADMISSION_SCOPE_BYTES = 32_768;
const MAX_CHANNEL_ADMISSION_SCOPE_NODES = 256;
const INVALID_SCOPE_VALUE = Symbol("invalid-channel-admission-scope-value");

function snapshotOwnedData(value: unknown, budget = { nodes: 0 }, depth = 0): unknown {
  budget.nodes += 1;
  if (budget.nodes > MAX_CHANNEL_ADMISSION_SCOPE_NODES || depth > 6) {
    return INVALID_SCOPE_VALUE;
  }
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : INVALID_SCOPE_VALUE;
  }
  if (typeof value !== "object") {
    return INVALID_SCOPE_VALUE;
  }
  let descriptors: ReturnType<typeof Object.getOwnPropertyDescriptors>;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
    if (
      Object.getOwnPropertySymbols(value).some(
        (key) => Object.getOwnPropertyDescriptor(value, key)?.enumerable,
      )
    ) {
      return INVALID_SCOPE_VALUE;
    }
  } catch {
    return INVALID_SCOPE_VALUE;
  }
  const keys = Object.keys(descriptors)
    .filter((key) => descriptors[key]?.enumerable)
    .toSorted();
  const entries: unknown[] = [];
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor || !("value" in descriptor)) {
      return INVALID_SCOPE_VALUE;
    }
    const captured = snapshotOwnedData(descriptor.value, budget, depth + 1);
    if (captured === INVALID_SCOPE_VALUE) {
      return INVALID_SCOPE_VALUE;
    }
    entries.push([key, captured]);
  }
  return Array.isArray(value) ? ["array", entries] : ["record", entries];
}

function stableOwnedScopeKey(value: unknown): string | undefined {
  const snapshot = snapshotOwnedData(value);
  if (snapshot === INVALID_SCOPE_VALUE) {
    return undefined;
  }
  try {
    const key = JSON.stringify(snapshot);
    return key.length <= MAX_CHANNEL_ADMISSION_SCOPE_BYTES ? key : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnPropertyDescriptor(
  value: object,
  key: PropertyKey,
): PropertyDescriptor | undefined | typeof INVALID_SCOPE_VALUE {
  try {
    return Object.getOwnPropertyDescriptor(value, key);
  } catch {
    return INVALID_SCOPE_VALUE;
  }
}

export function ownDataValue(value: object, key: PropertyKey): unknown {
  const descriptor = safeOwnPropertyDescriptor(value, key);
  if (descriptor === INVALID_SCOPE_VALUE) {
    return INVALID_SCOPE_VALUE;
  }
  if (!descriptor) {
    return undefined;
  }
  return "value" in descriptor ? descriptor.value : INVALID_SCOPE_VALUE;
}

export function publicResultScopeKey(result: ResolvedChannelMessageIngress): string | undefined {
  const stateValue = ownDataValue(result, "state");
  if (!stateValue || typeof stateValue !== "object") {
    return undefined;
  }
  const routeFacts = ownDataValue(stateValue, "routeFacts");
  if (!Array.isArray(routeFacts)) {
    return undefined;
  }
  const routeCount = ownDataValue(routeFacts, "length");
  if (typeof routeCount !== "number" || routeCount > MAX_CHANNEL_ADMISSION_SCOPE_NODES) {
    return undefined;
  }
  const routes: unknown[] = [];
  for (let index = 0; index < routeCount; index += 1) {
    const route = ownDataValue(routeFacts, String(index));
    if (!route || typeof route !== "object") {
      return undefined;
    }
    routes.push({
      id: ownDataValue(route, "id"),
      kind: ownDataValue(route, "kind"),
      gate: ownDataValue(route, "gate"),
      effect: ownDataValue(route, "effect"),
      precedence: ownDataValue(route, "precedence"),
      senderPolicy: ownDataValue(route, "senderPolicy"),
    });
  }
  return stableOwnedScopeKey({
    accountId: ownDataValue(stateValue, "accountId"),
    channelId: ownDataValue(stateValue, "channelId"),
    conversationKind: ownDataValue(stateValue, "conversationKind"),
    event: ownDataValue(stateValue, "event"),
    routeFacts: routes,
  });
}

const FINALIZED_CONTEXT_SCOPE_FIELDS = [
  "OriginatingChannel",
  "AccountId",
  "SenderId",
  "ChatType",
  "ChatId",
  "SessionKey",
  "AgentId",
  "DmScope",
  "ParentSessionKey",
  "ModelParentSessionKey",
  "MessageSid",
  "MessageSidFull",
  "ReplyToId",
  "ReplyToIdFull",
  "To",
  "From",
  "OriginatingTo",
  "ReplyDeliveryTo",
  "MessageThreadId",
  "NativeChannelId",
  "ThreadParentId",
  "InboundEventKind",
  "Provider",
  "Surface",
  "NativeDirectUserId",
] as const;

type FinalizedContextScopeField = (typeof FINALIZED_CONTEXT_SCOPE_FIELDS)[number];
type ScopeFieldSnapshot =
  | { state: "absent" }
  | { state: "present"; value: string | number | boolean | null | undefined };

export type FinalizedContextScopeSnapshot = Readonly<{
  scopeKey: string;
  fields: ReadonlyMap<FinalizedContextScopeField, ScopeFieldSnapshot>;
}>;

function readScopeField(
  context: object,
  key: FinalizedContextScopeField,
): { valid: true; snapshot: ScopeFieldSnapshot } | { valid: false } {
  const descriptor = safeOwnPropertyDescriptor(context, key);
  if (descriptor === INVALID_SCOPE_VALUE) {
    return { valid: false };
  }
  if (!descriptor) {
    return { valid: true, snapshot: { state: "absent" } };
  }
  if (!("value" in descriptor)) {
    return { valid: false };
  }
  const value = descriptor.value;
  if (
    value !== undefined &&
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  ) {
    return { valid: false };
  }
  return { valid: true, snapshot: { state: "present", value } };
}

export function snapshotFinalizedContextScope(
  context: object,
): FinalizedContextScopeSnapshot | undefined {
  const entries: unknown[] = [];
  const fields = new Map<FinalizedContextScopeField, ScopeFieldSnapshot>();
  for (const key of FINALIZED_CONTEXT_SCOPE_FIELDS) {
    const read = readScopeField(context, key);
    if (!read.valid) {
      return undefined;
    }
    fields.set(key, read.snapshot);
    if (read.snapshot.state === "absent") {
      entries.push([key, "absent"]);
    } else {
      entries.push([key, "present", read.snapshot.value]);
    }
  }
  const scopeKey = stableOwnedScopeKey(entries);
  if (scopeKey === undefined) {
    return undefined;
  }
  return { scopeKey, fields };
}

export function finalizedContextScopeKey(context: object): string | undefined {
  return snapshotFinalizedContextScope(context)?.scopeKey;
}

function readSnapshotNonNullish(
  fields: ReadonlyMap<FinalizedContextScopeField, ScopeFieldSnapshot>,
  key: FinalizedContextScopeField,
): string | number | boolean | undefined {
  const entry = fields.get(key);
  if (!entry || entry.state === "absent" || entry.value === undefined || entry.value === null) {
    return undefined;
  }
  return entry.value;
}

export function finalizedContextScopeSnapshotsMatchForSessionRoute(
  source: FinalizedContextScopeSnapshot,
  target: FinalizedContextScopeSnapshot,
): boolean {
  const fallbackChannel =
    readSnapshotNonNullish(source.fields, "Surface") ??
    readSnapshotNonNullish(source.fields, "Provider");
  const fallbackTo =
    readSnapshotNonNullish(source.fields, "To") ?? readSnapshotNonNullish(source.fields, "From");

  for (const key of FINALIZED_CONTEXT_SCOPE_FIELDS) {
    const a = source.fields.get(key);
    const b = target.fields.get(key);
    if (!a || !b) {
      return false;
    }
    if (key === "SessionKey") {
      if (
        a.state !== "present" ||
        b.state !== "present" ||
        typeof a.value !== "string" ||
        typeof b.value !== "string"
      ) {
        return false;
      }
      const parsedSource = parseAgentSessionKey(a.value);
      const parsedTarget = parseAgentSessionKey(b.value);
      if (!parsedSource || !parsedTarget || parsedSource.agentId !== parsedTarget.agentId) {
        return false;
      }
      continue;
    }
    if (
      a.state === b.state &&
      (a.state === "absent" || Object.is(a.value, (b as { value: unknown }).value))
    ) {
      continue;
    }
    if (
      key === "OriginatingChannel" &&
      (a.state === "absent" || a.value === undefined || a.value === null) &&
      b.state === "present" &&
      b.value !== undefined &&
      b.value !== null &&
      fallbackChannel !== undefined &&
      Object.is(b.value, fallbackChannel)
    ) {
      continue;
    }
    if (
      key === "OriginatingTo" &&
      (a.state === "absent" || a.value === undefined || a.value === null) &&
      b.state === "present" &&
      b.value !== undefined &&
      b.value !== null &&
      fallbackTo !== undefined &&
      Object.is(b.value, fallbackTo)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

export function finalizedContextScopeKeyMatchesForSessionRoute(
  source: object,
  target: object,
): boolean {
  const sourceSnapshot = snapshotFinalizedContextScope(source);
  const targetSnapshot = snapshotFinalizedContextScope(target);
  if (!sourceSnapshot || !targetSnapshot) {
    return false;
  }
  return finalizedContextScopeSnapshotsMatchForSessionRoute(sourceSnapshot, targetSnapshot);
}

export function scopedParticipantRef(params: {
  channelId: string;
  accountId?: string;
  rawPrincipalRef: string | number | null | undefined;
}): string | undefined {
  const channelId = params.channelId;
  const accountId = params.accountId || "default";
  const rawPrincipalRef = params.rawPrincipalRef == null ? "" : String(params.rawPrincipalRef);
  if (!channelId || !rawPrincipalRef) {
    return undefined;
  }
  const scoped = JSON.stringify([channelId, accountId, rawPrincipalRef]);
  return scoped.length <= 4_096 ? scoped : undefined;
}

export type ChannelIngressResolutionScope = {
  conversation: {
    kind: "direct" | "group" | "channel";
    id: string;
    parentId?: string;
    threadId?: string;
  };
  contextBinding?: ChannelIngressContextBinding;
};

export function snapshotContextBinding(
  value: unknown,
): Readonly<ChannelIngressContextBinding> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const agentId = ownDataValue(value, "agentId");
  const sessionKey = ownDataValue(value, "sessionKey");
  const messageId = ownDataValue(value, "messageId");
  const nativeChannelId = ownDataValue(value, "nativeChannelId");
  const inboundEventKind = ownDataValue(value, "inboundEventKind");
  if (
    typeof agentId !== "string" ||
    typeof sessionKey !== "string" ||
    (messageId !== undefined && typeof messageId !== "string") ||
    (nativeChannelId !== undefined && typeof nativeChannelId !== "string") ||
    (inboundEventKind !== "user_request" && inboundEventKind !== "room_event")
  ) {
    return undefined;
  }
  return { agentId, sessionKey, messageId, nativeChannelId, inboundEventKind };
}
