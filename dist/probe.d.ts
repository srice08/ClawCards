import type { PluginLogger } from "./host.ts";
export type Probe = {
    beforeToolCall(event: {
        toolName?: string;
        runId?: string;
        toolCallId?: string;
    }, ctx: {
        runId?: string;
        toolCallId?: string;
    }): void;
    /** From clawcards_send, after a card is sent to the conversation the call came from. */
    sent(toolCallId: string, sessionKey: string | undefined, code: string | null): void;
    replyPayload(event: {
        payload?: {
            text?: string;
        };
        kind?: string;
        sessionKey?: string;
        runId?: string;
    }, ctx: {
        sessionKey?: string;
        runId?: string;
    }): void;
    messageSent(event: {
        success?: boolean;
        content?: string;
        sessionKey?: string;
        runId?: string;
    }, ctx: {
        sessionKey?: string;
        runId?: string;
    }): void;
};
export declare function createProbe(logger: PluginLogger, now?: () => number): Probe;
