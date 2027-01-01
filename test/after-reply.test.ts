// The card after the reply (src/after-reply.ts), through the real tools, with a
// fake clock, timers and imsg. The gateway's hooks are called as OpenClaw
// 2026.10.4 calls them: before_tool_call and reply_payload_sending carry the
// run; message_sent carries only the session (seen live, 2026-12-21).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import { AFTER_REPLY_MS, ARM_WINDOW_MS, claimKey, createOutbox, QUEUE_TTL_MS, resetAfterReply, type Timers } from "../src/after-reply.ts";
import { parseConfig, type Config } from "../src/config.ts";
import type { AgentTool, ToolContext } from "../src/host.ts";
import { answerText, fingerprint, judge, untouched } from "../src/answers.ts";
import { decodeCardUrl } from "../src/card.ts";
import { ImsgError } from "../src/imsg.ts";
import { memoryStore, type SentCard } from "../src/store.ts";
import { createToolFactory, TEXT_GAP_MS } from "../src/tools.ts";
import { approval } from "./template-fixture.ts";

const root = new URL("../", import.meta.url);
const exampleCard = () => JSON.parse(readFileSync(new URL("examples/cards/dinner-pick.json", root), "utf8"));
const SESSION = "agent:main:imessage:dm";
const here: ToolContext = { agentId: "main", sessionKey: SESSION, requesterSenderId: "+15550000001", deliveryContext: { channel: "imessage", to: "+1 (555) 000-0001" } };
const withRule = () => ({ ...approval(), text: { required: true, includes: "[{{code}}]" } });
const vars = { code: "K7QM", summary: "Synthetic Air: 1 change", changes: [{ what: "SY 101", change: "9:40 → 10:15" }] };

