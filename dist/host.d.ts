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
    /** Who sent the message this turn answers; absent when none did (a wake, a heartbeat). */
    requesterSenderId?: string;
    deliveryContext?: DeliveryContext;
    senderIsOwner?: boolean;
    /** Where the turn's input came from, stamped by the gateway (2026.11.5 and later); absent when it can't say. */
    inputProvenance?: {
        kind: string;
        sourceTool?: string;
    };
};
/** packages/agent-core/src/types.ts (AgentToolResult) */
export type ToolResult<TDetails = unknown> = {
    content: {
        type: "text";
        text: string;
    }[];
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
    register(key: string, value: T, opts?: {
        ttlMs?: number;
    }): Promise<void>;
    registerIfAbsent(key: string, value: T, opts?: {
        ttlMs?: number;
    }): Promise<boolean>;
    lookup(key: string): Promise<T | undefined>;
    delete(key: string): Promise<boolean>;
    entries(): Promise<{
        key: string;
        value: T;
    }[]>;
};
/** src/plugins/runtime/runtime-session-events.ts and session-event-contract.ts (what we pass and read) */
export type SessionEvents = {
    /** Starts a turn in the session. `accepted` is admission; `settled`, the turn's end. */
    enqueueSessionEvent: (text: string, options: {
        agentId: string;
        sessionKey: string;
        deliveryContext?: DeliveryContext;
        createIfMissing?: true;
    }) => {
        accepted: Promise<{
            ok: true;
        } | {
            ok: false;
            error: string;
        }>;
        /** "unknown" is ours, never the gateway's: it can't say how the turn went (legacy.ts). */
        settled: Promise<{
            status: "completed" | "failed" | "cancelled" | "unknown";
        }>;
    };
};
/**
 * How a plugin wakes an agent on older gateways (2026.10.4
 * src/plugins/runtime/system-events.ts, src/infra/session-event-wake.ts).
 */
export type LegacyWake = {
    /** False when it wasn't queued. */
    enqueueSystemEvent: (text: string, options: {
        agentId: string;
        sessionKey: string;
        contextKey?: string;
        deliveryContext?: DeliveryContext;
    }) => boolean;
    requestHeartbeat: (options: {
        source: "hook";
        intent: "immediate";
        reason: string;
        agentId: string;
        sessionKey: string;
        heartbeat: {
            target: string;
        };
    }) => void;
};
export type OpenKeyedStore = <T>(options: {
    namespace: string;
    maxEntries: number;
    defaultTtlMs?: number;
}) => KeyedStore<T>;
/** src/plugins/plugin-registration.types.ts (OpenClawPluginService) */
export type PluginService = {
    id: string;
    start: () => void | Promise<void>;
    stop?: () => void | Promise<void>;
};
/** Commander's Command, the members we use. */
export type CliCommand = {
    command: (name: string) => CliCommand;
    description: (text: string) => CliCommand;
    action: (run: () => void | Promise<void>) => CliCommand;
};
/** src/plugins/types.ts (OpenClawPluginApi, the members we use) */
export type PluginApi = {
    id: string;
    /**
     * src/plugins/types.ts: "full" in the gateway. Other modes (cli-metadata,
     * discovery, setup…) only list what the plugin offers, and reading
     * `runtime` there throws. Absent on older gateways: full.
     */
    registrationMode?: string;
    pluginConfig?: Record<string, unknown>;
    logger: PluginLogger;
    registerTool: (tool: AgentTool | ToolFactory, opts?: {
        name?: string;
        names?: string[];
    }) => void;
    registerService: (service: PluginService) => void;
    /** Adds commands to the `openclaw` CLI. The descriptors list them without running the registrar. */
    registerCli?: (registrar: (ctx: {
        program: CliCommand;
        config: {
            plugins?: {
                entries?: Record<string, {
                    config?: Record<string, unknown>;
                } | undefined>;
            };
        };
    }) => void, opts: {
        descriptors: {
            name: string;
            description: string;
            hasSubcommands: boolean;
        }[];
    }) => void;
    /** src/plugins/hook-types.ts (PluginHookHandlerMap, the hooks we use) */
    on: {
        /** handled ends the message before the model sees it. */
        (hook: "before_dispatch", handler: (event: {
            messageId?: string;
            content: string;
            channel?: string;
        }) => Promise<{
            handled: true;
        } | undefined>): void;
        /** Awaited before the tool runs; undefined lets it run unchanged. */
        (hook: "before_tool_call", handler: (event: {
            toolName?: string;
            runId?: string;
            toolCallId?: string;
        }, ctx: {
            runId?: string;
            toolCallId?: string;
            sessionKey?: string;
        }) => undefined): void;
        /** undefined leaves the payload unchanged. */
        (hook: "reply_payload_sending", handler: (event: {
            payload?: {
                text?: string;
            };
            kind?: string;
            sessionKey?: string;
            runId?: string;
        }, ctx: {
            sessionKey?: string;
            runId?: string;
        }) => undefined): void;
        /** Observation only. */
        (hook: "message_sent", handler: (event: {
            success?: boolean;
            content?: string;
            sessionKey?: string;
            runId?: string;
        }, ctx: {
            sessionKey?: string;
            runId?: string;
        }) => void): void;
    };
    runtime: {
        /** The first from about 2026.11; the others before it (see legacy.ts). */
        system: Partial<SessionEvents> & Partial<LegacyWake>;
        state: {
            openKeyedStoreV2?: OpenKeyedStore;
            /** The same methods, under the name used before V2. */
            openKeyedStore?: OpenKeyedStore;
        };
    };
};
