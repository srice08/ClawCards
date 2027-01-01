// Who may change a card that was sent. One agent can talk to several people, on
// a gateway that keeps their direct messages in one session, so neither the
// agent nor the session says who is asking.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { chatGuidFor } from "../src/chatdb.ts";
import { parseConfig, type Config } from "../src/config.ts";
import type { AgentTool, DeliveryContext, ToolContext } from "../src/host.ts";
import { memoryStore, type SentCard } from "../src/store.ts";
import { createToolFactory } from "../src/tools.ts";
import type { InFlight } from "../src/watcher.ts";
import { approval } from "./template-fixture.ts";

const ID = "dinner-pick";
const ANN = "+15550000001";
const BOB = "+15550000002";
/** Nothing to tap, so it can go from anywhere, and no inputs, so an outcome can close it. */
const card = (id = ID) => ({
  v: 2, minRenderer: 2, id, summary: "Dinner Friday for 4",
  body: [{ type: "header", icon: "fork.knife", title: "Dinner Friday for 4" }, { type: "row", title: "Lark", trailing: "6:45" }], actions: [],
});
const changed = { ...card(), footer: "Changed" };

// The gateway's default: every direct message to an agent is in one session.
const SHARED = "agent:main:main";
const dm = (to: string, over: Partial<ToolContext> = {}): ToolContext =>
  ({ agentId: "main", sessionKey: SHARED, requesterSenderId: to, deliveryContext: { channel: "imessage", to, accountId: "default" }, ...over });
/** A turn no one's message started, such as a heartbeat: it replies where someone last wrote. */
const woken = (to: string) => dm(to, { requesterSenderId: undefined });

function world(over: { recipients?: string[]; chatGuid?: (rowid: number) => Promise<string | null> } = {}) {
  const store = memoryStore<SentCard>();
  const inFlight: InFlight = new Map();
  const sent: { chat: string; replace: boolean }[] = [];
  const logs: string[] = [];
  const log = (m: string) => void logs.push(m);
  const configFor = (recipients: string[]) => (parseConfig({ teamId: "ABCDE12345", recipients }) as { ok: true; config: Config }).config;
  let config = configFor(over.recipients ?? []);
  const imsg = {
    async sendText() { return { guid: "T" }; },
    async sendBalloon(r: { target: { raw: string }; replaceGuid?: string }) {
      sent.push({ chat: r.target.raw, replace: !!r.replaceGuid });
      return { guid: `G${sent.length}`, session: "S" };
    },
  };
  const tool = (ctx: ToolContext, name: string) =>
    (createToolFactory({
      sleep: async () => {},
      config, configProblems: [], store: () => store, templates: () => memoryStore(), pinned: () => new Map([["approval", approval()]]),
      reserved: () => new Set(["approval"]), imsg: () => imsg as never, chatGuid: over.chatGuid ?? (async () => null),
      logger: { info: log, warn: log, error: log }, answers: () => true, inFlight,
    })(ctx) as AgentTool[]).find((t) => t.name === name)!;
  const run = async (ctx: ToolContext, name: string, params: unknown) => {
    const r = await tool(ctx, name).execute("c", params);
    return { ...(r.details as { ok: boolean; error?: string; voided?: boolean }), said: r.content[0]!.text };
  };
  const send = async (ctx: ToolContext, params: object = {}) => {
    const r = await run(ctx, "clawcards_send", { card: card(), ...params });
    assert.equal(r.ok, true, r.error);
  };
  const update = (ctx: ToolContext, params: object) => run(ctx, "clawcards_update", params);
  /** Every way to change a card, each refused with nothing sent or recorded. */
  const refuses = async (ctx: ToolContext, why = "") => {
    const row = structuredClone(await store.lookup(ID));
    const before = sent.length;
    const unknown = await update(ctx, { id: "nothing-here", void: true });
    for (const [way, params] of Object.entries(WAYS)) {
      const r = await update(ctx, params);
      assert.equal(r.ok, false, `${way} ${why}`);
      assert.equal(r.error, unknown.error!.replace("nothing-here", ID), `${way} ${why}: the same answer as for a card that was never sent`);
    }
    assert.equal(sent.length, before, `nothing sent ${why}`);
    assert.deepEqual(await store.lookup(ID), row, `nothing recorded ${why}`);
  };
  /** Every way to change a card, each done. */
  const allows = async (ctx: ToolContext, why = "") => {
    const row = structuredClone((await store.lookup(ID))!);
    for (const [way, params] of Object.entries(WAYS)) {
      const r = await update(ctx, params);
      assert.equal(r.ok, true, `${way} ${why}: ${r.error}`);
      await store.register(ID, structuredClone(row));
    }
  };
  /** Someone in a chat answered a card, and until this is called a turn in the card's session is told of it. */
  const answer = (cardId: string, chat: string, sessionKey: string, deliveryContext?: DeliveryContext, over: object = {}) => {
    const claim = `claim-${cardId}`;
    inFlight.set(claim, { done: Promise.resolve(), delivery: { tapGuid: "T", answered: { cardId, chatKey: `dm:${chat}` }, status: "accepted", attempts: 0, turns: 1, text: "", agentId: "main", sessionKey, deliveryContext, ...over } });
    return () => void inFlight.delete(claim);
  };
  return { store, sent, logs, run, send, update, refuses, allows, answer, setRecipients: (r: string[]) => void (config = configFor(r)) };
}

