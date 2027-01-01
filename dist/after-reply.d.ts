import type { Config } from "./config.ts";
import type { DeliveryContext, KeyedStore, PluginLogger } from "./host.ts";
import { type Imsg } from "./imsg.ts";
import { type CardVersion, type SentCard } from "./store.ts";
import type { ChatTarget } from "./targets.ts";
import type { Notice } from "./watcher.ts";
/** How long a batch may wait for its run's reply, from its last item queued. */
export declare const QUEUE_TTL_MS: number;
/** How soon after arming the reply must start arriving. */
export declare const ARM_WINDOW_MS = 60000;
/** Quiet that ends a reply's burst of messages (the gateway reports a delivery's messages together). */
export declare const AFTER_REPLY_MS = 3000;
/** Claims: one per queued item, "sent" or "expired". */
export declare const CLAIMS: {
    namespace: string;
    maxEntries: number;
    defaultTtlMs: number;
};
type Common = {
    cardId: string;
    target: ChatTarget;
    url: string;
    summary: string;
    detail: string;
    /** What the delivered reply must include for this item to go, filled. */
    needs?: string;
    /** Unique within the run's batch: "send:<seq>" or "update:<seq>:<n>". */
    key: string;
    /** Whom to tell, and where their replies go, if it doesn't go. */
    agentId?: string;
    deliveryContext?: DeliveryContext;
};
export type Item = (Common & {
    kind: "send";
}) | (Common & {
    kind: "update";
    version: CardVersion;
    closing: boolean;
    /** The card's nextVersion when queued: if it has moved on, this update is stale. */
    base: number;
    /** The card to keep on record, unless this only closes it. */
    card?: Record<string, unknown>;
});
export type Timers = {
    set: (fn: () => void, ms: number) => () => void;
};
/** For tests: forget everything queued. */
export declare function resetAfterReply(): void;
/**
 * Whether a delivered message is this payload, or a piece of it if the channel
 * split a long one. Another plugin may rewrite a few words on the way out (one
 * that swaps placeholders for names, say), so equality is too strict. A piece
 * of under 5 words proves little: it counts only once the reply has begun.
 */
export declare function samePayload(payload: string, delivered: string, begun?: boolean): boolean;
/** Short and fixed-length, whatever the card id: the store takes keys of 512 bytes at most. */
export declare const claimKey: (cardId: string, runId: string, itemKey: string) => string;
/** Why an item didn't go, for the agent. `maybe`: it may have arrived all the same. */
type Problem = {
    item: Item;
    why: string;
    maybe?: true;
};
/** What the agent is told about them. It stands alone, as an answer's text does. */
export declare function unsentText(problems: Problem[]): string;
export type OutboxDeps = {
    config: () => Config | null;
    store: () => KeyedStore<SentCard>;
    claims: () => KeyedStore<{
        outcome: "sent" | "expired";
    }>;
    imsg: () => Imsg;
    logger: PluginLogger;
    /** Starts a turn to say something didn't go (watcher.ts `tell`); false when it can't. */
    tell?: (id: string, notice: Notice) => Promise<boolean>;
    now?: () => number;
    timers?: Timers;
};
export type Outbox = ReturnType<typeof createOutbox>;
export declare function createOutbox(deps: OutboxDeps): {
    /** before_tool_call: which run each of our calls belongs to, per session. */
    beforeToolCall(event: {
        toolName?: string;
        runId?: string;
        toolCallId?: string;
    }, ctx: {
        runId?: string;
        toolCallId?: string;
        sessionKey?: string;
    }): void;
    /** The run a tool call belongs to, if its hook told us; read once. */
    runOf(toolCallId: string, sessionKey: string): string | null;
    /**
     * Takes the run's one new-card slot, synchronously (parallel calls can't
     * both get it): the item key for the card, or null if it's taken.
     */
    reserveSend(runId: string, sessionKey: string): string | null;
    releaseSend(runId: string): void;
    /** The card an update already queued in this run will show, if any. */
    queuedCard(runId: string, cardId: string): Record<string, unknown> | undefined;
    /** Queues an item for the run; false if the run can't take it (another session's, or already replying). */
    queue(runId: string, sessionKey: string, item: Omit<Common, "key"> & ({
        kind: "send";
        key: string;
    } | {
        kind: "update";
        version: CardVersion;
        closing: boolean;
        base: number;
        card?: Record<string, unknown>;
    })): boolean;
    /**
     * reply_payload_sending: the run's reply (final, or streamed in blocks) arms
     * its batch, and is what counts as its reply. Never edits it.
     */
    replyPayload(event: {
        payload?: {
            text?: unknown;
        };
        kind?: string;
        sessionKey?: string;
        runId?: string;
    }, ctx: {
        sessionKey?: string;
        runId?: string;
    }): void;
    /** message_sent: no run on it, so the first send in the session after arming starts the reply's burst. */
    messageSent(event: {
        success?: boolean;
        content?: unknown;
        sessionKey?: string;
    }, ctx: {
        sessionKey?: string;
    }): void;
    /** Queued cards a stopped gateway left: nothing in memory will send them. */
    sweep(): Promise<void>;
};
export {};
