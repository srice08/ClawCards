import type { Config } from "./config.ts";
import type { KeyedStore, PluginLogger, ToolFactory } from "./host.ts";
import { type Imsg } from "./imsg.ts";
import { type SentCard } from "./store.ts";
import { type Template } from "./templates.ts";
export declare const TOOL_NAMES: readonly ["clawcards_validate", "clawcards_send", "clawcards_update", "clawcards_template"];
/** How long a send can take, with a margin. */
export declare const sendingMs: (config: Config) => number;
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
    logger: PluginLogger;
    /** Whether answers to cards can reach an agent here. */
    answers: boolean;
    now?: () => number;
};
export declare function createToolFactory(deps: ToolDeps): ToolFactory;
