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
};

export type SentCard = {
  cardId: string;
  /** "unknown": imsg may have delivered it (timeout, unreadable result); not updatable. */
  status: "sending" | "sent" | "unknown";
  /** The chat as named when sending, and its comparison key. */
  chat: string;
  chatKey: string;
  /** imsg's message guid of the original card; answers point at it. */
  guid: string;
  session: string;
  summary: string;
  /** Who sent it: answers wake this session, and only this agent may update it. */
  agentId?: string;
  sessionKey?: string;
  /** Where the sending conversation's replies go, when the card went there too. */
  deliveryContext?: DeliveryContext;
  /** Oldest first, as many of the newest as keepVersions keeps. */
  versions: CardVersion[];
  nextVersion: number;
  sentAt: number;
  updatedAt: number;
  updates: number;
};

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
/** How far chat.db has been read. */
export const POSITION = { namespace: "read-position", maxEntries: 4 };
export const STORE = { namespace: "sent-cards", maxEntries: 2000, defaultTtlMs: DAYS_30 };

/** An in-memory KeyedStore with the gateway store's semantics, for tests and dry runs. */
export function memoryStore<T>(): KeyedStore<T> {
  const map = new Map<string, T>();
  return {
    async register(key, value) {
      map.set(key, structuredClone(value));
    },
    async registerIfAbsent(key, value) {
      if (map.has(key)) return false;
      map.set(key, structuredClone(value));
      return true;
    },
    async lookup(key) {
      const v = map.get(key);
      return v === undefined ? undefined : structuredClone(v);
    },
    async delete(key) {
      return map.delete(key);
    },
    async entries() {
      return [...map].map(([key, value]) => ({ key, value: structuredClone(value) }));
    },
  };
}