const WAYS = {
  "a new version": { card: changed },
  "an outcome": { id: ID, outcome: { label: "Approved" } },
  "a void": { id: ID, void: true },
};

describe("who may change a card", () => {
  test("not someone in another chat of the same agent and session", async () => {
    const w = world();
    await w.send(dm(ANN));
    await w.refuses(dm(BOB));
    await w.refuses(woken(BOB), "in a turn no message started");
    await w.refuses(dm("chat_guid:iMessage;+;chat123"), "from a group");
    await w.refuses(dm("123", { deliveryContext: { channel: "telegram", to: "123" } }), "from another channel");
    await w.allows(dm(ANN));
    await w.allows(woken(ANN), "in a turn no message started");
    await w.allows(dm("iMessage;-;+1 (555) 000-0001"), "by another name for the chat");
  });

  test("not from another chat because it's in the plugin's recipients", async () => {
    const w = world({ recipients: [ANN, BOB] });
    await w.send(dm(ANN));
    await w.refuses(dm(BOB));
  });

  test("not another agent, nor a run that names none, even in the card's chat", async () => {
    const w = world();
    await w.send(dm(ANN));
    await w.refuses(dm(ANN, { agentId: "family" }));
    await w.refuses(dm(ANN, { agentId: undefined }));
  });

  test("a refusal is logged by the card's id alone, and an unknown id isn't", async () => {
    const w = world();
    await w.send(dm(ANN));
    w.logs.length = 0;
    await w.update(dm(BOB), { id: "nothing-here", void: true });
    assert.deepEqual(w.logs, []);
    await w.update(dm(BOB), { id: ID, void: true });
    assert.equal(w.logs.length, 1);
    assert.match(w.logs[0]!, /refused a change to card dinner-pick/);
    assert.doesNotMatch(w.logs[0]!, /555/);
  });

  test("the conversation that sent a card to another chat, and that chat, but no third one", async () => {
    const telegram = (to: string, accountId?: string) => dm(to, { deliveryContext: { channel: "telegram", to, accountId } });
    for (const [from, others] of [
      [dm(ANN), [dm("+15550000003")]],
      [telegram("42"), [telegram("43"), telegram("42", "second"), dm("42", { deliveryContext: { channel: "signal", to: "42" } })]],
    ] as const) {
      const w = world({ recipients: [BOB] });
      await w.send(from, { chat: BOB });
      await w.allows(from, "where it was sent from");
      await w.allows(dm(BOB), "where it is");
      for (const other of others) await w.refuses(other, JSON.stringify(other.deliveryContext));
      assert.deepEqual([...new Set(w.sent.map((s) => s.chat))], [BOB], "a change goes to the card's chat only");
    }
  });

  test("a card sent to another chat records where its answers' turn replies: the conversation that sent it", async () => {
    const w = world({ recipients: [BOB] });
    await w.send(dm(ANN), { chat: BOB });
    assert.deepEqual((await w.store.lookup(ID))!.deliveryContext, { channel: "imessage", to: ANN, accountId: "default" });
  });

  test("once its chat isn't a recipient, a card can only be voided from elsewhere", async () => {
    const w = world({ recipients: [BOB] });
    await w.send(dm(ANN), { chat: BOB });
    w.setRecipients([]);
    const before = w.sent.length;
    for (const params of [WAYS["a new version"], WAYS["an outcome"]]) {
      assert.match((await w.update(dm(ANN), params)).error!, /isn't one of the plugin's recipients any more\. You can still void it/);
    }
    assert.equal(w.sent.length, before);
    await w.allows(dm(BOB), "in its own chat");
    assert.equal((await w.update(dm(ANN), WAYS["a void"])).voided, true);
  });

  test("a heartbeat's card isn't from whoever wrote last, but one from the gateway's web chat is from there", async () => {
    const w = world({ recipients: [ANN] });
    await w.send(woken(BOB), { chat: ANN });
    assert.equal((await w.store.lookup(ID))!.deliveryContext, undefined);
    await w.refuses(dm(BOB));
    await w.refuses(woken(BOB));
    await w.allows(dm(ANN));

    const v = world({ recipients: [ANN] });
    const web = woken(SHARED);
    web.deliveryContext = { channel: "webchat", to: SHARED };
    await v.send(web, { chat: ANN });
    await v.allows(web);
  });

  test("a card recorded without where it came from: only its own chat", async () => {
    const w = world({ recipients: [BOB] });
    await w.send(dm(ANN), { chat: BOB });
    const { deliveryContext: _, ...old } = (await w.store.lookup(ID))!;
    await w.store.register(ID, old);
    await w.refuses(dm(ANN));
    await w.allows(dm(BOB));
  });
});

