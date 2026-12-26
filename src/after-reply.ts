// The card after the reply. On a turn that needs an answer, OpenClaw counts
// only the agent's final reply (or a messaging tool's send) as that answer: a
// plugin's own send followed by NO_REPLY makes it ask the model again, and the
// text goes twice. So cards and updates for the conversation the agent is
// answering wait here, and go right after the agent's own reply is delivered.
//
// A run (one turn) queues at most one new card and any number of updates: its
// batch. The run's first final reply payload arms it (reply_payload_sending
// carries the run). message_sent doesn't carry one (OpenClaw 2026.10.4,
// durable iMessage delivery), so the first message sent in that session after
// arming starts the reply's burst: messages less than a quiet window apart
// belong to it, and a failed one ends it. When the burst ends, each item goes
// if what was delivered names what it requires (an approval's "[CODE]");
// others expire, unsent. Each item ends one way, sent or expired, under a claim
// in the gateway's store. Logs name cards by id only: never chats or text.
//
// The agent was told its card is queued, so once its reply has been delivered,
// anything that then doesn't go starts a turn to say so. That turn answers no
// message, so what it sends goes at once and reports at once: it queues
// nothing, and can't end up here again. When the reply itself never arrived
// (none written, stopped, not delivered), its cards are only logged.

import { createHash } from "node:crypto";
import type { Config } from "./config.ts";
import type { DeliveryContext, KeyedStore, PluginLogger } from "./host.ts";
import { ImsgError, type Imsg } from "./imsg.ts";
import { hasHidden } from "./hidden.ts";
import { withCardLock } from "./locks.ts";
import { keepVersions, storable, usedUp, type CardVersion, type SentCard } from "./store.ts";
import type { ChatTarget } from "./targets.ts";
import type { Notice } from "./watcher.ts";

/** How long a batch may wait for its run's reply, from its last item queued. */
export const QUEUE_TTL_MS = 10 * 60_000;
/** How soon after arming the reply must start arriving. */
export const ARM_WINDOW_MS = 60_000;
/** Quiet that ends a reply's burst of messages (the gateway reports a delivery's messages together). */
export const AFTER_REPLY_MS = 3000;
const CALL_TTL_MS = 30 * 60_000;
const MAX_CALLS = 500;

/** Claims: one per queued item, "sent" or "expired". */
export const CLAIMS = { namespace: "after-reply-claims", maxEntries: 5000, defaultTtlMs: 7 * 24 * 3600 * 1000 };

type Common = {
  cardId: string; target: ChatTarget; url: string; summary: string; detail: string;
  /** What the delivered reply must include for this item to go, filled. */
  needs?: string;
  /** Unique within the run's batch: "send:<seq>" or "update:<seq>:<n>". */
  key: string;
  /** Whom to tell, and where their replies go, if it doesn't go. */
  agentId?: string;
  deliveryContext?: DeliveryContext;
};
export type Item =
  | (Common & { kind: "send" })
  | (Common & {
    kind: "update"; version: CardVersion; closing: boolean;
    /** The card's nextVersion when queued: if it has moved on, this update is stale. */
    base: number;
    /** The card to keep on record, unless this only closes it. */
    card?: Record<string, unknown>;
  });

type Batch = {
  seq: number;
  runId: string;
  sessionKey: string;
  items: Item[];
  sendReserved: boolean;
  state: "queued" | "armed" | "collecting" | "done";
  armedAt?: number;
  armedSession?: string;
  /** The run's final reply payloads, as they left the agent: what counts as its reply. */
  replies: string[];
  delivered: string;
  timer?: () => void;
};

export type Timers = { set: (fn: () => void, ms: number) => () => void };
const realTimers: Timers = {
  set(fn, ms) {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return () => clearTimeout(t);
  },
};

// Outlive one registration, like the watcher's inFlight: a config change
// registers the plugin again while a run's tools and hooks are in flight.
const calls = new Map<string, { runId: string; at: number }>();
const batches = new Map<string, Batch>();
/** Runs whose batch has ended: a late call there can't start another. */
const finished = new Set<string>();
const MAX_FINISHED = 1000;
let nextSeq = 1;