function world(opts: { failBalloon?: "definite" | "uncertain"; tell?: false; chatGuid?: (rowid: number) => Promise<string | null> } = {}) {
  let clock = 1_000_000;
  const pending: { at: number; fn: () => void; live: boolean }[] = [];
  const timers: Timers = {
    set(fn, ms) {
      const t = { at: clock + ms, fn, live: true };
      pending.push(t);
      return () => void (t.live = false);
    },
  };
  /** Moves the clock, firing timers due by then, in order. */
  const advance = async (ms: number) => {
    const until = clock + ms;
    for (;;) {
      const due = pending.filter((t) => t.live && t.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = due.at;
      due.live = false;
      due.fn();
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    clock = until;
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const store = memoryStore<SentCard>();
  const claims = memoryStore<{ outcome: "sent" | "expired" }>();
  const sent: { kind: "card" | "update"; summary: string }[] = [];
  /** Waits between a text and its card. */
  const slept: number[] = [];
  const details: string[] = [];
  const cards: Record<string, any>[] = [];
  let n = 0;
  const imsg = {
    async sendText() { return { guid: "T" }; },
    async sendBalloon(r: { summary: string; detail: string; url: string; replaceGuid?: string }) {
      if (opts.failBalloon) throw new ImsgError("imsg failed", { uncertain: opts.failBalloon === "uncertain" });
      sent.push({ kind: r.replaceGuid ? "update" : "card", summary: r.summary });
      details.push(r.detail);
      if (r.url.length > 5) cards.push(decodeCardUrl(r.url)!);
      n += 1;
      return { guid: `G${n}`, session: "S" };
    },
  };
  const logs: string[] = [];
  const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const config = (parseConfig({ teamId: "ABCDE12345" }) as { ok: true; config: Config }).config;
  const told: { id: string; text: string; sessionKey: string; agentId?: string }[] = [];
  const outbox = createOutbox({
    config: () => config, store: () => store, claims: () => claims, imsg: () => imsg as never, logger, now: () => clock, timers,
    ...(opts.tell === false ? {} : { tell: async (id, notice) => (told.push({ id, ...notice }), true) }),
  });
  const factory = createToolFactory({
    config, configProblems: [], store: () => store, templates: () => memoryStore(), pinned: () => new Map([["approval", withRule()]]),
    reserved: () => new Set(["approval"]), imsg: () => imsg as never, chatGuid: opts.chatGuid ?? (async () => null), logger, answers: () => true,
    now: () => clock, outbox, sleep: async (ms) => void slept.push(ms),
  });
  const tools = (ctx = here) => Object.fromEntries((factory(ctx) as AgentTool[]).map((t) => [t.name, t])) as Record<string, AgentTool>;
  let calls = 0;
  /** A tool call in a run, as OpenClaw makes it: before_tool_call first. */
  const call = async (run: string, name: string, params: unknown, ctx = here) => {
    const id = `call-${++calls}`;
    outbox.beforeToolCall({ toolName: name, runId: run, toolCallId: id }, { sessionKey: ctx.sessionKey });
    return (await tools(ctx)[name]!.execute(id, params)).details as Record<string, unknown>;
  };
  /** Both halves of a call, so two can run in parallel. */
  const start = (run: string, name: string, params: unknown, ctx = here) => {
    const id = `call-${++calls}`;
    outbox.beforeToolCall({ toolName: name, runId: run, toolCallId: id }, { sessionKey: ctx.sessionKey });
    return tools(ctx)[name]!.execute(id, params).then((r) => r.details as Record<string, unknown>);
  };
  const reply = (run: string, text: string) => outbox.replyPayload({ kind: "final", payload: { text }, sessionKey: SESSION, runId: run }, {});
  const delivered = (content: string, success = true, session = SESSION) => outbox.messageSent({ success, content, sessionKey: session }, {});
  return { tools, advance, slept, store, claims, sent, details, cards, logs, told, opts, outbox, call, start, reply, delivered, now: () => clock };
}

beforeEach(() => resetAfterReply());

describe("the card after the reply", () => {
  test("a proposal card waits for the reply naming its code, then goes once after a quiet window", async () => {
    const w = world();
    const d = await w.call("R1", "clawcards_send", { template: "approval", vars });
    assert.deepEqual(d, { ok: true, queued: true, cardId: "approval-K7QM" });
    assert.equal((await w.store.lookup("approval-K7QM"))!.status, "queued");
    assert.deepEqual(w.sent, [], "nothing goes with the tool call");
    w.reply("R1", "Proposal [K7QM]: SY 101 moves to 10:15. Reply OK K7QM, or tap Approve.");
    w.delivered("Proposal [K7QM]: SY 101 moves to 10:15. Reply OK K7QM, or tap Approve.");
    await w.advance(AFTER_REPLY_MS - 1);
    assert.deepEqual(w.sent, [], "waits out the quiet window");
    await w.advance(1);
    assert.deepEqual(w.sent, [{ kind: "card", summary: "[K7QM] Synthetic Air: 1 change" }]);
    const row = (await w.store.lookup("approval-K7QM"))!;
    assert.equal(row.status, "sent");
    assert.equal(row.versions.at(-1)!.led, true, "the version sent after its reply is marked");
    w.delivered("[K7QM] again");
    await w.advance(10 * AFTER_REPLY_MS);
    assert.equal(w.sent.length, 1, "never twice");
  });

  test("more of the same reply restarts the quiet window", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "[K7QM] part one of the proposal");
    w.reply("R1", "part two of the proposal");
    w.delivered("[K7QM] part one of the proposal");
    await w.advance(AFTER_REPLY_MS - 500);
    w.delivered("part two of the proposal");
    await w.advance(AFTER_REPLY_MS - 500);
    assert.deepEqual(w.sent, []);
    await w.advance(500);
    assert.equal(w.sent.length, 1);
  });

  test("a reply that doesn't name the code never arms it: it expires, unsent, and frees its id", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Card's below.");
    w.delivered("Card's below.");
    await w.advance(QUEUE_TTL_MS + 1);
    assert.deepEqual(w.sent, []);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
    assert.ok(w.logs.some((l) => /card approval-K7QM dropped, unsent/.test(l)));
  });

  test("only the first message after arming counts: a failed or codeless one disarms it for good", async () => {
    for (const first of [{ content: "[K7QM]", success: false }, { content: "a heartbeat line", success: true }]) {
      resetAfterReply();
      const w = world();
      await w.call("R1", "clawcards_send", { template: "approval", vars });
      w.reply("R1", "[K7QM] in full");
      w.delivered(first.content, first.success);
      await w.advance(AFTER_REPLY_MS);
      w.delivered("Next turn's reply naming [K7QM]");
      await w.advance(QUEUE_TTL_MS + ARM_WINDOW_MS);
      assert.deepEqual(w.sent, [], JSON.stringify(first));
      assert.equal(await w.store.lookup("approval-K7QM"), undefined);
    }
  });

  test("a reply delivered after the window, another session's message, or another run's reply never sends it", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R2", "[K7QM] from another run");
    w.delivered("[K7QM]", true, "agent:main:other");
    await w.advance(5000);
    assert.deepEqual(w.sent, [], "not armed by another run; other sessions ignored");
    w.reply("R1", "[K7QM] in full");
    await w.advance(ARM_WINDOW_MS + 1);
    w.delivered("[K7QM] late");
    await w.advance(QUEUE_TTL_MS);
    assert.deepEqual(w.sent, []);
  });

  test("text for this conversation, and a second card in one turn, are refused with nothing queued", async () => {
    const w = world();
    const withText = await w.call("R1", "clawcards_send", { template: "approval", vars, text: "[K7QM] details" });
    assert.match(String(withText.error), /Leave out `text`.*write it as your reply/);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
    assert.equal((await w.call("R1", "clawcards_send", { card: exampleCard() })).ok, true);
    const second = await w.call("R1", "clawcards_send", { template: "approval", vars });
    assert.match(String(second.error), /already queued a card in this turn/);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
  });

  test("a card with no code rule goes after the first delivered message of its reply", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Here are the options.");
    w.delivered("Here are the options.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((s) => s.kind), ["card"]);
  });

  test("a failed send frees the id; an uncertain one keeps it as unknown", async () => {
    for (const mode of ["definite", "uncertain"] as const) {
      resetAfterReply();
      const w = world({ failBalloon: mode });
      await w.call("R1", "clawcards_send", { template: "approval", vars });
      w.reply("R1", "[K7QM]");
      w.delivered("[K7QM]");
      await w.advance(AFTER_REPLY_MS);
      const row = await w.store.lookup("approval-K7QM");
      assert.equal(row?.status, mode === "definite" ? undefined : "unknown", mode);
    }
  });

  const notSent = (text: string) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)).notSent;

  test("the agent is told when what it queued doesn't follow its delivered reply", async () => {
    for (const mode of ["definite", "uncertain"] as const) {
      resetAfterReply();
      const w = world({ failBalloon: mode });
      await w.call("R1", "clawcards_send", { card: exampleCard() });
      w.reply("R1", "Three places.");
      w.delivered("Three places.");
      await w.advance(AFTER_REPLY_MS);
      assert.equal(w.told.length, 1, mode);
      const { text, sessionKey, agentId } = w.told[0]!;
      assert.deepEqual([sessionKey, agentId], [SESSION, "main"]);
      assert.deepEqual(notSent(text), [{ cardId: "dinner-pick", card: exampleCard().summary, what: "new card", why: "imsg failed", ...(mode === "uncertain" ? { mayHaveArrived: true } : {}) }]);
      assert.equal(/Try it once more/.test(text), mode === "definite", "one that may have arrived isn't sent twice");
      assert.equal(/don't send again/.test(text), mode === "uncertain");
      assert.match(text, /if they sent no message in this turn, end it with exactly NO_REPLY/);
    }
  });

  test("told so, it can send the same card at once, and hears at once if that fails too", async () => {
    const w = world({ failBalloon: "definite" });
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Three places.");
    w.delivered("Three places.");
    await w.advance(AFTER_REPLY_MS);
    // The turn the notice starts answers no message, so nothing in it queues.
    const { requesterSenderId: _, ...woken } = here;
    const again = await w.call("R2", "clawcards_send", { card: exampleCard() }, woken);
    assert.equal(again.ok, false);
    assert.match(String(again.error), /imsg failed/);
    await w.advance(QUEUE_TTL_MS);
    assert.equal(w.told.length, 1, "so it can't go round again");
    delete w.opts.failBalloon;
    assert.equal((await w.call("R3", "clawcards_send", { card: exampleCard() }, woken)).ok, true);
  });

  test("the agent is told when its reply left out the code, or hid something", async () => {
    for (const [said, why] of [["All set.", /didn't include "\[K7QM\]"/], ["[K7QM]\u202E", /invisible or direction-changing/]] as const) {
      resetAfterReply();
      const w = world();
      await w.call("R1", "clawcards_send", { template: "approval", vars });
      w.reply("R1", said);
      w.delivered(said);
      await w.advance(AFTER_REPLY_MS);
      assert.equal(w.sent.length, 0);
      assert.match(notSent(w.told[0]!.text)[0].why, why);
    }
  });

  test("an update that fails after the reply is told too, and one overtaken by a later change isn't", async () => {
    const w = world();
    const { requesterSenderId: _, ...woken } = here;
    const plain = { ...exampleCard(), body: exampleCard().body.filter((n: { type: string }) => n.type !== "chips") };
    await w.call("R0", "clawcards_send", { card: plain }, woken);
    w.opts.failBalloon = "definite";
    const closing = await w.call("R1", "clawcards_update", { id: "dinner-pick", outcome: { label: "Booked" } });
    assert.equal(closing.queued, true, JSON.stringify(closing));
    w.reply("R1", "Booked it.");
    w.delivered("Booked it.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(notSent(w.told[0]!.text)[0].what, "update");
    assert.match(w.told[0]!.text, /still shows what it did before.*clawcards_update/);
    delete w.opts.failBalloon;
    assert.equal((await w.call("R2", "clawcards_update", { card: { ...plain, footer: "Agent · New" } })).queued, true);
    await w.call("R3", "clawcards_update", { id: "dinner-pick", void: true }, woken);
    w.reply("R2", "Here it is again.");
    w.delivered("Here it is again.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.told.length, 1);
  });

  test("an update that may have arrived is made again, not treated as a new card", async () => {
    const w = world();
    const { requesterSenderId: _, ...woken } = here;
    const plain = { ...exampleCard(), body: exampleCard().body.filter((n: { type: string }) => n.type !== "chips") };
    await w.call("R0", "clawcards_send", { card: plain }, woken);
    w.opts.failBalloon = "uncertain";
    await w.call("R1", "clawcards_update", { id: "dinner-pick", outcome: { label: "Booked" } });
    w.reply("R1", "Booked it.");
    w.delivered("Booked it.");
    await w.advance(AFTER_REPLY_MS);
    const { text } = w.told[0]!;
    assert.equal(notSent(text)[0].mayHaveArrived, true);
    assert.match(text, /An update that may have arrived, make once more now with clawcards_update/);
    assert.doesNotMatch(text, /don't send again|say what it asked/, "that's for a new card");
    // As it's told to, in the turn that starts: the same version, so it stays closed.
    delete w.opts.failBalloon;
    const versions = (await w.store.lookup("dinner-pick"))!.versions.length;
    assert.equal((await w.call("R2", "clawcards_update", { id: "dinner-pick", outcome: { label: "Booked" } }, woken)).ok, true);
    assert.equal((await w.store.lookup("dinner-pick"))!.versions.length, versions);
  });

  test("nothing is told when the card went, or when the reply never arrived", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Three places.");
    w.delivered("Three places.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.sent.length, 1);
    await w.call("R2", "clawcards_send", { card: { ...exampleCard(), id: "none" } });
    await w.advance(QUEUE_TTL_MS);
    await w.call("R3", "clawcards_send", { card: { ...exampleCard(), id: "failed" } });
    w.reply("R3", "Three more.");
    w.delivered("Three more.", false);
    await w.advance(QUEUE_TTL_MS);
    assert.deepEqual(w.told, []);
  });

  test("with no way to tell the agent, it's logged", async () => {
    const w = world({ failBalloon: "definite", tell: false });
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Three places.");
    w.delivered("Three places.");
    await w.advance(AFTER_REPLY_MS);
    assert.ok(w.logs.some((l) => /no way to tell the agent/.test(l)));
  });

  test("the sweep retires a card left queued by a restart, and a claimed item ends only one way", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    resetAfterReply(); // the gateway restarted: memory is gone, the row isn't
    await w.advance(QUEUE_TTL_MS + ARM_WINDOW_MS + AFTER_REPLY_MS + 1);
    await w.outbox.sweep();
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
    assert.ok(w.logs.some((l) => /left queued by a restart/.test(l)));
    // A flush that had claimed it first wins over the sweep.
    const v = world();
    await v.call("R9", "clawcards_send", { card: exampleCard() });
    const row = (await v.store.lookup("dinner-pick"))!;
    await v.claims.register(claimKey("dinner-pick", "R9", row.queue!.key), { outcome: "sent" });
    resetAfterReply();
    await v.advance(QUEUE_TTL_MS + ARM_WINDOW_MS + AFTER_REPLY_MS + 1);
    await v.outbox.sweep();
    assert.equal((await v.store.lookup("dinner-pick"))?.status, "queued", "the sweep leaves an item it can't claim");
    // …until long past any send: a flush that claimed it and stopped would leave it forever.
    await v.advance(2 * (QUEUE_TTL_MS + ARM_WINDOW_MS + AFTER_REPLY_MS));
    await v.outbox.sweep();
    assert.equal(await v.store.lookup("dinner-pick"), undefined);
  });
});

describe("the card after the reply: review cases", () => {
  test("a reply split into two messages still counts, if the code is in the second", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Long proposal, part one.");
    w.reply("R1", "Reply OK or tap Approve [K7QM]");
    w.delivered("Long proposal, part one.");
    await w.advance(800);
    w.delivered("Reply OK or tap Approve [K7QM]");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("a reply that doesn't name the code frees the id as soon as it's delivered", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Card's below.");
    w.delivered("Card's below.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
    assert.equal((await w.call("R2", "clawcards_send", { template: "approval", vars })).ok, true, "the id can be used again");
  });

  test("two cards called in parallel in one turn: only one is queued", async () => {
    const w = world();
    const [a, b] = await Promise.all([
      w.start("R1", "clawcards_send", { template: "approval", vars }),
      w.start("R1", "clawcards_send", { card: exampleCard() }),
    ]);
    assert.deepEqual([a.ok, b.ok].sort(), [false, true]);
    assert.match(String((a.ok ? b : a).error), /already queued a card/);
  });

  test("the wait restarts with each item queued: a long turn doesn't lose its card", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    await w.advance(QUEUE_TTL_MS - 1000);
    // Another item for the same run, later in the turn (an update to some other card).
    const { parseChatTarget } = await import("../src/targets.ts");
    assert.equal(w.outbox.queue("R1", SESSION, {
      kind: "update", cardId: "other", target: parseChatTarget("+15550000001")!, url: "u", summary: "s",
      version: { n: 0, print: "p", offers: [], inputs: [] }, closing: true, base: 1,
    }), true);
    await w.advance(2000);
    assert.equal((await w.store.lookup("dinner-pick"))?.status, "queued", "still waiting");
    w.reply("R1", "Here are the options.");
    w.delivered("Here are the options.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"], "the card went; the update to a card with no record didn't");
  });

  test("a call id another session used doesn't move this call to its run", async () => {
    const w = world();
    w.outbox.beforeToolCall({ toolName: "clawcards_send", runId: "OTHER", toolCallId: "call-1" }, { sessionKey: "agent:main:other" });
    const d = await w.call("R1", "clawcards_send", { card: exampleCard() });
    assert.equal(d.queued, true);
    w.reply("OTHER", "x");
    w.delivered("x", true, "agent:main:other");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent, [], "not sent after the other session's reply");
    w.reply("R1", "Here are the options.");
    w.delivered("Here are the options.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("another run's message in the session isn't this reply: it neither starts nor fills the burst", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Proposal [K7QM]: SY 101 moves to 10:15.");
    w.delivered("Done: the dinner booking is confirmed for Friday.");
    await w.advance(AFTER_REPLY_MS + 10);
    assert.equal((await w.store.lookup("approval-K7QM"))?.status, "queued", "still waiting for its own reply");
    w.delivered("Proposal [K7QM]: SY 101 moves to 10:15.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("a message rewritten on the way out (a placeholder swapped for a name) still counts as the reply", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Proposal [K7QM]: move phone_ab12 to the 10:15 flight and tell the airline.");
    w.delivered("Proposal [K7QM]: move Sam to the 10:15 flight and tell the airline.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("a failure after part of the reply arrived settles on what arrived; an unknown outcome is ignored", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Proposal [K7QM] in full.");
    w.reply("R1", "A footnote.");
    w.outbox.messageSent({ content: "Proposal [K7QM] in full.", sessionKey: SESSION }, {});
    await w.advance(AFTER_REPLY_MS + 10);
    assert.deepEqual(w.sent, [], "no success field: not counted");
    w.delivered("Proposal [K7QM] in full.");
    w.delivered("A footnote.", false);
    await w.advance(10);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("a later update to the same card in one turn replaces the earlier one", async () => {
    const w = world();
    await w.call("R0", "clawcards_send", { card: exampleCard() });
    w.reply("R0", "Options:");
    w.delivered("Options:");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    const open = exampleCard();
    await w.call("R1", "clawcards_update", { card: { ...open, summary: open.summary } });
    const closed = { ...open, actions: [], body: open.body.map(({ action: _, ...n }: Record<string, unknown>) => n) };
    assert.equal((await w.call("R1", "clawcards_update", { card: closed })).ok, true);
    w.reply("R1", "Closed it.");
    w.delivered("Closed it.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.sent.length, 1);
    assert.equal((await w.store.lookup("dinner-pick"))!.versions.at(-1)!.offers.length, 0, "it ends closed");
  });

  test("a run whose batch has ended can't queue again", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Options:");
    w.delivered("Options:");
    await w.advance(AFTER_REPLY_MS);
    const late = await w.call("R1", "clawcards_send", { template: "approval", vars });
    assert.equal(late.ok, false);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
  });

  test("one long payload split into chunks counts; block-streamed replies count", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    const long = "Proposal [K7QM]: " + Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ") + " Reply OK K7QM or tap Approve.";
    w.outbox.replyPayload({ kind: "block", payload: { text: long }, sessionKey: SESSION, runId: "R1" }, {});
    const parts = long.split(" ");
    w.delivered(parts.slice(0, 30).join(" "));
    w.delivered(parts.slice(30).join(" "));
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
  });

  test("a tap on a card that's only queued is ignored", async () => {
    const { judge } = await import("../src/answers.ts");
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    const row = (await w.store.lookup("dinner-pick"))!;
    const v = judge({ self: false, card: exampleCard(), empty: false, chatGuid: "iMessage;-;+15550000001", chatRowid: 1, answersGuid: "", fromMe: false, sender: "+15550000001", sentAt: 0 } as never, row, []);
    assert.equal(v.kind, "ignore");
  });

  test("claim keys stay short whatever the card id", () => {
    assert.ok(Buffer.byteLength(claimKey("x".repeat(500), "r".repeat(300), "send:1")) < 64);
  });
});

describe("the card after the reply: what was really delivered", () => {
  const propose = async (w: ReturnType<typeof world>) => assert.equal((await w.call("R1", "clawcards_send", { template: "approval", vars })).ok, true);
  const kinds = (w: ReturnType<typeof world>) => w.sent.map((x) => x.kind);

  test("a very long reply in two messages, the last a few words with the code", async () => {
    const w = world();
    await propose(w);
    const body = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
    w.reply("R1", `${body} Approve [K7QM]`);
    w.delivered(body);
    w.delivered("Approve [K7QM]");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(w), ["card"]);
  });

  test("a formatted proposal still counts once the channel has stripped its markdown", async () => {
    const w = world();
    await propose(w);
    w.reply("R1", "**[K7QM]** Proposal\n\n- **Color:** teal → *orange*\n- **Start:** `Jun 5` → `Jun 6`\n- **Zone:** `Pacific` → `Reykjavik`\n\n> Reply **OK K7QM**");
    w.delivered("[K7QM] Proposal\n\n• Color: teal → orange\n• Start: Jun 5 → Jun 6\n• Zone: Pacific → Reykjavik\n\nReply OK K7QM");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(w), ["card"]);
  });

  test("a message that isn't the reply is logged while a card waits, without its text", async () => {
    const w = world();
    await propose(w);
    w.reply("R1", "Proposal [K7QM] in full.");
    w.delivered("Something else entirely, for another reason.");
    const line = w.logs.find((l) => /isn't the reply/.test(l));
    assert.match(String(line), /approval-K7QM/);
    assert.doesNotMatch(String(line), /Something|entirely/);
  });

  test("a reply in 30 parts, the code only in the last", async () => {
    const w = world();
    await propose(w);
    for (let i = 0; i < 30; i++) {
      const part = i === 29 ? "So: approve [K7QM] or say no." : `Part ${i} of the plan, in some detail.`;
      w.outbox.replyPayload({ kind: "block", payload: { text: part }, sessionKey: SESSION, runId: "R1" }, {});
      w.delivered(part);
    }
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(w), ["card"]);
  });

  test("text streamed before another tool call isn't the reply yet", async () => {
    const w = world();
    await propose(w);
    w.outbox.replyPayload({ kind: "block", payload: { text: "Let me double-check the times first." }, sessionKey: SESSION, runId: "R1" }, {});
    w.delivered("Let me double-check the times first.");
    w.outbox.beforeToolCall({ toolName: "calendar_read", runId: "R1", toolCallId: "other" }, { sessionKey: SESSION });
    await w.advance(10 * AFTER_REPLY_MS);
    assert.equal((await w.store.lookup("approval-K7QM"))!.status, "queued");
    w.reply("R1", "Proposal [K7QM] in full.");
    w.delivered("Proposal [K7QM] in full.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(w), ["card"]);
  });

  test("a reply with a direction override doesn't bring an approval card, as a lead text wouldn't", async () => {
    const w = world();
    await propose(w);
    w.reply("R1", "Proposal [K7QM]: pay \u202E001$ to the airline.");
    w.delivered("Proposal [K7QM]: pay \u202E001$ to the airline.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(w), []);
    assert.equal(await w.store.lookup("approval-K7QM"), undefined);
  });

  test("a reply in Persian or Hebrew, or with England's flag, brings its approval card", async () => {
    const flag = `\u{1F3F4}${[..."gbeng"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("")}\u{E007F}`;
    for (const reply of ["می\u200Cخواهم بخرم [K7QM]", "לקנות C++\u200F? [K7QM]", `Tickets for ${flag} [K7QM]`]) {
      const w = world();
      await propose(w);
      w.reply("R1", reply);
      w.delivered(reply);
      await w.advance(AFTER_REPLY_MS);
      assert.deepEqual(kinds(w), ["card"], JSON.stringify(reply));
      resetAfterReply();
    }
  });

  test("a card that needed no code isn't marked as following a reply that named one", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { card: exampleCard() });
    w.reply("R1", "Card's below.");
    w.delivered("Card's below.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal((await w.store.lookup("dinner-pick"))!.versions.at(-1)!.led, undefined);
  });

  test("a queued update doesn't reopen a card closed while it waited; the new card goes below other updates", async () => {
    const w = world();
    await propose(w);
    w.reply("R1", "Proposal [K7QM].");
    w.delivered("Proposal [K7QM].");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    await w.call("R2", "clawcards_update", { template: "approval", vars });
    w.reply("R2", "Still open: [K7QM].");
    w.delivered("Still open: [K7QM].");
    const { requesterSenderId: _, ...woken } = here;
    assert.equal((await w.call("WAKE", "clawcards_update", { card: fillClosed(vars) }, woken)).ok, true);
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.sent.length, 1, "only the close");
    assert.equal((await w.store.lookup("approval-K7QM"))!.versions.at(-1)!.offers.length, 0);

    const v = world();
    await v.call("A1", "clawcards_send", { card: exampleCard() });
    v.reply("A1", "Options:");
    v.delivered("Options:");
    await v.advance(AFTER_REPLY_MS);
    v.sent.length = 0;
    await v.call("A2", "clawcards_send", { template: "approval", vars });
    await v.call("A2", "clawcards_update", { card: exampleCard() });
    v.reply("A2", "Proposal [K7QM].");
    v.delivered("Proposal [K7QM].");
    await v.advance(AFTER_REPLY_MS);
    assert.deepEqual(kinds(v), ["update", "card"]);
  });

  test("live status, a card with no buttons, still updates at once while the agent works", async () => {
    const w = world();
    const { actions: _a, ...rest } = exampleCard();
    const status = (n: string) => ({ ...rest, actions: [], body: [{ type: "header", title: `Print: ${n}` }] });
    await w.call("R1", "clawcards_send", { card: status("queued") });
    w.reply("R1", "Printing.");
    w.delivered("Printing.");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    for (const n of ["60%", "done"]) assert.equal((await w.call("R2", "clawcards_update", { card: status(n) })).queued, undefined);
    assert.deepEqual(kinds(w), ["update", "update"]);
  });
});

