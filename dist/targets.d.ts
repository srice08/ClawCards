export type ChatTarget = {
    /** As given, trimmed: what we store and show. */
    raw: string;
    /** Arguments for `imsg send-balloon`. */
    args: string[];
    /** Equal keys name the same chat. */
    key: string;
};
export declare function normalizeHandle(handle: string): string;
/** Key for a chat guid or identifier: DMs by handle, whatever the service prefix. */
export declare function chatKey(id: string): string;
export declare function parseChatTarget(input: string): ChatTarget | null;
