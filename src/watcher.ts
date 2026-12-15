// Watches chat.db for answers and starts the agent's turn for each one.
//
// Nothing is lost or counted twice across restarts: an accepted answer is
// claimed and stored with its event text first, then delivered, then marked.
// The read position only moves past rows that are settled.

import { answerText, judge, REPEAT_NOTE, type Delivery, type TapRow, type Verdict } from "./answers.ts";
import type { AnswerSource } from "./chatdb.ts";
import type { KeyedStore, PluginLogger, SessionEvents } from "./host.ts";
import { isStoreKey, type SentCard } from "./store.ts";

/** How long a row may wait for its other half; longer while its card is being sent. */
export const HOLD_MS = 60_000;
const BATCH = 200;
const MAX_ATTEMPTS = 10;
/** A failed turn is tried once more; it may already have acted. */
const MAX_TURNS = 2;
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

type Pending = { claim: string; delivery: Delivery; /** The agent may have seen it already. */ repeat: boolean; dueAt: number; busy: boolean };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createWatcher(deps: WatcherDeps) {
  const now = deps.now ?? Date.now;
  const { logger } = deps;
  const inFlight = deps.inFlight ?? new Map<string, Promise<void>>();
  let source: AnswerSource | undefined;
  let rowid: number | undefined;
  /** The newest message when last noted: the position follows it later. */
  let mark: { rowid: number; at: number } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let lastError = "";
  /** Errors from chat.db itself, which have their own advice. */
  class ChatDbError extends Error {}
  const chatDb = async <T>(work: () => T | Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      throw new ChatDbError(message(e));
    }
  };
  // Rows past the read position: when a waiting one was first seen, and which
  // are already settled (they're read again until the waiting one is done).
  const heldSince = new Map<string, number>();
  const settled = new Set<string>();
  const keyOf = (row: TapRow) => `${row.rowid}/${row.chatRowid}`;
  const pending = new Map<string, Pending>();

  async function begin(): Promise<AnswerSource> {
    if (source) return source;
    const opened = await chatDb(deps.open);
    try {
      const latest = await chatDb(() => opened.latest());
      const saved = (await deps.position.lookup("chat.db"))?.rowid;
      // A saved position past the end means chat.db was replaced.
      // With none, start before the oldest card on record: its answer may
      // have come before chat.db could be read.
      const oldest = saved === undefined
        ? (await deps.cards.entries()).reduce((t, { value }) => Math.min(t, value.sentAt), Infinity)
        : Infinity;
      rowid = saved !== undefined ? Math.min(saved, latest)
        : oldest === Infinity ? latest
        : await chatDb(() => opened.before(oldest / 1000 - 60));
      mark = undefined;
      if (saved !== rowid) await deps.position.register("chat.db", { rowid });
      // Another watcher in this process may still be delivering some (the
      // service was restarted). Take those over only if that fails. Noted
      // before reading the store, so one finishing meanwhile isn't repeated.
      const elsewhere = [...inFlight].filter(([claim]) => !pending.has(claim));
      for (const { key, value } of await deps.deliveries.entries()) {
        const open = value.status === "pending" || value.status === "accepted";
        if (!open || pending.has(key) || elsewhere.some(([claim]) => claim === key)) continue;
        if (value.turns >= MAX_TURNS) {
          logger.error(`clawcards: gave up on an answer: the gateway stopped during each of the agent's ${value.turns} turns for it`);
          await deps.deliveries.register(key, { ...value, status: "failed" });
          continue;
        }
        pending.set(key, { claim: key, delivery: value, repeat: true, dueAt: 0, busy: false });
      }
      for (const [claim, other] of elsewhere) {
        void other.then(async () => {
          const delivery = await deps.deliveries.lookup(claim);
          if ((delivery?.status === "pending" || delivery?.status === "accepted") && !pending.has(claim)) {
            pending.set(claim, { claim, delivery, repeat: delivery.turns > 0, dueAt: 0, busy: false });
          }
        }).catch((e) => logger.error(`clawcards: couldn't check on an answer's delivery: ${message(e)}`));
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
    const record = isStoreKey(cardId) ? await deps.cards.lookup(cardId) : undefined;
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
      tapGuid: row.guid, status: "pending", attempts: 0, turns: 0,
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
    const db = await begin();
    const latest = await chatDb(() => db.latest());
    let next = rowid!;
    let waiting = false;
    // Page by page to the end, past rows that have to wait.
    for (let from = rowid!; ; ) {
      const rows = await chatDb(() => db.after(from, BATCH));
      for (const row of rows) {
        const key = keyOf(row);
        if (!settled.has(key)) {
          if (await settle(row)) settled.add(key);
          else waiting = true;
        }
        if (!waiting) next = row.rowid;
      }
      if (rows.length < BATCH || stopped) break;
      from = rows.at(-1)!.rowid;
    }
    // Follow ordinary messages too, or every pass would scan them all again.
    // A minute behind: a card's row may be filled in after it's inserted.
    if (!waiting && (!mark || now() - mark.at >= HOLD_MS)) {
      if (mark) next = Math.max(next, mark.rowid);
      mark = { rowid: latest, at: now() };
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
      let turnFailed = false;
      try {
        const receipt = deps.events.enqueueSessionEvent(p.repeat ? `${text}\n${REPEAT_NOTE}` : text, {
          agentId, sessionKey, createIfMissing: true, ...(deliveryContext ? { deliveryContext } : {}),
        });
        receipt.settled.catch(() => {}); // awaited below, if it's accepted
        const accepted = await receipt.accepted;
        if (!accepted.ok) {
          error = accepted.error;
        } else {
          p.repeat = true; // from here on, any retry is a second telling
          turnFailed = true; // until it's known to have ended well
          await save({ status: "accepted", turns: p.delivery.turns + 1 });
          // The gateway's queue is in memory, so it isn't done until the
          // turn ends. The person can't tap again: if the turn fails (the
          // model was down, say), tell the agent once more.
          const outcome = await receipt.settled;
          if (outcome.status === "cancelled" && stopped) return; // the gateway is stopping: the next start tells the agent
          if (outcome.status !== "failed") {
            pending.delete(p.claim);
            await save({ status: "delivered" });
            return;
          }
          error = "the agent's turn failed";
        }
      } catch (e) {
        error = message(e);
      }
      const attempts = p.delivery.attempts + (turnFailed ? 0 : 1);
      const giveUp = attempts >= MAX_ATTEMPTS || p.delivery.turns >= MAX_TURNS;
      p.dueAt = now() + Math.min(5000 * 2 ** Math.max(attempts - 1, 0), MAX_BACKOFF_MS);
      const tries = `${attempts} refused, ${p.delivery.turns} turns`;
      if (giveUp) {
        pending.delete(p.claim);
        logger.error(`clawcards: gave up telling the agent about an answer (${tries}): ${error}`);
      } else {
        logger.warn(`clawcards: couldn't tell the agent about an answer (${tries}), trying again: ${error}`);
      }
      await save({ attempts, status: giveUp ? "failed" : "pending" });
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
          e instanceof ChatDbError
            ? `clawcards: can't read answers from chat.db: ${lastError}. The gateway must run on the Mac that has Messages, with Full Disk Access (or set chatDbPath). Still trying.`
            : `clawcards: can't process answers: ${lastError}. Still trying.`,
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