// A tap (or a heartbeat) wakes the agent with no message behind the turn.
// OpenClaw delivers that turn's reply without the reply hooks
// (heartbeat-runner: suppressOutboundHooks), so nothing would ever send what
// waited for it; and a reply there is optional, so nothing goes twice.
describe("a turn no message started", () => {
  const { requesterSenderId: _, ...woken } = here;

  test("closing a card after a tap goes at once, instead of waiting for hooks that never fire", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Proposal [K7QM] in full.");
    w.delivered("Proposal [K7QM] in full.");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    const d = await w.call("WAKE", "clawcards_update", { card: fillClosed(vars) }, woken);
    assert.equal(d.ok, true, String(d.error));
    assert.equal(d.queued, undefined);
    assert.deepEqual(w.sent.map((x) => x.kind), ["update"]);
    assert.equal((await w.store.lookup("approval-K7QM"))!.versions.at(-1)!.offers.length, 0);
  });

  test("a proposal made there needs its text, goes at once, and its taps count as led", async () => {
    const w = world();
    const bare = await w.call("WAKE", "clawcards_send", { template: "approval", vars }, woken);
    assert.match(String(bare.error), /On this turn the card can't wait for your reply, so pass what it asks as `text`, including "\[K7QM\]"/);
    const d = await w.call("WAKE", "clawcards_send", { template: "approval", vars, text: "Proposal [K7QM] in full." }, woken);
    assert.equal(d.ok, true, String(d.error));
    assert.deepEqual(w.sent.map((x) => x.kind), ["card"]);
    assert.equal((await w.store.lookup("approval-K7QM"))!.versions.at(-1)!.led, true);
  });

  test("a card with no code rule isn't marked, text or not", async () => {
    const w = world();
    await w.call("WAKE", "clawcards_send", { card: exampleCard(), text: "Pick one." }, woken);
    assert.equal((await w.store.lookup("dinner-pick"))!.versions.at(-1)!.led, undefined);
  });
});