describe("a turn told of an answer: it holds what they typed, so it acts for their chat", () => {
  /** Ann had the agent send Bob a card, and has one of her own. */
  async function both() {
    const w = world({ recipients: [BOB] });
    await w.send(dm(ANN), { card: card("for-bob"), chat: BOB });
    await w.send(dm(ANN));
    return w;
  }
  const close = (id: string) => ({ id, outcome: { label: "Booked" } });

  test("not for the conversation it replies in", async () => {
    const w = await both();
    const done = w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    await w.refuses(woken(ANN));
    assert.equal((await w.update(woken(ANN), close("for-bob"))).ok, true);
    await w.allows(dm(ANN), "a message from there still can");
    done();
    await w.allows(woken(ANN), "nor is a later turn");
  });

  test("the answered card can be closed though its chat isn't a recipient any more", async () => {
    const w = await both();
    w.setRecipients([]);
    w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    assert.equal((await w.update(woken(ANN), close("for-bob"))).ok, true);
  });

  test("with answers from several chats at once, it may change only the cards they answered", async () => {
    const w = await both();
    await w.send(dm(ANN), { card: card("bobs-other"), chat: BOB });
    await w.send(dm(ANN), { card: card("anns-other") });
    w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    assert.equal((await w.update(woken(ANN), close("bobs-other"))).ok, true, "one chat");
    w.answer(ID, ANN, SHARED, dm(ANN).deliveryContext);
    for (const [id, ok] of [["for-bob", true], [ID, true], ["bobs-other", false], ["anns-other", false]] as const) {
      assert.equal((await w.update(woken(ANN), close(id))).ok, ok, id);
    }
  });

  test("nor when the answer was stored by 1.0.0, which didn't note its chat", async () => {
    const w = await both();
    const watch = { cardId: "for-bob", updates: 0, nextVersion: 1 };
    w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext, { answered: undefined, watch });
    await w.refuses(woken(ANN));
    assert.equal((await w.update(woken(ANN), close("for-bob"))).ok, true);
  });

  test("word of a card that didn't go isn't an answer: nothing in it is anyone's", async () => {
    const w = await both();
    w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext, { tapGuid: undefined, answered: undefined });
    await w.allows(woken(ANN));
  });

  test("a card it sends to the conversation it replies in is its own, also when it's told again", async () => {
    const w = await both();
    const done = w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    await w.send(woken(ANN), { card: card("booking") });
    assert.equal((await w.update(woken(ANN), { card: { ...card("booking"), footer: "60%" } })).ok, true);
    await w.refuses(woken(ANN));
    done();
    const again = w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    assert.match((await w.run(woken(ANN), "clawcards_send", { card: card("booking") })).error!, /was already sent/);
    again();
    w.answer("bobs-other", BOB, SHARED, dm(ANN).deliveryContext);
    assert.equal((await w.update(woken(ANN), close("booking"))).ok, false, "another answer's turn didn't send it");
  });

  test("the gateway's web chat isn't one, unless that's where the answer's turn replies", async () => {
    const w = world({ recipients: [ANN, BOB] });
    const web = { ...woken(SHARED), deliveryContext: { channel: "webchat", to: SHARED } };
    await w.send(web, { chat: ANN });
    await w.send(web, { card: card("for-bob"), chat: BOB });
    w.answer("for-bob", BOB, SHARED, dm(ANN).deliveryContext);
    await w.allows(web);
    for (const route of [web.deliveryContext, undefined]) {
      w.answer("for-bob", BOB, SHARED, route);
      await w.refuses(web);
    }
  });

  test("a card it sends is from the conversation that sent the first, if one did", async () => {
    for (const [route, from] of [[dm(ANN).deliveryContext, dm(ANN).deliveryContext], [undefined, undefined]] as const) {
      const w = await both();
      w.answer("for-bob", BOB, SHARED, route);
      await w.send(woken(ANN), { card: card("next"), chat: BOB });
      assert.deepEqual((await w.store.lookup("next"))!.deliveryContext, from);
    }
  });
});

