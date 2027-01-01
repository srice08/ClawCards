// Cards this plugin sent, by card id, in the gateway's keyed state store so
// they survive restarts. The watcher matches answers against these (by guid
// and chat) and updates find the session to replace into.

import type { DeliveryContext, KeyedStore } from "./host.ts";

/** One version of a card, as far as judging an answer to it needs. */
export type CardVersion = {
  n: number;
  /** answers.ts fingerprint of the card's content. */
  print: string;
  /** The actions that send an answer back. */
  offers: { id: string; label: string; value?: string }[];
  inputs: string[];
  /** Answers sent after this don't count. Seconds since 1970. */
  exp?: number;
  /** The template this version was filled from, if any, and whether it was the operator's pinned one. */
  template?: string;
  pinned?: true;
  /** Sent after a delivered message that named what it required: the agent's reply (after-reply.ts) or its lead text. */
  led?: true;
  /** The card on record, closed with an outcome: a later outcome can start from it again. */
  closed?: true;
};

export type SentCard = {
  cardId: string;
  /**
   * "queued": waiting for the agent's reply (after-reply.ts); nothing sent yet.
   * "unknown": imsg may have delivered it (timeout, unreadable result); not updatable.
   */
  status: "queued" | "sending" | "sent" | "unknown";
  /** The chat as named when sending, and its comparison key. */
  chat: string;
  chatKey: string;
  /** imsg's message guid of the original card; answers point at it. */
  guid: string;
  session: string;
  summary: string;
  /** The template the card was first sent from: an update stays pinned only if it's filled from this one. */
  origin?: { template: string; pinned?: true };
  /** What its template required the lead text to hold, as filled: an update from a template with that rule must fill the same. */
  leadIncludes?: string;
  /** Who sent it: answers wake this session. Who may change it: tools.ts `accessTo`. */
  agentId?: string;
  sessionKey?: string;
  /** For a queued card: the run whose reply it waits for, and its item there. */
  queue?: { runId: string; key: string };
  /** The conversation it's from, whichever chat it went to: an answer's turn replies there. Absent if no one there asked for it (a heartbeat, a job). */
  deliveryContext?: DeliveryContext;
  /** The answers its turn was being told of (claims, answers.ts): until that turn ends, it may change the card. */
  sentWhile?: string[];
  /** Oldest first, as many of the newest as keepVersions keeps. */
  versions: CardVersion[];
  nextVersion: number;
  sentAt: number;
  updatedAt: number;
  updates: number;
  /** The card as last sent with its buttons: what closing it with an outcome starts from. */
  card?: Record<string, unknown>;
  /** What it asked was replaced or withdrawn: still on show, but its taps approve nothing. */
  voided?: true;
  /** The action last counted as an answer, and the version it was on. */
  answered?: { n: number; actionId: string };
};

/**
 * Whether sending `version` would only show buttons that can't be answered any
 * more: it's the version on show, and its one answer has been counted.
 */
export function usedUp(card: SentCard, version: CardVersion): boolean {
  const last = card.versions?.at(-1);
  return version.offers.length > 0 && last?.print === version.print && card.answered?.n === last.n;
}

/**
 * A record as it stands now. "sending" for longer than a send can take means
 * the gateway stopped in the middle: the card may have arrived.
 */
export function current(card: SentCard, now: number, sendingMs: number): SentCard {
  return card.status === "sending" && now - card.sentAt > sendingMs ? { ...card, status: "unknown" } : card;
}

const MAX_VERSIONS = 20;
const MAX_VERSIONS_BYTES = 64 * 1024; // the gateway's store takes 1 MiB a record

/** The newest versions that fit; always the latest. */
export function keepVersions(versions: CardVersion[]): CardVersion[] {
  let bytes = 0;
  let from = versions.length;
  while (from > 0 && versions.length - from < MAX_VERSIONS) {
    bytes += Buffer.byteLength(JSON.stringify(versions[from - 1]));
    if (bytes > MAX_VERSIONS_BYTES && from < versions.length) break;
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
export const isStoreKey = (key: string) => key !== "" && key === key.trim() && Buffer.byteLength(key) <= 512;

/** A copy without undefined fields, which the gateway's store refuses. */
export const storable = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/**
 * An in-memory KeyedStore for tests, as strict about keys and values as the
 * gateway's (OpenClaw src/plugin-state/plugin-store-validation.ts).
 */
export function memoryStore<T>(): KeyedStore<T> {
  const map = new Map<string, T>();
  const checkKey = (key: string) => {
    if (!isStoreKey(key)) throw new Error("plugin state entry key is invalid");
  };
  const checkValue = (value: unknown, path = "value"): void => {
    if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return;
    if (typeof value !== "object") throw new Error(`plugin state at ${path} must be JSON-serializable`);
    for (const [k, v] of Object.entries(value)) checkValue(v, `${path}.${k}`);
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
      if (map.has(key)) return false;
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