/** For tests: forget everything queued. */
export function resetAfterReply() {
  for (const b of batches.values()) b.timer?.();
  calls.clear();
  batches.clear();
  finished.clear();
}

const MAX_WORDS = 2000; // the comparison below is quadratic
/** Letters and digits only: the channel strips markdown and redraws bullets before it reports a message. */
const words = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/**
 * Whether a delivered message is this payload, or a piece of it if the channel
 * split a long one. Another plugin may rewrite a few words on the way out (one
 * that swaps placeholders for names, say), so equality is too strict. A piece
 * of under 5 words proves little: it counts only once the reply has begun.
 */
export function samePayload(payload: string, delivered: string, begun = false): boolean {
  const a = words(payload);
  const b = words(delivered);
  if (!a.length || !b.length) return false;
  if (a.join(" ") === b.join(" ")) return true;
  if ((begun || b.length >= 5) && ` ${a.join(" ")} `.includes(` ${b.join(" ")} `)) return true;
  if (a.length > MAX_WORDS || b.length > MAX_WORDS) return false;
  const row = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(row[j]!, row[j - 1]!);
      diag = up;
    }
  }
  const common = row[b.length]!;
  if (common / Math.max(a.length, b.length) >= 0.8) return true;
  return b.length >= 5 && b.length < a.length && common / b.length >= 0.9;
}

const callKey = (sessionKey: string, toolCallId: string) => `${sessionKey}\u0000${toolCallId}`;
/** Short and fixed-length, whatever the card id: the store takes keys of 512 bytes at most. */
export const claimKey = (cardId: string, runId: string, itemKey: string) =>
  `flush:${createHash("sha256").update(`${cardId}\u0000${runId}\u0000${itemKey}`).digest("hex").slice(0, 40)}`;

/** Why an item didn't go, for the agent. `maybe`: it may have arrived all the same. */
type Problem = { item: Item; why: string; maybe?: true };

/** What the agent is told about them. It stands alone, as an answer's text does. */
export function unsentText(problems: Problem[]): string {
  const facts = problems.map(({ item, why, maybe }) => ({
    cardId: item.cardId, card: item.summary, what: item.kind === "send" ? "new card" : "update", why, ...(maybe ? { mayHaveArrived: true } : {}),
  }));
  const failed = problems.filter((p) => !p.maybe);
  const card = failed.some((p) => p.item.kind === "send");
  const update = failed.some((p) => p.item.kind === "update");
  const maybe = (kind: Item["kind"]) => problems.some((p) => p.maybe && p.item.kind === kind);
  return [
    "[ClawCards] Your reply arrived, but what you queued to go after it didn't all follow.",
    JSON.stringify({ notSent: facts }, null, 1),
    ...(card ? ["They never saw the new card. Try it once more now with clawcards_send and the same id: on a turn this started it goes at once, and the result says whether it went."] : []),
    ...(update ? ["A card whose update didn't go still shows what it did before. Try the update once more now with clawcards_update: on a turn this started it goes at once, and the result says whether it went."] : []),
    ...(maybe("send") ? ["A new card that may have arrived, don't send again: say what it asked in a message, in case they can't see it."] : []),
    // The same content is the same version, so a repeat can't be answered twice.
    ...(maybe("update") ? ["An update that may have arrived, make once more now with clawcards_update, exactly as it was: it replaces the card in place, so if it did arrive nothing changes."] : []),
    "If something still doesn't go and your reply didn't already say all they need to answer in words, send one short message that does. Otherwise, if they sent no message in this turn, end it with exactly NO_REPLY and no other text.",
  ].join("\n");
}

export type OutboxDeps = {
  config: () => Config | null;
  store: () => KeyedStore<SentCard>;
  claims: () => KeyedStore<{ outcome: "sent" | "expired" }>;
  imsg: () => Imsg;
  logger: PluginLogger;
  /** Starts a turn to say something didn't go (watcher.ts `tell`); false when it can't. */
  tell?: (id: string, notice: Notice) => Promise<boolean>;
  now?: () => number;
  timers?: Timers;
};