describe("a run in no conversation, such as a scheduled job", () => {
  const job = (run: string, over: Partial<ToolContext> = {}): ToolContext => ({ agentId: "main", sessionKey: `agent:main:cron:digest:run:${run}`, ...over });

  test("may change what the same job sent, in any of its runs, and nothing else", async () => {
    const w = world({ recipients: [ANN] });
    await w.send(job("1"), { chat: ANN });
    await w.allows(job("1"));
    await w.allows(job("2"), "in a later run");
    await w.allows(job("2", { deliveryContext: { channel: "webchat" } }), "on a gateway that names a channel but no address");
    await w.allows(dm(ANN), "in the card's chat");
    await w.refuses(job("1", { sessionKey: "agent:main:cron:other:run:1" }), "another job");
    await w.refuses(job("1", { sessionKey: undefined }), "no session");
    await w.refuses(dm(BOB), "someone in another chat");
    await w.refuses(dm(BOB, { sessionKey: job("1").sessionKey }), "someone in another chat, even in that session");
  });

  test("a job may wherever its own replies go, but who reads them there may not", async () => {
    const w = world({ recipients: [ANN] });
    const to = (chat: string) => ({ deliveryContext: { channel: "telegram", to: chat } });
    await w.send(job("1", to("42")), { chat: ANN });
    await w.allows(job("2", to("42")));
    await w.allows(job("2", to("43")), "after its replies were moved");
    await w.refuses(dm("42", to("42")));
    await w.refuses(job("1", { ...to("42"), sessionKey: "agent:main:cron:other:run:1" }), "another job that replies there");
  });

  test("an answer to one of a job's cards doesn't give its other cards away", async () => {
    const w = world({ recipients: [ANN, BOB] });
    await w.send(job("1"), { chat: ANN });
    await w.send(job("1"), { card: card("for-bob"), chat: BOB });
    const done = w.answer("for-bob", BOB, job("1").sessionKey!);
    await w.refuses(job("1"));
    await w.refuses(job("1", { sessionKey: "agent:main:cron:digest" }), "if the gateway leaves the run out");
    await w.allows(job("2"), "another run isn't told of it");
    assert.equal((await w.update(job("1"), { id: "for-bob", void: true })).ok, true);
    done();
    await w.allows(job("1"));
  });

  test("may not if someone's message started it: the session doesn't say whose", async () => {
    const w = world();
    await w.send(dm(ANN));
    await w.refuses(dm(BOB, { deliveryContext: undefined }));
    await w.refuses(dm(BOB, { deliveryContext: { channel: "imessage" } }));
    await w.allows(dm(ANN, { requesterSenderId: undefined, deliveryContext: undefined }), "the session itself, with no one asking");
  });
});