describe("updates after the reply (D3e, D3f)", () => {
  /** A proposal card that went out the new way, then a new turn. */
  async function sentProposal() {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "[K7QM]");
    w.delivered("[K7QM]");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    return w;
  }

  test("closing the old card and sending a new one: text, the closed card, then the new card last", async () => {
    const w = await sentProposal();
    const closed = await w.call("R2", "clawcards_update", { card: fillClosed(vars) });
    assert.equal(closed.ok, true, String(closed.error));
    assert.equal(closed.queued, true);
    const next = { ...vars, code: "Q7DN", summary: "Synthetic Air: green" };
    assert.equal((await w.call("R2", "clawcards_send", { template: "approval", vars: next })).ok, true);
    assert.deepEqual(w.sent, [], "nothing goes before the reply");
    w.reply("R2", "Proposal [Q7DN] replaces [K7QM].");
    w.delivered("Proposal [Q7DN] replaces [K7QM].");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((s) => `${s.kind}:${s.summary.slice(0, 6)}`), ["update:[K7QM]", "card:[Q7DN]"]);
  });

  test("an unchanged update brings an open card back after the reply restating it, and its version stays led", async () => {
    const w = await sentProposal();
    const before = (await w.store.lookup("approval-K7QM"))!;
    const d = await w.call("R2", "clawcards_update", { template: "approval", vars });
    assert.equal(d.ok, true, String(d.error));
    assert.match(String((d as { queued?: boolean }).queued), /true/);
    w.reply("R2", "Still open: [K7QM] SY 101 to 10:15.");
    w.delivered("Still open: [K7QM] SY 101 to 10:15.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((s) => s.kind), ["update"]);
    const after = (await w.store.lookup("approval-K7QM"))!;
    assert.equal(after.versions.length, before.versions.length, "the same version, not a new one");
    assert.equal(after.versions.at(-1)!.led, true);
    assert.equal(after.updates, before.updates + 1);
  });

  test("a card they answered isn't brought back: its buttons would do nothing", async () => {
    const { requesterSenderId: _, ...woken } = here;
    for (const ctx of [here, woken]) {
      resetAfterReply();
      const w = await sentProposal();
      const row = { ...(await w.store.lookup("approval-K7QM"))!, answered: { n: 0, actionId: "approve-K7QM" } };
      await w.store.register("approval-K7QM", row);
      const d = await w.call("R2", "clawcards_update", { template: "approval", vars }, ctx);
      assert.equal(d.ok, false);
      assert.match(String(d.error), /Nothing was sent: they already answered .*they tapped "Approve".*tell them their tap arrived.*new card/);
      w.reply("R2", "Still open: [K7QM].");
      w.delivered("Still open: [K7QM].");
      await w.advance(AFTER_REPLY_MS);
      assert.deepEqual(w.sent, []);
      assert.deepEqual(await w.store.lookup("approval-K7QM"), row, "nothing recorded either");
      const closed = await w.call("R3", "clawcards_update", { id: "approval-K7QM", outcome: { label: "Approved" } }, ctx);
      assert.equal(closed.ok, true, String(closed.error));
    }
  });

  test("nor is one they answer while it waits for the reply", async () => {
    const w = await sentProposal();
    assert.equal((await w.call("R2", "clawcards_update", { template: "approval", vars })).queued, true);
    const row = { ...(await w.store.lookup("approval-K7QM"))!, answered: { n: 0, actionId: "approve-K7QM" } };
    await w.store.register("approval-K7QM", row);
    w.reply("R2", "Still open: [K7QM].");
    w.delivered("Still open: [K7QM].");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent, []);
    assert.deepEqual(await w.store.lookup("approval-K7QM"), row);
    assert.deepEqual(w.told, [], "their tap has its own turn");
    assert.ok(w.logs.some((l) => /answered while it waited/.test(l)));
  });

  test("an answer to an earlier version doesn't stop one that asks something new", async () => {
    const w = world();
    const card = exampleCard();
    await w.call("R1", "clawcards_send", { card });
    w.reply("R1", "Dinner?");
    w.delivered("Dinner?");
    await w.advance(AFTER_REPLY_MS);
    await w.store.register(card.id, { ...(await w.store.lookup(card.id))!, answered: { n: 0, actionId: card.actions[0].id } });
    card.body[0].subtitle = "They're full: pick again";
    const d = await w.call("R2", "clawcards_update", { card });
    assert.equal(d.ok, true, String(d.error));
  });

  test("on a Mac, the line under the summary follows the card: asked, then settled", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "[K7QM] in full");
    w.delivered("[K7QM] in full");
    await w.advance(AFTER_REPLY_MS);
    const { requesterSenderId: _, ...woken } = here;
    await w.call("WAKE", "clawcards_update", { id: "approval-K7QM", outcome: { label: "Time moved" } }, woken);
    await w.call("R2", "clawcards_update", { id: "approval-K7QM", outcome: { label: "Undone", tone: "bad" } });
    w.reply("R2", "Undone.");
    w.delivered("Undone.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.details, [
      "SY 101: 9:40 → 10:15 · Approve or Decline on iPhone, or reply here",
      "✓ Time moved · SY 101: 9:40 → 10:15",
      "Undone · SY 101: 9:40 → 10:15",
    ]);
  });

  test("an update with buttons needs the reply to name the code; one that never goes leaves the card as they saw it", async () => {
    const w = await sentProposal();
    const before = (await w.store.lookup("approval-K7QM"))!;
    await w.call("R2", "clawcards_update", { template: "approval", vars });
    w.reply("R2", "Tap the card above.");
    w.delivered("Tap the card above.");
    await w.advance(QUEUE_TTL_MS + 1);
    assert.deepEqual(w.sent, []);
    assert.deepEqual(await w.store.lookup("approval-K7QM"), before, "no version or count recorded for an update that never went");
  });

  test("a closing update goes even when the reply doesn't name the new card's code; that card doesn't", async () => {
    const w = await sentProposal();
    await w.call("R2", "clawcards_update", { card: fillClosed(vars) });
    await w.call("R2", "clawcards_send", { template: "approval", vars: { ...vars, code: "Q7DN", summary: "Synthetic Air: green" } });
    w.reply("R2", "Here's the new plan.");
    w.delivered("Here's the new plan.");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent.map((x) => `${x.kind}:${x.summary.slice(0, 6)}`), ["update:[K7QM]"]);
    assert.equal(await w.store.lookup("approval-Q7DN"), undefined);
  });

  test("an update to a card still queued in the same turn is refused", async () => {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    const d = await w.call("R1", "clawcards_update", { template: "approval", vars });
    assert.match(String(d.error), /hasn't gone yet/);
  });
});

