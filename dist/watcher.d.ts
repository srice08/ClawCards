import { type Delivery } from "./answers.ts";
import type { AnswerSource } from "./chatdb.ts";
import type { KeyedStore, PluginLogger, SessionEvents } from "./host.ts";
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
     * Deliveries under way, by claim. Shared between watchers in one process,
     * so restarting the service doesn't deliver one twice.
     */
    inFlight?: Map<string, Promise<void>>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
};
export declare function createWatcher(deps: WatcherDeps): {
    tick: () => Promise<void>;
    isTap: (guid: string) => Promise<boolean>;
    start(): void;
    stop(): Promise<void>;
};
