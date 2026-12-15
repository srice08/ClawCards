// Watches chat.db for answers and starts the agent's turn for each one.
//
// Nothing is lost or counted twice across restarts: an accepted answer is
// claimed and stored with its event text first, then delivered, then marked.
// The read position only moves past rows that are settled.

import { answerText, judge, REPEAT_NOTE, type Delivery, type TapRow, type Verdict } from "./answers.ts";
import type { AnswerSource } from "./chatdb.ts";
import type { KeyedStore, PluginLogger, SessionEvents } from "./host.ts";
import type { SentCard } from "./store.ts";

/** How long a row may wait for its other half; longer while its card is being sent. */
export const HOLD_MS = 60_000;
const BATCH = 200;
const MAX_ATTEMPTS = 10;
const MAX_BACKOFF_MS = 5 * 60_000;

export type WatcherDeps = {
  open: () => Promise<AnswerSource>;
  cards: KeyedStore<SentCard>;
  deliveries: KeyedStore<Delivery>;
  position: KeyedStore<{ rowid: number }>;
  events: SessionEvents;
  owners: string[];
  logger: PluginLogger;
  pollMs: number;
  /** How long a card's record may say "sending". */
  sendingMs: number;
  /**
   * Deliveries under way, by claim. Shared between watchers in one process,
   * so restarting the service doesn't deliver one twice.
   */
  inFlight?: Map<string, Promise<void>>;
  now?: () => number;
};

