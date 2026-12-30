import type { TapRow } from "./answers.ts";
export interface AnswerSource {
    /** The newest row id, where a first run starts. */
    latest(): number;
    /** Where to start to see everything dated from a time on (seconds since 1970). */
    startFor(seconds: number): number;
    /** Rows after `rowid`, oldest first. */
    after(rowid: number, limit: number): TapRow[];
    /** One answer row by its message guid. */
    find(guid: string): TapRow | undefined;
    close(): void;
}
/** The card in a payload; null when there isn't one we can read. */
export declare function payloadCard(payload: unknown): Record<string, unknown> | null;
export declare function openChatDb(path: string, balloonId: string): Promise<AnswerSource>;
/**
 * The guid of the chat with this row id (else its identifier), the way imsg
 * send-balloon resolves --chat-id: send-rich takes only --chat. Null when
 * there's no such chat.
 */
export declare function chatGuidFor(path: string, rowid: number): Promise<string | null>;