describe("closing a card with its outcome", () => {
  const { requesterSenderId: _, ...woken } = here;
  async function open() {
    const w = world();
    await w.call("R1", "clawcards_send", { template: "approval", vars });
    w.reply("R1", "Proposal [K7QM].");
    w.delivered("Proposal [K7QM].");
    await w.advance(AFTER_REPLY_MS);
    w.sent.length = 0;
    return w;
  }
  const id = "approval-K7QM";

  test("keeps the card as it was, with the outcome where the buttons were", async () => {
    const w = await open();
    const before = w.cards[0]!;
    const d = await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Approved" } }, woken);
    assert.equal(d.ok, true, String(d.error));
    const after = w.cards.at(-1)!;
    assert.deepEqual(after.body, before.body);
    assert.equal(after.summary, before.summary);
    assert.deepEqual(after.actions.slice(0, -1), before.actions);
    const shown = after.actions.at(-1);
    assert.equal(shown.label, "Approved");
    assert.equal(after.result.actionId, shown.id, "the app draws an answered card's action in place of its buttons");
    assert.equal(after.exp, undefined);
    assert.deepEqual((await w.store.lookup(id))!.versions.at(-1)!.offers, [], "nothing left to tap");
  });

  test("closing, voiding, or failing to close a tapped card all show it was handled", async () => {
    const now = async (w: Awaited<ReturnType<typeof open>>) => (await w.store.lookup(id))!;
    const watch = async (w: Awaited<ReturnType<typeof open>>) => ({ cardId: id, updates: (await now(w)).updates, nextVersion: (await now(w)).nextVersion });
    for (const how of ["close", "void", "fail"] as const) {
      resetAfterReply();
      const w = await open();
      const at = await watch(w);
      await w.store.register(id, { ...(await now(w)), answered: { n: 0, actionId: "approve-K7QM" } });
      assert.equal(untouched(await now(w), at), true, "the tap itself changes nothing");
      if (how === "fail") w.opts.failBalloon = "definite";
      const d = await w.call("WAKE", "clawcards_update", how === "void" ? { id, void: true } : { id, outcome: { label: "Approved" } }, woken);
      assert.equal(d.ok, how !== "fail", String(d.error));
      assert.equal(untouched(await now(w), at), false, how);
    }
  });

  test("a bad outcome is drawn as one, and a later outcome starts from the card as sent", async () => {
    const w = await open();
    await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Approved" } }, woken);
    const d = await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Failed", tone: "bad" } }, woken);
    assert.equal(d.ok, true, String(d.error));
    const shown = w.cards.at(-1)!.actions;
    assert.deepEqual(shown.map((a: { label: string }) => a.label), ["Approve", "Decline", "Failed"]);
    assert.equal(shown.at(-1).destructive, true);
  });

  test("answering a message, it waits for the reply like any closing update", async () => {
    const w = await open();
    assert.equal((await w.call("R2", "clawcards_update", { id, outcome: { label: "Declined", tone: "bad" } })).queued, true);
    assert.deepEqual(w.sent, []);
    w.reply("R2", "OK, nothing changed.");
    w.delivered("OK, nothing changed.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.cards.at(-1)!.actions.at(-1).label, "Declined");
  });

  test("our own closed card, read back from a chat with oneself, is never an answer", async () => {
    const w = await open();
    await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Approved" } }, woken);
    const row = (await w.store.lookup(id))!;
    const card = w.cards.at(-1)!;
    assert.equal(row.versions.at(-1)!.print, fingerprint(card));
    const v = judge({ card, empty: false, self: false, chatGuid: "iMessage;-;+15550000001", chatRowid: 1, answersGuid: row.guid, fromMe: true, ownHandle: "+15550000001", sender: "", sentAt: 0 } as never, row, []);
    assert.equal(v.kind, "ignore");
  });

  const rows = () => ({
    v: 2, minRenderer: 2, id: "slot", summary: "Plumber: two times",
    body: [{ type: "header", title: "Plumber" }, { type: "row", title: "Thu 9–11", action: "thu" }, { type: "row", title: "Fri 1–3", action: "fri" }],
    actions: [{ id: "thu", label: "Thursday", kind: "choice" }, { id: "fri", label: "Friday", kind: "choice" }],
  });
  const sendRows = async (w: ReturnType<typeof world>) => {
    await w.call("WAKE", "clawcards_send", { card: rows() }, woken);
    w.sent.length = 0;
  };

  test("the row they tapped stays the one the app ticks", async () => {
    const w = world();
    await sendRows(w);
    const row = (await w.store.lookup("slot"))!;
    await w.store.register("slot", { ...row, answered: { n: 0, actionId: "fri" } });
    await w.call("WAKE", "clawcards_update", { id: "slot", outcome: { label: "Fri 1–3 booked" } }, woken);
    const c = w.cards.at(-1)!;
    assert.equal(c.result.actionId, "fri");
    assert.deepEqual(c.actions.map((a: { label: string }) => a.label), ["Thursday", "Fri 1–3 booked"]);
    assert.deepEqual((await w.store.lookup("slot"))!.versions.at(-1)!.offers, []);
  });

  test("a card they filled in is closed with a whole card, so their picks still show", async () => {
    const w = world();
    await w.call("WAKE", "clawcards_send", { card: exampleCard() }, woken);
    const d = await w.call("WAKE", "clawcards_update", { id: "dinner-pick", outcome: { label: "Booked" } }, woken);
    assert.match(String(d.error), /filled in.*whole `card`/);
  });

  test("refuses once the card shows something else, rather than bring back old content", async () => {
    const w = await open();
    await w.call("WAKE", "clawcards_update", { card: fillClosed(vars) }, woken);
    const d = await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Done" } }, woken);
    assert.match(String(d.error), /shows something else now.*whole `card`/);
    assert.equal(w.sent.length, 1);
  });

  test("closing after an update queued in the same turn keeps that update's content", async () => {
    const w = world();
    await sendRows(w);
    const later = rows();
    later.body[2]!.title = "Fri 2–4";
    assert.equal((await w.call("R2", "clawcards_update", { card: later })).queued, true);
    assert.equal((await w.call("R2", "clawcards_update", { id: "slot", outcome: { label: "Booked" } })).queued, true);
    w.reply("R2", "Moved and booked.");
    w.delivered("Moved and booked.");
    await w.advance(AFTER_REPLY_MS);
    assert.equal(w.sent.length, 1);
    assert.equal(w.cards.at(-1)!.body[2].title, "Fri 2–4");
    assert.equal(w.cards.at(-1)!.actions.at(-1).label, "Booked");
    // A later outcome starts from what the chat shows, not from the first card.
    assert.equal((await w.call("WAKE", "clawcards_update", { id: "slot", outcome: { label: "Failed", tone: "bad" } }, woken)).ok, true);
    assert.equal(w.cards.at(-1)!.body[2].title, "Fri 2–4");
    assert.equal(w.cards.at(-1)!.actions.at(-1).label, "Failed");
  });

  test("inputs added by an update queued in the same turn count too", async () => {
    const w = world();
    await sendRows(w);
    const form = { ...rows(), body: [...rows().body, { type: "chips", name: "time", options: ["9", "10"] }] };
    assert.equal((await w.call("R2", "clawcards_update", { card: form })).queued, true);
    assert.match(String((await w.call("R2", "clawcards_update", { id: "slot", outcome: { label: "Booked" } })).error), /filled in/);
  });

  test("voiding a replaced card sends nothing, and its taps lose what an approval needs", async () => {
    const w = await open();
    const d = await w.call("R2", "clawcards_update", { id, void: true });
    assert.equal(d.ok, true, String(d.error));
    assert.equal(d.queued, undefined, "recorded at once, whatever happens to the reply");
    assert.deepEqual(w.sent, []);
    const row = (await w.store.lookup(id))!;
    assert.equal(row.voided, true);
    const tap = { ...w.cards[0]!, result: { actionId: "approve-K7QM", renderer: 2, at: 1 } };
    const at = { card: tap, empty: false, self: false, chatGuid: "iMessage;-;+15550000001", chatRowid: 1, answersGuid: row.guid, fromMe: false, sender: "+15550000001", sentAt: 0 };
    const v = judge(at as never, row, []);
    assert.equal(v.kind, "accept");
    if (v.kind !== "accept") return;
    assert.ok(!("pinned" in v.answer) && !("followedReply" in v.answer), JSON.stringify(v.answer));
    const said = answerText(row, v.answer, 0);
    assert.match(said, /replaced or withdrawn before they tapped, so it approves nothing/);
    assert.doesNotMatch(said, /"pinned"|"followedReply"/);
    // It can still be closed, but not asked again.
    assert.match(String((await w.call("WAKE", "clawcards_update", { template: "approval", vars }, woken)).error), /void/);
    assert.equal((await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Replaced", tone: "bad" } }, woken)).ok, true);
    assert.equal(w.cards.at(-1)!.actions.at(-1).label, "Replaced");
  });

  test("an update that would bring a card back is dropped if the card is voided while it waits", async () => {
    const w = await open();
    await w.call("R2", "clawcards_update", { template: "approval", vars });
    await w.call("R2", "clawcards_update", { id, void: true });
    w.reply("R2", "Still open: [K7QM].");
    w.delivered("Still open: [K7QM].");
    await w.advance(AFTER_REPLY_MS);
    assert.deepEqual(w.sent, []);
  });

  test("only the agent that sent a card can void it", async () => {
    const w = await open();
    const d = await w.call("X", "clawcards_update", { id, void: true }, { ...woken, agentId: "other" });
    assert.match(String(d.error), /can be changed from here/);
    assert.equal((await w.store.lookup(id))!.voided, undefined);
  });

  test("sending a pinned card names the others still open here, so a replaced one gets voided", async () => {
    const w = await open();
    const next = (code: string) => ({ template: "approval", vars: { ...vars, code } });
    const text = async (run: string, code: string) => {
      const callId = `t-${run}`;
      w.outbox.beforeToolCall({ toolName: "clawcards_send", runId: run, toolCallId: callId }, { sessionKey: SESSION });
      return (await w.tools().clawcards_send!.execute(callId, next(code))).content[0]!.text;
    };
    assert.match(await text("R2", "Q7DN"), /Still open here: approval-K7QM\. If this replaces it, void it/);
    await w.call("WAKE", "clawcards_update", { id, void: true }, woken);
    assert.doesNotMatch(await text("R3", "R4XH"), /Still open/, "not voided ones, nor ones not sent yet");
    resetAfterReply();
    const v = await open();
    const row = (await v.store.lookup(id))!;
    await v.store.register(id, { ...row, answered: { n: 0, actionId: "approve-K7QM" } });
    await v.store.register("approval-OLD1", { ...row, cardId: "approval-OLD1", versions: [{ ...row.versions[0]!, exp: 1 }] });
    v.outbox.beforeToolCall({ toolName: "clawcards_send", runId: "R9", toolCallId: "z" }, { sessionKey: SESSION });
    assert.doesNotMatch((await v.tools().clawcards_send!.execute("z", next("Q7DN"))).content[0]!.text, /Still open/, "nor answered or expired ones");
  });

  test("a pinned card whose send didn't confirm counts as open: it may be on their phone", async () => {
    const w = await open();
    const row = (await w.store.lookup(id))!;
    for (const status of ["unknown", "sending"] as const) {
      resetAfterReply();
      // "sending" for longer than a send can take: the gateway stopped in the middle.
      await w.store.register(id, { ...row, status, guid: "", session: "", sentAt: 0 });
      w.outbox.beforeToolCall({ toolName: "clawcards_send", runId: `U-${status}`, toolCallId: status }, { sessionKey: SESSION });
      const code = status === "unknown" ? "Q7DN" : "R4XH";
      const sent = await w.tools().clawcards_send!.execute(status, { template: "approval", vars: { ...vars, code } });
      assert.match(sent.content[0]!.text, /Still open here: approval-K7QM\. If this replaces it, void it/, status);
    }
    assert.equal((await w.call("WAKE", "clawcards_update", { id, void: true }, woken)).voided, true);
  });

  test("an answer naming our own outcome is never counted, even if the content differs", async () => {
    const w = await open();
    const row = (await w.store.lookup(id))!;
    const odd = { ...w.cards[0]!, footer: "changed", result: { actionId: "clawcards-outcome", renderer: 2, at: 1 } };
    const v = judge({ card: odd, empty: false, self: false, chatGuid: "iMessage;-;+15550000001", chatRowid: 1, answersGuid: row.guid, fromMe: true, ownHandle: "+15550000001", sender: "", sentAt: 0 } as never, row, []);
    assert.equal(v.kind, "ignore");
    // Closed with the tapped action's own id, and read back altered: still not an answer.
    await w.call("WAKE", "clawcards_update", { id, outcome: { label: "Approved" } }, woken);
    const closed = (await w.store.lookup(id))!;
    const echo = { ...w.cards.at(-1)!, footer: "changed", result: { actionId: "approve-K7QM", renderer: 2, at: 1 } };
    assert.equal(judge({ card: echo, empty: false, self: false, chatGuid: "iMessage;-;+15550000001", chatRowid: 1, answersGuid: closed.guid, fromMe: true, ownHandle: "+15550000001", sender: "", sentAt: 0 } as never, closed, []).kind, "ignore");
  });

  test("says what's wrong with a bad request, and changes nothing", async () => {
    const w = await open();
    const bad = async (p: unknown) => String((await w.call("WAKE", "clawcards_update", p, woken)).error);
    assert.match(await bad({ id }), /`outcome`/);
    assert.match(await bad({ outcome: { label: "Approved" } }), /`id`/);
    assert.match(await bad({ id, outcome: { label: "x".repeat(25) } }), /label.*24/);
    assert.match(await bad({ id, outcome: { label: "Ok", tone: "purple" } }), /tone/);
    assert.match(await bad({ id, outcome: { label: "Ok" }, card: exampleCard() }), /either/i);
    assert.match(await bad({ id: "nope", outcome: { label: "Ok" } }), /No card with id "nope" can be changed from here/);
    const row = (await w.store.lookup(id))!;
    const { card: _c, ...old } = row as SentCard & { card?: unknown };
    await w.store.register(id, old as SentCard);
    assert.match(await bad({ id, outcome: { label: "Ok" } }), /sent before.*`card`/);
    assert.deepEqual(w.sent, []);
  });
});

/** The approval card as filled, with its buttons removed: a closing update. */
function fillClosed(v: typeof vars) {
  return {
    v: 2, minRenderer: 2, id: `approval-${v.code}`, summary: `[${v.code}] ${v.summary}`,
    body: [{ type: "header", title: `[${v.code}] ${v.summary}` }, { type: "text", text: "Replaced by a newer proposal." }],
    actions: [],
  };
}

describe("one chat, named by handle on a forward and by row id when they type", () => {
  const typed: ToolContext = { ...here, deliveryContext: { channel: "imessage", to: "chat_id:7" } };
  const { requesterSenderId: _, ...woken } = here;
  const same = { chatGuid: async (rowid: number) => (rowid === 7 ? "any;-;+15550000001" : null) };
  const text = "Proposal [K7QM]: SY 101 moves to 10:15.";

  test("closing a card waits for the reply, whichever name it was sent under", async () => {
    for (const [sentIn, closedIn] of [[woken, typed], [{ ...woken, deliveryContext: typed.deliveryContext }, here]] as const) {
      resetAfterReply();
      const w = world(same);
      assert.equal((await w.call("R0", "clawcards_send", { template: "approval", vars, text }, sentIn)).ok, true);
      const d = await w.call("R1", "clawcards_update", { id: "approval-K7QM", outcome: { label: "Approved" } }, closedIn);
      assert.equal(d.queued, true, JSON.stringify(d));
      assert.equal(w.sent.length, 1, "nothing goes with the tool call");
      w.reply("R1", "[K7QM] is on the trip.");
      w.delivered("[K7QM] is on the trip.");
      await w.advance(AFTER_REPLY_MS);
      assert.deepEqual(w.sent.map((s) => s.kind), ["card", "update"]);
    }
  });

  test("a card sent to this chat by its other name waits too", async () => {
    const w = world(same);
    const d = await w.call("R1", "clawcards_send", { template: "approval", vars, chat: "+15550000001" }, typed);
    assert.equal(d.queued, true, JSON.stringify(d));
  });

  test("an open card is named to a newer one sent under the other name", async () => {
    const w = world(same);
    await w.call("R0", "clawcards_send", { template: "approval", vars, text }, woken);
    w.outbox.beforeToolCall({ toolName: "clawcards_send", runId: "R1", toolCallId: "n" }, { sessionKey: SESSION });
    const r = await w.tools(typed).clawcards_send!.execute("n", { template: "approval", vars: { ...vars, code: "Q7DN" } });
    assert.match(r.content[0]!.text, /Still open here: approval-K7QM\./);
  });

  test("another chat's row id is still another chat", async () => {
    const w = world({ chatGuid: async () => "any;-;+15550000002" });
    const d = await w.call("R1", "clawcards_send", { template: "approval", vars, chat: "+15550000001" }, typed);
    assert.equal(d.ok, false);
    assert.match(String(d.error), /is neither/);
  });
});

test("a card waits a moment after its own text, so Messages can't date it first", async () => {
  const w = world();
  const { requesterSenderId: _, ...woken } = here;
  await w.call("R0", "clawcards_send", { template: "approval", vars, text: "Proposal [K7QM]: SY 101 moves to 10:15." }, woken);
  assert.deepEqual(w.slept, [TEXT_GAP_MS]);
  await w.call("R1", "clawcards_send", { card: exampleCard() }, woken);
  assert.deepEqual(w.slept, [TEXT_GAP_MS], "a card with no text goes at once");
});
