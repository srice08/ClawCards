// The slice of OpenClaw's plugin API this plugin uses, transcribed from the
// OpenClaw source (2026.12.10) so the plugin carries no runtime dependency on
// the `openclaw` package: the gateway hands us `api`, and a plain object with
// `register` is a valid entry (src/plugins/module-export.ts). Keep these
// narrow: only what we call, each pointing at its source.

/** src/plugins/logger-types.ts */
export type PluginLogger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

/** src/utils/delivery-context.types.ts */
export type DeliveryContext = {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
};

/** src/plugins/tool-types.ts (OpenClawPluginToolContext, the fields we read) */
export type ToolContext = {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  messageChannel?: string;
  deliveryContext?: DeliveryContext;
  senderIsOwner?: boolean;
};

/** packages/agent-core/src/types.ts (AgentToolResult) */
export type ToolResult<TDetails = unknown> = {
  content: { type: "text"; text: string }[];
  details: TDetails;
};

/** src/agents/tools/common.ts (AnyAgentTool). `parameters` is plain JSON Schema. */
export type AgentTool<TDetails = unknown> = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<ToolResult<TDetails>>;
};

/** src/plugins/tool-types.ts (OpenClawPluginToolFactory, version 1) */
export type ToolFactory = (ctx: ToolContext) => AgentTool | AgentTool[] | null | undefined;

/** src/plugin-state/plugin-state-store.types.ts (PluginStateKeyedStore<T, 2>, the methods we call) */
export type KeyedStore<T> = {
  register(key: string, value: T, opts?: { ttlMs?: number }): Promise<void>;
  registerIfAbsent(key: string, value: T, opts?: { ttlMs?: number }): Promise<boolean>;
  lookup(key: string): Promise<T | undefined>;
  delete(key: string): Promise<boolean>;
  entries(): Promise<{ key: string; value: T }[]>;
};

/** src/plugins/runtime/runtime-session-events.ts and session-event-contract.ts (what we pass and read) */
export type SessionEvents = {
  /** Starts a turn in the session. `accepted` is admission; `settled`, the turn's end. */
  enqueueSessionEvent: (
    text: string,
    options: { agentId: string; sessionKey: string; deliveryContext?: DeliveryContext; createIfMissing?: true },
  ) => {
    accepted: Promise<{ ok: true } | { ok: false; error: string }>;
    settled: Promise<{ status: "completed" | "failed" | "cancelled" }>;
  };
};

/** src/plugins/plugin-registration.types.ts (OpenClawPluginService) */
export type PluginService = {
  id: string;
  start: () => void | Promise<void>;
  stop?: () => void | Promise<void>;
};

/** src/plugins/types.ts (OpenClawPluginApi, the members we use) */
export type PluginApi = {
  id: string;
  pluginConfig?: Record<string, unknown>;
  logger: PluginLogger;
  registerTool: (tool: AgentTool | ToolFactory, opts?: { name?: string; names?: string[] }) => void;
  registerService: (service: PluginService) => void;
  /** src/plugins/hook-types.ts: handled ends the message before the model sees it. */
  on: (
    hook: "before_dispatch",
    handler: (event: { messageId?: string; content: string; channel?: string }) => Promise<{ handled: true } | undefined>,
  ) => void;
  runtime: {
    system: SessionEvents;
    state: {
      openKeyedStoreV2: <T>(options: { namespace: string; maxEntries: number; defaultTtlMs?: number }) => KeyedStore<T>;
    };
  };
};
