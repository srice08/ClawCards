import type { ChatTarget } from "./targets.ts";
export type BalloonRequest = {
    target: ChatTarget;
    balloonId: string;
    url: string;
    summary: string;
    /** The line under the summary where the app can't draw the card (mac-line.ts); may be "". */
    detail: string;
    /** Both set to replace an earlier card in place. */
    session?: string;
    replaceGuid?: string;
};
export type BalloonSent = {
    guid: string;
    session: string;
};
/** A plain message. `chat` is a chat guid or identifier: send-rich takes no rowid. */
export type TextRequest = {
    chat: string;
    text: string;
};
export interface Imsg {
    sendBalloon(request: BalloonRequest, signal?: AbortSignal): Promise<BalloonSent>;
    sendText(request: TextRequest, signal?: AbortSignal): Promise<{
        guid: string;
    }>;
}
export declare class ImsgError extends Error {
    /** The card may have been delivered anyway (timeout, cancel, unreadable result). */
    readonly uncertain: boolean;
    constructor(message: string, options?: {
        uncertain?: boolean;
    });
}
/** The argument list for one send (exported for tests). */
export declare function balloonArgs(request: BalloonRequest, urlFile: string): string[];
/**
 * The argument list for a plain message (exported for tests). The values are
 * attached (`--text=…`), so a text that starts with a dash stays the text.
 * send-rich has no file option, so unlike the card URL the text is in argv.
 */
export declare function textArgs(request: TextRequest): string[];
/**
 * imsg's result after it exited 0: messageGuid and sessionIdentifier. Exit 0
 * means imsg handed the card to Messages, so a result we can't read is
 * uncertain, not a failure: the card may well have arrived.
 */
export declare function parseSendOutput(stdout: string, command?: string): BalloonSent;
export declare function createImsg(options: {
    path: string;
    timeoutMs: number;
}): Imsg;
