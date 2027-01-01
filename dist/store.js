// Cards this plugin sent, by card id, in the gateway's keyed state store so
// they survive restarts. The watcher matches answers against these (by guid
// and chat) and updates find the session to replace into.
/**
 * Whether sending `version` would only show buttons that can't be answered any
 * more: it's the version on show, and its one answer has been counted.
 */
export function usedUp(card, version) {
    const last = card.versions?.at(-1);
    return version.offers.length > 0 && last?.print === version.print && card.answered?.n === last.n;
}
/**
 * A record as it stands now. "sending" for longer than a send can take means
 * the gateway stopped in the middle: the card may have arrived.
 */
export function current(card, now, sendingMs) {
    return card.status === "sending" && now - card.sentAt > sendingMs ? { ...card, status: "unknown" } : card;
}
const MAX_VERSIONS = 20;
const MAX_VERSIONS_BYTES = 64 * 1024; // the gateway's store takes 1 MiB a record
/** The newest versions that fit; always the latest. */
export function keepVersions(versions) {
    let bytes = 0;
    let from = versions.length;
    while (from > 0 && versions.length - from < MAX_VERSIONS) {
        bytes += Buffer.byteLength(JSON.stringify(versions[from - 1]));
        if (bytes > MAX_VERSIONS_BYTES && from < versions.length)
            break;
        from--;
    }
    return versions.slice(from);
}
const DAYS_30 = 30 * 24 * 3600 * 1000;
/** Accepted answers, by card guid and version: the claim and the outbox. */
export const DELIVERIES = { namespace: "answers", maxEntries: 2000, defaultTtlMs: DAYS_30 };
/** Every tap counted, by its message guid, and the claim it counted for. */
export const TAPS = { namespace: "taps", maxEntries: 5000, defaultTtlMs: DAYS_30 };
/** Answers clawcards_answer has said approve something, by claim: each says so once. */
export const APPROVALS = { namespace: "answer-approvals", maxEntries: 5000, defaultTtlMs: DAYS_30 };
/** How far chat.db has been read. */
export const POSITION = { namespace: "read-position", maxEntries: 4 };
export const STORE = { namespace: "sent-cards", maxEntries: 2000, defaultTtlMs: DAYS_30 };
/** Keys the gateway's store takes as they are: not blank, not trimmed, 512 bytes at most. */
export const isStoreKey = (key) => key !== "" && key === key.trim() && Buffer.byteLength(key) <= 512;
/** A copy without undefined fields, which the gateway's store refuses. */
export const storable = (value) => JSON.parse(JSON.stringify(value));
/**
 * An in-memory KeyedStore for tests, as strict about keys and values as the
 * gateway's (OpenClaw src/plugin-state/plugin-store-validation.ts).
 */
export function memoryStore() {
    const map = new Map();
    const checkKey = (key) => {
        if (!isStoreKey(key))
            throw new Error("plugin state entry key is invalid");
    };
    const checkValue = (value, path = "value") => {
        if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))
            return;
        if (typeof value !== "object")
            throw new Error(`plugin state at ${path} must be JSON-serializable`);
        for (const [k, v] of Object.entries(value))
            checkValue(v, `${path}.${k}`);
    };
    return {
        async register(key, value) {
            checkKey(key);
            checkValue(value);
            map.set(key, structuredClone(value));
        },
        async registerIfAbsent(key, value) {
            checkKey(key);
            checkValue(value);
            if (map.has(key))
                return false;
            map.set(key, structuredClone(value));
            return true;
        },
        async lookup(key) {
            checkKey(key);
            const v = map.get(key);
            return v === undefined ? undefined : structuredClone(v);
        },
        async delete(key) {
            checkKey(key);
            return map.delete(key);
        },
        async entries() {
            return [...map].map(([key, value]) => ({ key, value: structuredClone(value) }));
        },
    };
}
