// Cards this plugin sent, by card id, in the gateway's keyed state store so
// they survive restarts. Phase 3's result reader matches answers against
// these (by guid and chat) and updates find the session to replace into.

import type { KeyedStore } from "./host.ts";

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
  sentAt: number;
  updatedAt: number;
  updates: number;
};

export const STORE = { namespace: "sent-cards", maxEntries: 2000, defaultTtlMs: 30 * 24 * 3600 * 1000 };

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