type Pending = { claim: string; delivery: Delivery; repeat: boolean; dueAt: number; busy: boolean };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createWatcher(deps: WatcherDeps) {
  const now = deps.now ?? Date.now;
  const { logger } = deps;
  const inFlight = deps.inFlight ?? new Map<string, Promise<void>>();
  let source: AnswerSource | undefined;
  let rowid: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let lastError = "";
  // Rows past the read position: when a waiting one was first seen, and which
  // are already settled (they're read again until the waiting one is done).
  const heldSince = new Map<string, number>();
  const settled = new Set<string>();
  const keyOf = (row: TapRow) => `${row.rowid}/${row.chatRowid}`;
  const pending = new Map<string, Pending>();

  async function begin(): Promise<AnswerSource> {
    if (source) return source;
    const opened = await deps.open();
    try {
      const latest = opened.latest();
      const saved = (await deps.position.lookup("chat.db"))?.rowid;
      // A saved position past the end means chat.db was replaced.
      rowid = saved === undefined ? latest : Math.min(saved, latest);
      if (saved !== rowid) await deps.position.register("chat.db", { rowid });
      for (const { key, value } of await deps.deliveries.entries()) {
        if (value.status !== "pending" || pending.has(key)) continue;
        const p: Pending = { claim: key, delivery: value, repeat: true, dueAt: 0, busy: false };
        pending.set(key, p);
        const other = inFlight.get(key);
        if (other) {
          // An earlier watcher here is still delivering it: take over only
          // if that fails.
          p.busy = true;
          void other.then(async () => {
            const after = await deps.deliveries.lookup(key);
            if (after?.status === "pending") Object.assign(p, { delivery: after, repeat: false, busy: false });
            else pending.delete(key);
          }).catch(() => { p.busy = false; });
        }
      }
    } catch (e) {
      opened.close();
      throw e;
    }
    source = opened;
    return opened;
  }

  /** Judge one row. False while it has to wait. */
  async function settle(row: TapRow): Promise<boolean> {
    const cardId = typeof row.card?.id === "string" ? row.card.id : "";
    // The id only finds our record; judge() ties the row to it by guid and chat.
    const record = cardId && Buffer.byteLength(cardId) <= 512 ? await deps.cards.lookup(cardId) : undefined;
    // What the sender wrote can't be allowed to stop the watcher: content
    // that breaks judging is settled here. Storage errors still propagate,
    // and the row is tried again.
    let verdict: Verdict;
    let text = "";
    try {
      verdict = judge(row, record, deps.owners);
      if (verdict.kind === "accept") text = answerText(record!, verdict.answer, row.sentAt);
    } catch {
      verdict = { kind: "ignore", reason: "unreadable content" };
    }
    if (verdict.kind === "hold") {
      const key = keyOf(row);
      const since = heldSince.get(key) ?? now();
      heldSince.set(key, since);
      if (now() - since < (record?.status === "sending" ? deps.sendingMs : HOLD_MS)) return false;
      heldSince.delete(key);
    }
    if (verdict.kind !== "accept") {
      logger.info(`clawcards: ignored an answer (row ${row.rowid}): ${verdict.reason}`);
      return true;
    }

    const { answer } = verdict;
    const sessionKey = record!.sessionKey;
    const agentId = record!.agentId ?? sessionKey?.match(/^agent:([^:]+):/)?.[1];
    if (!sessionKey || !agentId) {
      logger.error(`clawcards: card ${record!.cardId} was answered, but it was sent outside an agent session, so no one can be told`);
      return true;
    }
    const delivery: Delivery = {
      tapGuid: row.guid, status: "pending", attempts: 0,
      text, agentId, sessionKey,
      ...(record!.deliveryContext ? { deliveryContext: record!.deliveryContext } : {}),
    };
    if (await deps.deliveries.registerIfAbsent(answer.claim, delivery)) {
      logger.info(`clawcards: card ${record!.cardId} was answered (row ${row.rowid})`);
      pending.set(answer.claim, { claim: answer.claim, delivery, repeat: false, dueAt: 0, busy: false });
    } else if ((await deps.deliveries.lookup(answer.claim))?.tapGuid !== row.guid) {
      logger.info(`clawcards: ignored an answer (row ${row.rowid}): card ${record!.cardId} was already answered`);
    }
    return true;
  }

  async function read(): Promise<void> {
    const rows = (await begin()).after(rowid!, BATCH);
    let next = rowid!;
    let waiting = false;
    for (const row of rows) {
      const key = keyOf(row);
      if (!settled.has(key)) {
        if (await settle(row)) settled.add(key);
        else waiting = true;
      }
      if (!waiting) next = row.rowid;
    }
    if (next !== rowid) {
      await deps.position.register("chat.db", { rowid: next });
      rowid = next;
      const passed = (key: string) => Number(key.split("/")[0]) <= next;
      for (const key of heldSince.keys()) if (passed(key)) heldSince.delete(key);
      for (const key of settled) if (passed(key)) settled.delete(key);
    }
  }

  async function deliver(p: Pending): Promise<void> {
    p.busy = true;
    const save = (change: Partial<Delivery>) => {
      p.delivery = { ...p.delivery, ...change };
      return deps.deliveries.register(p.claim, p.delivery);
    };
    try {
      const { text, agentId, sessionKey, deliveryContext } = p.delivery;
      let error: string;
      try {
        const receipt = deps.events.enqueueSessionEvent(p.repeat ? `${text}\n${REPEAT_NOTE}` : text, {
          agentId, sessionKey, createIfMissing: true, ...(deliveryContext ? { deliveryContext } : {}),
        });
        receipt.settled.then(
          (o) => o.status === "completed" || logger.warn(`clawcards: the agent's turn for an answer ended as ${o.status}`),
          (e) => logger.warn(`clawcards: the agent's turn for an answer failed: ${message(e)}`),
        );
        const accepted = await receipt.accepted;
        if (accepted.ok) {
          pending.delete(p.claim);
          await save({ status: "delivered" });
          return;
        }
        error = accepted.error;
      } catch (e) {
        error = message(e);
      }
      const attempts = p.delivery.attempts + 1;
      p.dueAt = now() + Math.min(5000 * 2 ** (attempts - 1), MAX_BACKOFF_MS);
      if (attempts >= MAX_ATTEMPTS) {
        pending.delete(p.claim);
        logger.error(`clawcards: gave up telling the agent about an answer after ${attempts} tries: ${error}`);
      } else {
        logger.warn(`clawcards: couldn't tell the agent about an answer (try ${attempts}): ${error}`);
      }
      await save({ attempts, status: attempts >= MAX_ATTEMPTS ? "failed" : "pending" });
    } catch (e) {
      logger.error(`clawcards: couldn't record an answer's delivery: ${message(e)}`);
    } finally {
      p.busy = false;
    }
  }

  /** One pass: read new rows, then start every delivery that's due. */
  async function tick(): Promise<void> {
    try {
      await read();
      lastError = "";
    } catch (e) {
      source?.close();
      source = undefined;
      // Once per distinct problem, not every poll.
      if (message(e) !== lastError) {
        lastError = message(e);
        logger.error(
          `clawcards: can't read answers from chat.db: ${lastError}. The gateway must run on the Mac that has Messages, with Full Disk Access (or set chatDbPath). Still trying.`,
        );
      }
    }
    // Not awaited: a turn may be admitted only after a long one ends.
    for (const p of pending.values()) {
      if (p.busy || p.dueAt > now()) continue;
      const delivery = deliver(p).finally(() => inFlight.delete(p.claim));
      inFlight.set(p.claim, delivery);
    }
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick().finally(schedule);
    }, lastError ? Math.max(deps.pollMs, 30_000) : deps.pollMs);
    timer.unref();
  }

  return {
    tick,
    start(): void {
      stopped = false;
      running = tick().finally(schedule);
    },
    async stop(): Promise<void> {
      stopped = true;
      clearTimeout(timer);
      await running;
      source?.close();
      source = undefined;
    },
  };
}