export type Outbox = ReturnType<typeof createOutbox>;

const normal = (s: string) => s.normalize("NFKC");

export function createOutbox(deps: OutboxDeps) {
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? realTimers;
  const log = deps.logger;

  const schedule = (b: Batch, ms: number, fn: () => void) => {
    b.timer?.();
    b.timer = timers.set(fn, ms);
  };
  const live = (runId: string): Batch | undefined => {
    const b = batches.get(runId);
    return b && b.state !== "done" ? b : undefined;
  };
  function ensure(runId: string, sessionKey: string): Batch | null {
    const b = live(runId);
    if (b) return b.sessionKey === sessionKey ? b : null;
    if (finished.has(runId)) return null;
    const fresh: Batch = { seq: nextSeq++, runId, sessionKey, items: [], sendReserved: false, state: "queued", replies: [], delivered: "" };
    batches.set(runId, fresh);
    schedule(fresh, QUEUE_TTL_MS, () => void expire(fresh, "no reply in time"));
    return fresh;
  }

  const claim = (runId: string, item: Item, outcome: "sent" | "expired") =>
    deps.claims().registerIfAbsent(claimKey(item.cardId, runId, item.key), { outcome });

  /** False when it had already ended another way. */
  async function expireItem(runId: string, item: Item, why: string): Promise<boolean> {
    try {
      if (!(await claim(runId, item, "expired"))) return false;
      if (item.kind === "send") {
        await withCardLock(item.cardId, async () => {
          const row = await deps.store().lookup(item.cardId);
          if (row?.status === "queued" && row.queue?.key === item.key && row.queue.runId === runId) await deps.store().delete(item.cardId);
        });
      }
      log.info(`clawcards: ${item.kind === "send" ? "card" : "update to card"} ${item.cardId} dropped, unsent (${why})`);
    } catch (e) {
      log.warn(`clawcards: couldn't drop queued ${item.cardId}: ${(e as Error).message}`);
    }
    return true;
  }

  /** Ended: takes nothing more. Stays in `batches` (so the sweep leaves its cards) until `forget`. */
  function end(b: Batch) {
    b.state = "done";
    b.timer?.();
    finished.add(b.runId);
    while (finished.size > MAX_FINISHED) finished.delete(finished.values().next().value!);
  }

  const forget = (b: Batch) => batches.get(b.runId) === b && batches.delete(b.runId);

  async function expire(b: Batch, why: string) {
    if (b.state === "done") return;
    end(b);
    try {
      for (const item of b.items) await expireItem(b.runId, item, why);
    } finally {
      forget(b);
    }
  }

  /** Sends it, or says why it didn't go. Nothing to say when a later change overtook it. */
  async function sendOne(runId: string, item: Item, config: Config): Promise<Problem | undefined> {
    const store = deps.store();
    const imsg = deps.imsg();
    // Marked only if it required something and the reply named it (settleItems checked).
    const led = item.needs !== undefined ? { led: true as const } : {};
    if (item.kind === "send") {
      const row = await store.lookup(item.cardId);
      if (row?.status !== "queued" || row.queue?.key !== item.key || row.queue.runId !== runId) {
        log.warn(`clawcards: queued card ${item.cardId} is gone; not sent`);
        return { item, why: "its record is gone" };
      }
      const versions = row.versions.map((v, i) => (i === row.versions.length - 1 ? { ...v, ...led } : v));
      const { queue: _q, ...rest } = row;
      const sending: SentCard = storable({ ...rest, status: "sending", sentAt: now(), updatedAt: now(), versions });
      await store.register(item.cardId, sending);
      let sent;
      try {
        sent = await imsg.sendBalloon({ target: item.target, balloonId: config.balloonId, url: item.url, summary: item.summary, detail: item.detail });
      } catch (e) {
        const maybe = e instanceof ImsgError && e.uncertain;
        log.warn(`clawcards: card ${item.cardId} after the reply failed: ${(e as Error).message}`);
        if (maybe) await store.register(item.cardId, { ...sending, status: "unknown" });
        else await store.delete(item.cardId);
        return { item, why: (e as Error).message, ...(maybe ? { maybe } : {}) };
      }
      await store.register(item.cardId, storable({ ...sending, status: "sent", guid: sent.guid, session: sent.session }));
      log.info(`clawcards: sent card ${item.cardId} after the reply`);
      return;
    }
    // An update: to the card as it stands now.
    const prior = await store.lookup(item.cardId);
    if (prior?.status !== "sent" || !prior.session || !prior.guid) {
      log.warn(`clawcards: update to card ${item.cardId} not sent: the card can't be updated now`);
      return { item, why: "the card can't be updated now" };
    }
    if ((prior.nextVersion ?? 1) !== item.base || (prior.voided && !item.closing)) {
      log.info(`clawcards: update to card ${item.cardId} dropped, unsent (the card changed while it waited)`);
      return;
    }
    const versions = prior.versions ?? [];
    const last = versions.at(-1);
    const same = last?.print === item.version.print;
    if (usedUp(prior, item.version)) {
      // They tapped it while this waited: that answer has its own turn.
      log.info(`clawcards: update to card ${item.cardId} dropped, unsent (it was answered while it waited)`);
      return;
    }
    const version: CardVersion = same ? { ...last!, ...led } : { ...item.version, n: prior.nextVersion ?? 1, ...led };
    const next: SentCard = same
      ? { ...prior, versions: [...versions.slice(0, -1), version] }
      : { ...prior, versions: keepVersions([...versions, version]), nextVersion: version.n + 1 };
    if (item.card) next.card = item.card;
    // Recorded before sending, as an immediate update is: it can be tapped before imsg returns.
    await store.register(item.cardId, storable(next));
    try {
      await imsg.sendBalloon({
        target: item.target, balloonId: config.balloonId, url: item.url, summary: item.summary, detail: item.detail,
        session: prior.session, replaceGuid: prior.guid,
      });
    } catch (e) {
      const maybe = e instanceof ImsgError && e.uncertain;
      log.warn(`clawcards: update to card ${item.cardId} after the reply failed: ${(e as Error).message}`);
      if (!maybe) await store.register(item.cardId, storable({ ...prior, nextVersion: next.nextVersion }));
      return { item, why: (e as Error).message, ...(maybe ? { maybe } : {}) };
    }
    await store.register(item.cardId, storable({ ...next, updatedAt: now(), updates: prior.updates + 1 }));
    log.info(`clawcards: updated card ${item.cardId} after the reply`);
  }

  /** The reply's burst is over: each item goes if it was named, closing updates first and the new card last. */
  async function settle(b: Batch) {
    if (b.state !== "collecting") return;
    end(b);
    try {
      await settleItems(b);
    } finally {
      forget(b);
    }
  }

  async function settleItems(b: Batch) {
    const config = deps.config();
    const problems: Problem[] = [];
    const rank = (i: Item) => (i.kind === "send" ? 2 : i.closing ? 0 : 1);
    for (const item of [...b.items].sort((x, y) => rank(x) - rank(y))) {
      if (!config || (item.needs !== undefined && !b.delivered.includes(item.needs))) {
        if (await expireItem(b.runId, item, "the reply didn't name it")) problems.push({ item, why: config ? `your reply didn't include "${item.needs}", which it needs` : "the plugin isn't configured" });
        continue;
      }
      if (item.needs !== undefined && hasHidden(b.delivered)) {
        if (await expireItem(b.runId, item, "the reply has hidden characters or a direction override")) {
          problems.push({ item, why: "your reply holds an invisible or direction-changing character, which a message asking for this can't" });
        }
        continue;
      }
      try {
        if (!(await claim(b.runId, item, "sent"))) continue;
        const problem = await withCardLock(item.cardId, () => sendOne(b.runId, item, config));
        if (problem) problems.push(problem);
      } catch (e) {
        // The store, before or after the send: it may have gone.
        log.warn(`clawcards: ${item.cardId} after the reply failed: ${(e as Error).message}`);
        problems.push({ item, why: (e as Error).message, maybe: true });
      }
    }
    if (problems.length) await report(b, problems);
  }

  /** Tells the agent, once a batch, what didn't go. Its reply has been delivered by now. */
  async function report(b: Batch, problems: Problem[]) {
    const { agentId, deliveryContext } = problems[0]!.item;
    const id = `unsent:${createHash("sha256").update(b.runId).digest("hex").slice(0, 40)}`;
    try {
      const told = await deps.tell?.(id, {
        text: unsentText(problems), sessionKey: b.sessionKey, ...(agentId ? { agentId } : {}), ...(deliveryContext ? { deliveryContext } : {}),
      });
      if (!told) log.warn("clawcards: no way to tell the agent what didn't go after its reply");
    } catch (e) {
      log.warn(`clawcards: couldn't tell the agent what didn't go after its reply: ${(e as Error).message}`);
    }
  }

  return {
    /** before_tool_call: which run each of our calls belongs to, per session. */
    beforeToolCall(event: { toolName?: string; runId?: string; toolCallId?: string }, ctx: { runId?: string; toolCallId?: string; sessionKey?: string }) {
      const runId = event.runId ?? ctx.runId;
      // Any tool call means what the run has said so far wasn't its reply yet.
      const b = runId ? live(runId) : undefined;
      if (b && b.sessionKey === ctx.sessionKey && (b.state === "armed" || b.state === "collecting")) {
        b.state = "queued";
        b.replies = [];
        b.delivered = "";
        schedule(b, QUEUE_TTL_MS, () => void expire(b, "no reply in time"));
      }
      if (event.toolName !== "clawcards_send" && event.toolName !== "clawcards_update") return;
      const id = event.toolCallId ?? ctx.toolCallId;
      if (!id || !runId || !ctx.sessionKey) return;
      const t = now();
      for (const [k, v] of calls) if (t - v.at > CALL_TTL_MS) calls.delete(k);
      while (calls.size >= MAX_CALLS) calls.delete(calls.keys().next().value!);
      calls.set(callKey(ctx.sessionKey, id), { runId, at: t });
    },

    /** The run a tool call belongs to, if its hook told us; read once. */
    runOf(toolCallId: string, sessionKey: string): string | null {
      const k = callKey(sessionKey, toolCallId);
      const found = calls.get(k);
      calls.delete(k);
      return found?.runId ?? null;
    },

    /**
     * Takes the run's one new-card slot, synchronously (parallel calls can't
     * both get it): the item key for the card, or null if it's taken.
     */
    reserveSend(runId: string, sessionKey: string): string | null {
      const b = ensure(runId, sessionKey);
      if (!b || b.sendReserved || b.state !== "queued") return null;
      b.sendReserved = true;
      return `send:${b.seq}`;
    },
    releaseSend(runId: string) {
      const b = live(runId);
      if (b) b.sendReserved = false;
    },

    /** The card an update already queued in this run will show, if any. */
    queuedCard(runId: string, cardId: string): Record<string, unknown> | undefined {
      const item = live(runId)?.items.find((i) => i.kind === "update" && i.cardId === cardId);
      return item?.kind === "update" ? item.card : undefined;
    },

    /** Queues an item for the run; false if the run can't take it (another session's, or already replying). */
    queue(runId: string, sessionKey: string, item: Omit<Common, "key"> & ({ kind: "send"; key: string } | { kind: "update"; version: CardVersion; closing: boolean; base: number; card?: Record<string, unknown> })): boolean {
      const b = ensure(runId, sessionKey);
      if (!b || b.state !== "queued") return false;
      const key = item.kind === "send" ? item.key : `update:${b.seq}:${b.items.length}`;
      // A later update to the same card replaces an earlier one: only the last shows.
      if (item.kind === "update") b.items = b.items.filter((i) => !(i.kind === "update" && i.cardId === item.cardId));
      b.items.push({ ...item, key } as Item);
      schedule(b, QUEUE_TTL_MS, () => void expire(b, "no reply in time"));
      return true;
    },

    /**
     * reply_payload_sending: the run's reply (final, or streamed in blocks) arms
     * its batch, and is what counts as its reply. Never edits it.
     */
    replyPayload(event: { payload?: { text?: unknown }; kind?: string; sessionKey?: string; runId?: string }, ctx: { sessionKey?: string; runId?: string }) {
      if (event.kind === "tool") return;
      const b = live(event.runId ?? ctx.runId ?? "");
      if (!b) return;
      if (typeof event.payload?.text === "string" && b.replies.length < 500) b.replies.push(normal(event.payload.text));
      if (b.state !== "queued") return;
      b.state = "armed";
      b.armedAt = now();
      b.armedSession = event.sessionKey ?? ctx.sessionKey ?? b.sessionKey;
      schedule(b, ARM_WINDOW_MS, () => void expire(b, "its reply wasn't delivered in time"));
    },

    /** message_sent: no run on it, so the first send in the session after arming starts the reply's burst. */
    messageSent(event: { success?: boolean; content?: unknown; sessionKey?: string }, ctx: { sessionKey?: string }) {
      const session = event.sessionKey ?? ctx.sessionKey;
      if (!session) return;
      const content = typeof event.content === "string" ? normal(event.content) : "";
      for (const b of [...batches.values()]) {
        if (b.armedSession !== session || (b.state !== "armed" && b.state !== "collecting")) continue;
        // Another run's message in the session (a heartbeat, a tap's turn) isn't this reply.
        if (!b.replies.some((r) => samePayload(r, content, b.state === "collecting"))) {
          log.info(`clawcards: a message sent while ${b.items.map((i) => i.cardId).join(", ")} waits isn't the reply (${words(content).length} words)`);
          continue;
        }
        if (event.success === false) {
          // Before any of the reply arrived, nothing goes; after some did, what arrived decides.
          if (b.state === "armed") void expire(b, "its reply failed");
          else schedule(b, 0, () => void settle(b));
          continue;
        }
        if (event.success !== true) continue; // unknown: neither part of the reply nor a failure
        if (b.state === "armed") {
          if (now() - b.armedAt! > ARM_WINDOW_MS) {
            void expire(b, "its reply wasn't delivered in time");
            continue;
          }
          b.state = "collecting";
        }
        b.delivered += `${content}\n`;
        schedule(b, AFTER_REPLY_MS, () => void settle(b));
      }
    },

    /** Queued cards a stopped gateway left: nothing in memory will send them. */
    async sweep() {
      const store = deps.store();
      const t = now();
      const deadline = QUEUE_TTL_MS + ARM_WINDOW_MS + AFTER_REPLY_MS;
      for (const { key, value } of await store.entries()) {
        try {
          if (value.status !== "queued" || t - value.sentAt <= deadline) continue;
          // Any batch still holding it, settling included, decides its fate.
          if ([...batches.values()].some((b) => b.items.some((i) => i.cardId === key))) continue;
          const q = value.queue ?? { runId: "none", key: "none" };
          const won = await deps.claims().registerIfAbsent(claimKey(key, q.runId, q.key), { outcome: "expired" });
          // A flush that claimed it and then stopped before sending leaves it
          // queued for good; long past any send, it's safe to retire anyway.
          if (!won && t - value.sentAt <= 2 * deadline) continue;
          await withCardLock(key, async () => {
            const row = await store.lookup(key);
            if (row?.status === "queued") await store.delete(key);
          });
          log.info(`clawcards: card ${key} dropped, unsent (left queued by a restart)`);
        } catch (e) {
          log.warn(`clawcards: sweep of ${key} failed: ${(e as Error).message}`);
        }
      }
    },
  };
}
