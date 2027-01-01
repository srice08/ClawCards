import type { Config } from "./config.ts";
import type { KeyedStore, PluginLogger, ToolFactory } from "./host.ts";
import { type Imsg } from "./imsg.ts";
import type { Outbox } from "./after-reply.ts";
import { type SentCard } from "./store.ts";
import type { InFlight } from "./watcher.ts";
import { type Template } from "./templates.ts";
export declare const TOOL_NAMES: readonly ["clawcards_validate", "clawcards_send", "clawcards_update", "clawcards_template", "clawcards_answer"];
/** How long a send can take, with a margin. */
export declare const sendingMs: (config: Config) => number;
/**
 * Between a card's text and the card. Sent back to back, Messages can date the
 * card a few milliseconds before its text, and show it above it.
 */
export declare const TEXT_GAP_MS = 1000;
export type ToolDeps = {
    /** null when the config is incomplete: validate still works, sending explains what to set. */
    config: Config | null;
    configProblems: string[];
    store: () => KeyedStore<SentCard>;
    /** Templates the agent saved. */
    templates: () => KeyedStore<Template>;
    /** The operator's pinned templates, checked against their hashes, as they are now. */
    pinned: () => Map<string, Template>;
    /** Names the operator pinned, usable or not: never the agent's to take. */
    reserved: () => Set<string>;
    imsg: () => Imsg;
    /** A chat's guid from its chat.db row id, for a text to a chat_id:N target. */
    chatGuid: (rowid: number) => Promise<string | null>;
    logger: PluginLogger;
    /** Whether answers to cards can reach an agent here (asked when needed: the runtime isn't read at register). */
    answers: () => boolean;
    /** The answers the agent is being told of now (watcher.ts). */
    inFlight?: InFlight;
    /** Answers already said to approve something (store.ts APPROVALS). */
    approvals?: () => KeyedStore<{
        at: number;
    }>;
    /** Cards for the conversation being answered wait here for the reply (after-reply.ts). */
    outbox?: Outbox;
    now?: () => number;
    /** For tests: waits between a card's text and the card. */
    sleep?: (ms: number) => Promise<void>;
};
/** The most characters a lead text may have. */
export declare const MAX_TEXT = 8000;
/**
 * After a card and its text went at once. Without this, agents end the turn
 * with a line that says only that the card is there. The tools can't see what
 * started the turn, but the agent can: one this plugin started opens with
 * [ClawCards] and may end silently. Any other may need a reply (OpenClaw
 * 2026.10.4 does for one handed over by another agent): silence there has the
 * model asked again, and the text goes twice.
 */
export declare const SAID_NOTE: string;
export declare function createToolFactory(deps: ToolDeps): ToolFactory;
