import type { DeliveryContext } from "./host.ts";
import type { CardVersion, SentCard } from "./store.ts";
/** A row of chat.db that answers (or claims to answer) one of our cards. */
export type TapRow = {
    rowid: number;
    guid: string;
    /** The card message it answers: the original's guid, also after updates. */
    answersGuid: string;
    /** From the Mac and pointing at itself: a card the Mac sent, not an answer. */
    self?: boolean;
    sender: string;
    chatRowid: number | null;
    chatGuid: string;
    /** Seconds since 1970. */
    sentAt: number;
    /** Decoded from payload_data; null when it has no card we can read. */
    card: Record<string, unknown> | null;
    /** payload_data isn't there (yet). */
    empty?: boolean;
    /** Sent from the Mac's own Apple ID, perhaps on another device. */
    fromMe?: boolean;
    /** The account's own handle the message went through. */
    ownHandle?: string;
};
type Json = Record<string, unknown>;
/**
 * Identifies a card's content whoever encoded it. The app re-encodes the
 * card it answers and writes out defaults (`"multi":false`), so false and
 * null fields are dropped on both sides, and so is the answer itself.
 */
export declare function fingerprint(card: Json): string;
/** What we need to remember about a card we send, to judge answers to it. */
export declare function cardVersion(card: Json, n: number): CardVersion;
export type Verdict = {
    kind: "accept";
    answer: Answer;
}
/** Not judgeable yet: the row or our record of the send is still being written. */
 | {
    kind: "hold";
    reason: string;
} | {
    kind: "ignore";
    reason: string;
}
/** Not an answer at all: passed over without a word. */
 | {
    kind: "skip";
};
export type Answer = {
    /** One answer counts per version of a card. */
    claim: string;
    version: number;
    /** The card has been replaced since the version they tapped. */
    superseded: boolean;
    /** We couldn't tell which version they tapped; this is the likeliest. */
    uncertain: boolean;
    action: {
        id: string;
        label: string;
        value?: string;
    };
    values: Record<string, string>;
    sender: string;
    group: boolean;
    /** The template the tapped version was filled from, and whether it was pinned. */
    template?: string;
    pinned?: true;
    /** The tapped version went right after a delivered message that named what it required. */
    followedReply?: true;
    /** What the card asked was replaced or withdrawn before this tap. */
    voided?: true;
    /**
     * They tapped after the card expired (an app from before it showed that, or
     * a tap at the last moment). It approves nothing, but their phone shows it as
     * answered, so the agent has to hear of it. `onTime` is the claim an answer
     * in time would have made.
     */
    expired?: {
        onTime: string;
    };
};
export declare function judge(row: TapRow, record: SentCard | undefined, owners: string[]): Verdict;
/**
 * Something on its way to the agent, kept until it's delivered: an accepted
 * answer, or word of a card that didn't go (after-reply.ts).
 */
export type Delivery = {
    /** The answer's message; absent when this isn't one. */
    tapGuid?: string;
    /** The card it answers. Its turn acts for whoever answered: tools.ts `accessTo`. */
    answered?: {
        cardId: string;
        chatKey: string;
    };
    /** The answer itself, for clawcards_answer. Absent in records from before it. */
    facts?: AnswerFacts;
    /** "accepted": the gateway has it, and its turn hasn't ended. */
    status: "pending" | "accepted" | "delivered" | "failed";
    /** Tries the gateway refused. */
    attempts: number;
    /** Times the gateway accepted it: turns the agent may have seen it in. */
    turns: number;
    /** Set before each try, cleared if it's refused: the agent may have seen it. */
    tried?: boolean;
    /** When to try next, in ms since 1970. */
    dueAt?: number;
    text: string;
    agentId: string;
    sessionKey: string;
    deliveryContext?: DeliveryContext;
    /**
     * The card as it stood at the tap. Whatever the agent does about an answer
     * shows on it, so one that's still like this may never have been handled.
     * Absent when the agent wasn't asked to change the card.
     */
    watch?: {
        cardId: string;
        updates: number;
        nextVersion: number;
        voided?: true;
    };
    /** The agent is being told again because the card was left as it was. */
    reminder?: true;
};
/** What an answer was, as `judge` found it: from our own record and the sender, never from what the card's row claims. */
export type AnswerFacts = {
    version: number;
    action: {
        id: string;
        label: string;
        value?: string;
    };
    from: string;
    values?: Record<string, string>;
    template?: string;
    pinned?: true;
    followedReply?: true;
    /** Why it can't approve anything, if it can't. */
    problem?: "expired" | "voided" | "uncertain" | "superseded";
};
export declare function answerFacts(answer: Answer): AnswerFacts;
/** Whether nothing has been done to the card since the tap. */
export declare function untouched(card: SentCard | undefined, watch: NonNullable<Delivery["watch"]>): boolean;
/**
 * The closed card is the answer to a tap: a text saying the same is a second
 * message. A turn a tap starts may end without a reply; one a message starts
 * may not (after-reply.ts), and a tap's event can land in one, if they typed
 * something before it woke the agent. There the update is queued.
 */
export declare const QUIET_NOTE: string;
/**
 * What the agent is told. It may arrive hours later or in a fresh session,
 * so it stands alone. What the person typed stays inside a JSON string.
 */
export declare function answerText(record: SentCard, answer: Answer, sentAt: number): string;
/** Says "may be a repeat", as REPEAT_NOTE does: an owner's rules may go by that. */
export declare const REMINDER_NOTE: string;
export declare const REPEAT_NOTE = "This may be a repeat: an earlier delivery was cut short. If you already acted on it, don't again.";
export {};
