import { type Delivery } from "./answers.ts";
import type { AnswerSource } from "./chatdb.ts";
import type { DeliveryContext, KeyedStore, PluginLogger, SessionEvents } from "./host.ts";
import { type SentCard } from "./store.ts";
/** How long a row may wait for its other half; longer while its card is being sent. */
export declare const HOLD_MS = 60000;
export type WatcherDeps = {
    open: () => Promise<AnswerSource>;
    cards: KeyedStore<SentCard>;
    deliveries: KeyedStore<Delivery>;
    position: KeyedStore<{
        rowid: number;
    }>;
    taps: KeyedStore<{
        claim: string;
    }>;
    events: SessionEvents;
    owners: string[];
    logger: PluginLogger;
    pollMs: number;
    /** How long a card's record may say "sending". */
    sendingMs: number;
    /**
     * Shared between watchers in one process, so restarting the service
     * doesn't deliver one twice, and with the tools (tools.ts `accessTo`).
     */
    inFlight?: InFlight;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
};
/** What the agent is being told, by claim: from before the gateway gets it until its turn has ended. */
export type InFlight = Map<string, {
    done: Promise<void>;
    delivery: Delivery; /** The agent may have been told before. */
    repeat?: boolean;
}>;
/** What `tell` starts a turn with, and where. */
export type Notice = {
    text: string;
    agentId?: string;
    sessionKey: string;
    deliveryContext?: DeliveryContext;
};
/**
 * Stores what `tell` will say, for the watcher running now or the next to
 * start. Null when there's no agent to tell; `fresh` is false if it's stored already.
 */
export declare function storeNotice(deliveries: KeyedStore<Delivery>, id: string, notice: Notice): Promise<{
    delivery: Delivery;
    fresh: boolean;
} | null>;
export declare function createWatcher(deps: WatcherDeps): {
    tick: () => Promise<void>;
    isTap: (guid: string) => Promise<boolean>;
    tell: (id: string, notice: Notice) => Promise<boolean>;
    start(): void;
    stop(): Promise<void>;
};