describe("a chat named by row id on one turn and by handle on another", () => {
  const path = join(mkdtempSync(join(tmpdir(), "clawcards-access-")), "chat.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT)");
  db.exec(`INSERT INTO chat VALUES (7, 'iMessage;-;${ANN}', '${ANN}'), (8, 'any;-;${BOB}', '${BOB}'), (9, 'iMessage;+;chat123', 'chat123')`);
  db.close();
  const chatGuid = (rowid: number) => chatGuidFor(path, rowid);

  test("is one chat, as chat.db says", async () => {
    for (const [a, b] of [["chat_id:7", ANN], [ANN, "chat_id:7"], ["chat_id:9", "chat_guid:any;+;chat123"]] as const) {
      const w = world({ chatGuid });
      await w.send(dm(a));
      await w.allows(dm(b), `${a} as ${b}`);
      await w.refuses(dm("chat_id:8"));
      await w.refuses(dm(BOB));
    }
    const w = world({ chatGuid, recipients: [BOB] });
    await w.send(dm("chat_id:7"), { chat: BOB });
    await w.allows(dm(ANN), "the conversation that sent it, by its other name");
  });

  test("is another chat while chat.db doesn't say", async () => {
    for (const unreadable of [async () => null, async () => { throw new Error("no access"); }, () => { throw new Error("no path"); }]) {
      const w = world({ chatGuid: unreadable });
      await w.send(dm("chat_id:7"));
      await w.refuses(dm(ANN));
      await w.refuses(dm("chat_id:8"));
      await w.allows(dm("chat_id:7"));
    }
  });
});

describe("what sending tells a chat about another's cards", () => {
  test("an id used elsewhere is only taken: no word of its card, nor of updating it", async () => {
    const w = world();
    await w.send(dm(ANN));
    const row = (await w.store.lookup(ID))!;
    for (const status of ["sent", "queued", "unknown", "sending"] as const) {
      await w.store.register(ID, { ...row, status });
      assert.equal((await w.run(dm(BOB), "clawcards_send", { card: card() })).error, `The id "${ID}" is taken; use a new one.`, status);
    }
    await w.store.register(ID, row);
    assert.match((await w.run(dm(ANN), "clawcards_send", { card: card() })).error!, /was already sent\. To change it, call clawcards_update/);
  });

  test("open pinned cards are named only to who could void them", async () => {
    const w = world({ recipients: [BOB] });
    const pinned = (code: string, more = {}) => ({ template: "approval", vars: { code, summary: "Synthetic Air: 1 change", changes: [{ what: "SY 101", change: "9:40 → 10:15" }] }, ...more });
    assert.equal((await w.run(dm(BOB), "clawcards_send", pinned("K7QM"))).ok, true);
    const other = await w.run(dm(ANN), "clawcards_send", pinned("Q7DN", { chat: BOB }));
    assert.equal(other.ok, true, other.error);
    assert.doesNotMatch(other.said, /K7QM/);
    assert.match((await w.run(dm(BOB), "clawcards_send", pinned("R4XH"))).said, /Still open here: approval-K7QM, approval-Q7DN\./);
  });
});
