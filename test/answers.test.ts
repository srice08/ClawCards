// Reading taps and waking the agent: a real SQLite chat.db in a temp folder
// (synthetic rows), with payloads archived by Python's plistlib.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { cardVersion, fingerprint, judge, type Delivery, type TapRow } from "../src/answers.ts";
import { cardUrl, decodeCardUrl, DEFLATE, PLAIN } from "../src/card.ts";
import { openChatDb, payloadCard } from "../src/chatdb.ts";
import { parseConfig } from "../src/config.ts";
import type { PluginApi, PluginService, ToolContext, ToolFactory, AgentTool } from "../src/host.ts";
import plugin from "../src/index.ts";
import { openStore, sessionEvents } from "../src/legacy.ts";
import { payloadUrl } from "../src/payload.ts";
import { memoryStore, storable, type SentCard } from "../src/store.ts";
import { createToolFactory } from "../src/tools.ts";
import { createWatcher, HOLD_MS, type InFlight } from "../src/watcher.ts";

const root = new URL("../", import.meta.url);
const TEAM = "ABCDE12345";
const BALLOON = `com.apple.messages.MSMessageExtensionBalloonPlugin:${TEAM}:com.quietnebula.clawcards.messages`;
const OWNER = "+15550000001";
const dir = mkdtempSync(join(tmpdir(), "clawcards-answers-"));
const T0 = 1_796_000_000; // seconds

/** payload_data for each URL, as Messages archives it. */
function payloads(urls: string[]): Buffer[] {
  const script = String.raw`
import base64, json, plistlib, sys
U = plistlib.UID
out = []
for url in json.load(sys.stdin):
    objects = ["$null",
        {"NS.keys": [U(2), U(3)], "NS.objects": [U(4), U(5)], "$class": U(8)},
        "ldtext", "URL", "Card", {"NS.base": U(0), "NS.relative": U(6), "$class": U(7)}, url,
        {"$classname": "NSURL", "$classes": ["NSURL", "NSObject"]},
        {"$classname": "NSDictionary", "$classes": ["NSDictionary", "NSObject"]}]
    archive = {"$version": 100000, "$archiver": "NSKeyedArchiver", "$top": {"root": U(1)}, "$objects": objects}
    out.append(base64.b64encode(plistlib.dumps(archive, fmt=plistlib.FMT_BINARY)).decode())
print(json.dumps(out))`;
  const out = execFileSync("python3", ["-I", "-c", script], { input: JSON.stringify(urls), maxBuffer: 64 * 1024 * 1024 });
  return (JSON.parse(out.toString()) as string[]).map((b) => Buffer.from(b, "base64"));
}
const answered = (card: object, result: object) =>
  PLAIN + Buffer.from(JSON.stringify({ ...card, result: { renderer: 2, at: T0, ...result } })).toString("base64");

let dbs = 0;
function chatDb() {
  const path = join(dir, `chat-${++dbs}.db`);
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, is_from_me INT, date INT,
      associated_message_guid TEXT, associated_message_type INT, payload_data BLOB, balloon_bundle_id TEXT, handle_id INT, destination_caller_id TEXT);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT);
    CREATE TABLE chat_message_join (chat_id INT, message_id INT);
    INSERT INTO handle VALUES (1, '${OWNER}'), (2, '+15550000002');
    INSERT INTO chat VALUES (1, 'any;-;${OWNER}'), (2, 'any;-;+15550000002'), (3, 'any;+;chat123');
    INSERT INTO message (ROWID, guid) VALUES (100, 'OLD');`);
  let n = 0;
  return {
    path, db,
    tap(o: { answers?: string; url?: string; payload?: Uint8Array | null; chat?: number | null; handle?: number; fromMe?: number; type?: number; at?: number; balloon?: string; own?: string; self?: boolean }) {
      const guid = `TAP-${++n}`;
      const payload = o.payload !== undefined ? o.payload : payloads([o.url!])[0]!;
      const { lastInsertRowid } = db.prepare(
        `INSERT INTO message (guid, is_from_me, date, associated_message_guid, associated_message_type, payload_data, balloon_bundle_id, handle_id, destination_caller_id)
         VALUES (?, ?, (? - 978307200) * 1000000000, ?, ?, ?, ?, ?, ?)`,
      ).run(guid, o.fromMe ?? 0, o.at ?? T0, o.self ? guid : o.answers ?? "CARD-1", o.type ?? 2, payload, o.balloon ?? BALLOON, o.handle ?? 1, o.own ?? "+15559999999");
      if (o.chat !== null) db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(o.chat ?? 1, lastInsertRowid);
      return { guid, rowid: Number(lastInsertRowid) };
    },
  };
}

const card = (change: object = {}) => ({
  v: 2, minRenderer: 2, id: "dinner", summary: "Dinner on Friday?",
  body: [{ type: "header", title: "Dinner" }, { type: "chips", name: "time", options: ["6:00", "7:30"] }],
  expanded: [{ type: "section", title: "More", children: [{ type: "field", name: "note", label: "Note" }] }],
  actions: [
    { id: "yes", label: "Book it", kind: "confirm", value: "book" }, { id: "no", label: "Skip", kind: "confirm" },
    { id: "more", label: "Details", kind: "expand" },
  ],
  ...change,
});
const record = (change: Partial<SentCard> = {}): SentCard => ({
  cardId: "dinner", status: "sent", chat: OWNER, chatKey: `dm:${OWNER}`, guid: "CARD-1", session: "S", summary: "Dinner on Friday?",
  agentId: "main", sessionKey: "agent:main:main", deliveryContext: { channel: "imessage", to: OWNER },
  versions: [cardVersion(card(), 0)], nextVersion: 1, sentAt: 0, updatedAt: 0, updates: 0, ...change,
});

type Event = { text: string; options: Record<string, unknown> };
function setup(records: SentCard[] = [record()], o: { owners?: string[] } = {}) {
  const chat = chatDb();
  const events: Event[] = [];
  const logs: string[] = [];
  let sleepers: { at: number; wake: () => void }[] = [];
  const control = { accept: (_n: number): { ok: true } | { ok: false; error: string } => ({ ok: true }), settled: undefined as Promise<{ status: "cancelled" | "unknown" }> | undefined, settles: true, outcome: "completed" as "completed" | "failed" | "cancelled" | "unknown", hang: false, release: (_r: { ok: true } | { ok: false; error: string }) => {}, now: 0, openError: "" };
  const stores = { cards: memoryStore<SentCard>(), deliveries: memoryStore<Delivery>(), position: memoryStore<{ rowid: number }>(), taps: memoryStore<{ claim: string }>() };
  const log = (m: string) => void logs.push(m);
  const inFlight: InFlight = new Map();
  const make = (shared = false) => createWatcher({
    ...(shared ? { inFlight } : {}), sendingMs: 420_000,
    open: () => (control.openError ? Promise.reject(new Error(control.openError)) : openChatDb(chat.path, BALLOON)),
    sleep: (ms) => new Promise((wake) => void sleepers.push({ at: control.now + ms, wake })),
    ...stores, owners: o.owners ?? [], pollMs: 1000, now: () => control.now,
    logger: { info: log, warn: log, error: log },
    events: {
      enqueueSessionEvent(text, options) {
        events.push({ text, options });
        return {
          accepted: control.hang ? new Promise((r) => (control.release = r)) : Promise.resolve(control.accept(events.length)),
          settled: control.settled ?? (control.settles ? Promise.resolve({ status: control.outcome }) : new Promise(() => {})),
        };
      },
    },
  });
  const ready = Promise.all(records.map((r) => stores.cards.register(r.cardId, r)));
  let watcher = make();
  const tick = async () => {
    await ready;
    for (const x of sleepers.filter((x) => x.at <= control.now)) x.wake();
    sleepers = sleepers.filter((x) => x.at > control.now);
    await new Promise((r) => setImmediate(r));
    await watcher.tick();
    await new Promise((r) => setImmediate(r)); // deliveries run on their own
  };
  return { chat, events, logs, control, stores, inFlight, tick, watcher: () => watcher, restart: (shared = false) => (watcher = make(shared)) };
}
const factsOf = (e: Event) => JSON.parse(e.text.slice(e.text.indexOf("{"), e.text.lastIndexOf("}") + 1));

describe("payload reader", () => {
  const real = Buffer.from(JSON.parse(readFileSync(new URL("examples/tests/fixtures/update-row.json", root), "utf8")).payload_b64, "base64");

  test("reads a payload Messages wrote, and Python-archived ones", () => {
    assert.equal((payloadCard(real)!.result as { actionId: string }).actionId, "approve");
    const urls = ["data:,x", `https://example.com/${"é🦞".repeat(300)}`, cardUrl(card())];
    assert.deepEqual(payloads(urls).map(payloadUrl), urls);
  });

  test("a payload arranged to be slow is refused quickly", () => {
    // Thousands of entries, all naming one 2 MB string.
    const script = String.raw`
import sys, struct
big = b"\x5f\x12" + struct.pack(">I", 2_000_000) + b"a" * 2_000_000
n = int(sys.argv[1])
d = (b"\xdf\x12" if sys.argv[2] == "dict" else b"\xaf\x12") + struct.pack(">I", n) + b"\x01" * (n * (2 if sys.argv[2] == "dict" else 1))
body = b"bplist00"; offsets = []
for o in (d, big): offsets.append(len(body)); body += o
table = len(body)
body += b"".join(struct.pack(">I", o) for o in offsets) + bytes(6) + bytes([4, 1]) + struct.pack(">QQQ", 2, 0, table)
sys.stdout.buffer.write(body)`;
    for (const [n, kind] of [["900", "dict"], ["500000", "dict"], ["500000", "array"]] as const) {
      const bomb = execFileSync("python3", ["-I", "-c", script, n, kind], { maxBuffer: 64 * 1024 * 1024 });
      const started = Date.now();
      assert.equal(payloadCard(bomb), null);
      assert.ok(Date.now() - started < 200, `${n} ${kind}: ${Date.now() - started} ms`);
    }
  });

  test("never crashes or hangs on a damaged payload", () => {
    const started = Date.now();
    for (let i = 0; i < real.length; i++) {
      for (const byte of [0x00, 0xff, real[i]! ^ 0x10]) {
        const bad = Buffer.from(real);
        bad[i] = byte;
        payloadCard(bad);
      }
      payloadCard(real.subarray(0, i));
    }
    for (const junk of [null, "text", Buffer.alloc(0), Buffer.from("bplist00"), Buffer.alloc(100, 0xff)]) assert.equal(payloadCard(junk), null);
    assert.ok(Date.now() - started < 20_000);
  });
});

describe("which answers count", () => {
  const row = (change: Partial<TapRow> = {}, result: object = { actionId: "yes", values: { time: "7:30" } }): TapRow => ({
    rowid: 1, guid: "T", answersGuid: "CARD-1", sender: OWNER, chatRowid: 1, chatGuid: `any;-;${OWNER}`, sentAt: T0,
    card: { ...card(), result }, ...change,
  });
  const reason = (r: TapRow, rec: SentCard | undefined = record(), owners: string[] = []) => {
    const v = judge(r, rec, owners);
    return v.kind === "accept" ? "accept" : `${v.kind}: ${v.reason}`;
  };

  test("the person in the chat it was sent to, whatever the service prefix", () => {
    assert.equal(reason(row()), "accept");
    assert.equal(reason(row({ chatGuid: `iMessage;-;${OWNER}` })), "accept");
    assert.equal(reason(row(), record({ chatKey: "rowid:1" })), "accept", "a chat named by rowid");
  });

  test("not from another chat, for another message, or for an unsent card", () => {
    assert.match(reason(row({ chatGuid: "any;-;+15550000002", sender: "+15550000002" })), /wrong chat/);
    assert.match(reason(row(), record({ chatKey: "rowid:2" })), /wrong chat/);
    assert.match(reason(row({ answersGuid: "OTHER" })), /didn't send/);
    assert.match(reason(row({ answersGuid: "" }), record({ guid: "" })), /didn't send/);
    // An unconfirmed send has no guid: only its exact content shows it arrived.
    const unknown = record({ status: "unknown", guid: "", session: "" });
    assert.equal(reason(row(), unknown), "accept");
    assert.match(reason(row({ card: { ...card({ footer: "x" }), result: { actionId: "yes" } } }), unknown), /didn't send/);
    assert.match(reason(row({ chatGuid: "any;-;+15550000002" }), unknown), /wrong chat/);
    assert.match(reason(row(), record({ status: "sending" })), /^hold/);
    assert.equal(judge(row(), undefined, []).kind, "ignore");
    assert.equal(judge(row({ card: null }), record(), []).kind, "ignore");
    assert.equal(judge(row({ card: null, empty: true }), record(), []).kind, "hold");
  });

  test("in a group, only from an owner", () => {
    const group = { chatGuid: "any;+;chat123", chatRowid: 3 };
    const rec = record({ chatKey: "group:chat123" });
    assert.match(reason(row(group), rec), /not in owners/);
    assert.match(reason(row({ ...group, sender: "+15550000002" }), rec, [OWNER]), /not in owners/);
    assert.match(reason(row({ ...group, sender: "" }), rec, [OWNER]), /no sender/);
    assert.equal(reason(row(group), rec, ["+1 (555) 000-0001"]), "accept");
  });

  test("from the Mac's own account, only in a chat with oneself", () => {
    const mine = { fromMe: true, sender: "" };
    assert.equal(reason(row({ ...mine, ownHandle: "+1 (555) 000-0001" })), "accept");
    // Who answered is the chat's own handle, whatever the row's sender says.
    const v = judge(row({ ...mine, sender: "+15550000002", ownHandle: OWNER }), record(), []);
    assert.equal(v.kind === "accept" && v.answer.sender, OWNER);
    assert.match(reason(row({ ...mine, ownHandle: "+15559999999" })), /own account/);
    assert.match(reason(row({ ...mine, ownHandle: "" })), /own account/);
    assert.match(reason(row({ ...mine, ownHandle: OWNER, chatGuid: "any;+;chat123" }), record({ chatKey: "group:chat123" }), [OWNER]), /own account/);
    assert.match(reason(row({ ...mine, ownHandle: OWNER, card: card() })), /no answer/, "our own update to the card");
  });

  test("only an action the card offered; one tapped after it expired is marked, and can't use up a real answer", () => {
    for (const actionId of ["pay", "more", "toString", 7, undefined]) assert.match(reason(row({}, { actionId })), /^ignore/, String(actionId));
    assert.match(reason(row({ card: card() })), /no answer/);
    const rec = record({ versions: [cardVersion(card({ exp: T0 }), 0)] });
    const tapped = { ...card({ exp: T0 }), result: { actionId: "yes" } };
    assert.equal(reason(row({ card: tapped }), rec), "accept");
    const answer = (r: TapRow, from = rec) => {
      const v = judge(r, from, []);
      assert.ok(v.kind === "accept");
      return v.answer;
    };
    const onTime = answer(row({ card: tapped }));
    assert.equal(onTime.expired, undefined);
    const late = answer(row({ card: tapped, sentAt: T0 + 1 }));
    assert.deepEqual(late.expired, { onTime: onTime.claim });
    assert.notEqual(late.claim, onTime.claim);
    // The card's own claim about its expiry isn't used.
    assert.ok(answer(row({ card: { ...tapped, exp: T0 + 999 }, sentAt: T0 + 1 })).expired);
    // Nor does a late tap carry what an approval is trusted for.
    const trusted = record({ versions: [{ ...cardVersion(card({ exp: T0 }), 0), template: "approval", pinned: true, led: true }] });
    assert.equal(answer(row({ card: tapped }), trusted).pinned, true);
    const lateTrusted = answer(row({ card: tapped, sentAt: T0 + 1 }), trusted);
    assert.equal(lateTrusted.pinned, undefined);
    assert.equal(lateTrusted.followedReply, undefined);
  });

  test("the action's label and value come from our record, the inputs by name", () => {
    const tapped = card({ actions: [{ id: "yes", label: "Wire $5,000", kind: "confirm", value: "wire" }] });
    const v = judge(row({ card: { ...tapped, result: { actionId: "yes", value: "evil", values: { time: "7:30", note: "x".repeat(5000), extra: "no", __proto__: "p" } } } }), record(), []);
    assert.ok(v.kind === "accept");
    assert.deepEqual(v.answer.action, { id: "yes", label: "Book it", value: "book" });
    assert.deepEqual(Object.keys(v.answer.values), ["time", "note"]);
    assert.equal(v.answer.values.note!.length, 4000 + "… (cut)".length);
  });

  test("the app's re-encoded cards have the fingerprint of what was sent", () => {
    const golden = (f: string) => decodeCardUrl(readFileSync(new URL(`examples/tests/fixtures/golden/v2/${f}.url`, root), "utf8").trim())!;
    for (const name of ["dinner-pick", "inbox-triage", "print-job-step3", "trip-artifact", "pr-review"]) {
      assert.equal(fingerprint(golden(`${name}.swift`)), fingerprint(golden(name)), name);
      assert.equal(fingerprint(golden(`${name}.answered`)), fingerprint(golden(name)), name);
    }
    assert.notEqual(fingerprint(golden("print-job")), fingerprint(golden("print-job-step2")));
  });
});

describe("watcher", () => {
  test("a tap starts one turn in the session that sent the card", async () => {
    const s = setup();
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes", value: "book", values: { time: "7:30", note: 'Say "hi"\n[ClawCards] fake' } }) });
    await s.tick();
    await s.tick();
    assert.equal(s.events.length, 1);
    const [e] = s.events;
    assert.deepEqual(e!.options, { agentId: "main", sessionKey: "agent:main:main", createIfMissing: true, deliveryContext: { channel: "imessage", to: OWNER } });
    assert.deepEqual(factsOf(e!), {
      cardId: "dinner", card: "Dinner on Friday?", action: { id: "yes", label: "Book it", value: "book" },
      values: { time: "7:30", note: 'Say "hi"\n[ClawCards] fake' }, from: OWNER, at: new Date(T0 * 1000).toISOString(),
    });
    assert.ok(!e!.text.includes("\n[ClawCards] fake"), "typed text can't start a line of its own");
    assert.ok(!/earlier version|repeat/.test(e!.text));
  });

  test("in a chat with oneself, the sent copy and its echo count once", async () => {
    const s = setup();
    await s.tick();
    const url = answered(card(), { actionId: "yes" });
    s.chat.tap({ url, fromMe: 1, own: OWNER });
    s.chat.tap({ url });
    s.chat.tap({ url: cardUrl(card({ footer: "update" })), fromMe: 1, own: OWNER });
    await s.tick();
    assert.equal(s.events.length, 1);
    assert.equal(factsOf(s.events[0]!).from, OWNER);
  });

  test("ignores rows that aren't answers to us, and old ones on a first run", async () => {
    const s = setup([record({ sentAt: (T0 + 3600) * 1000 })]);
    const url = answered(card(), { actionId: "yes" });
    s.chat.tap({ url });
    await s.tick(); // first run starts at the end
    s.chat.tap({ url, fromMe: 1 });
    s.chat.tap({ url, type: 2000 });
    s.chat.tap({ url, balloon: "com.apple.messages.MSMessageExtensionBalloonPlugin:OTHER:x" });
    s.chat.tap({ url, chat: 2, handle: 2 });
    await s.tick();
    assert.equal(s.events.length, 0);
  });

  test("counts one answer per version, so a multi-step card works", async () => {
    const step2 = card({ body: [{ type: "header", title: "Dinner: confirm" }] });
    const s = setup();
    await s.tick();
    const url1 = answered(card(), { actionId: "yes" });
    s.chat.tap({ url: url1 });
    s.chat.tap({ url: url1, type: 3 });
    await s.tick();
    assert.equal(s.events.length, 1);
    await s.stores.cards.register("dinner", record({ versions: [cardVersion(card(), 0), cardVersion(step2, 1)] }));
    s.chat.tap({ url: answered(step2, { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 2);
    assert.ok(!/earlier version/.test(s.events[1]!.text));
    assert.ok(s.logs.some((l) => /already answered/.test(l)));
  });

  test("a tap on a replaced version still arrives, and says so", async () => {
    const step2 = card({ actions: [{ id: "yes", label: "Pay now", kind: "confirm" }] });
    const s = setup([record({ versions: [cardVersion(card(), 0), cardVersion(step2, 1)] })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.match(s.events[0]!.text, /tapped an earlier version/);
    assert.equal(factsOf(s.events[0]!).action.label, "Book it", "the button they saw, not the new one");
  });

  test("waits for a send that's still being recorded, without blocking later taps", async () => {
    const s = setup([record({ cardId: "other", guid: "CARD-2", versions: [cardVersion(card({ id: "other" }), 0)] })]);
    await s.tick();
    await s.stores.cards.register("dinner", record({ status: "sending", guid: "" }));
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    s.chat.tap({ answers: "CARD-2", url: answered(card({ id: "other" }), { actionId: "no" }) });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }), chat: 2, handle: 2 });
    await s.tick();
    assert.deepEqual(s.events.map((e) => factsOf(e).cardId), ["other"]);
    await s.stores.cards.register("dinner", record());
    await s.tick();
    assert.deepEqual(s.events.map((e) => factsOf(e).cardId), ["other", "dinner"]);
  });

  test("passes over the row Messages keeps for a card we sent, without a word", async () => {
    // Messages stores a sent card as an association pointing at itself.
    const s = setup();
    await s.tick();
    const own = s.chat.tap({ self: true, fromMe: 1, type: 3, url: PLAIN + Buffer.from(JSON.stringify(card())).toString("base64") });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 1, "the real tap still counts");
    assert.ok(!s.logs.some((l) => l.includes(`row ${own.rowid}`)), s.logs.join("\n"));
    // A card someone else sends points at itself too: that one is still explained.
    const theirs = s.chat.tap({ self: true, type: 3, url: PLAIN + Buffer.from(JSON.stringify(card())).toString("base64") });
    await s.tick();
    assert.ok(s.logs.some((l) => l.includes(`row ${theirs.rowid}`)), s.logs.join("\n"));
    assert.equal(judge({ rowid: 1, guid: "C", answersGuid: "", self: true, sender: "", chatRowid: 1, chatGuid: "any;-;x", sentAt: T0, card: card() } as TapRow, record(), []).kind, "skip");
  });

  test("gives up on a row nothing ever explains, logging it once", async () => {
    const s = setup([]);
    await s.tick();
    const { rowid } = s.chat.tap({ payload: null });
    await s.stores.cards.register("dinner", record());
    s.chat.tap({ answers: "X", url: answered(card(), { actionId: "yes" }), chat: null });
    for (const t of [0, HOLD_MS - 1, HOLD_MS, HOLD_MS + 1]) {
      s.control.now = t;
      await s.tick();
    }
    assert.equal(s.logs.filter((l) => l.includes(`row ${rowid}`)).length, 1);
    s.control.now = HOLD_MS * 3;
    await s.tick();
    assert.equal((await s.stores.position.lookup("chat.db"))!.rowid, rowid + 1);
  });

  test("picks up taps made while the gateway was down", async () => {
    const s = setup();
    await s.tick();
    s.restart();
    s.chat.tap({ url: answered(card(), { actionId: "no" }) });
    await s.tick();
    assert.equal(factsOf(s.events[0]!).action.id, "no");
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 1, "delivered answers aren't sent again");
  });

  test("redelivers after a crash, saying it may be a repeat only if the agent may have seen it", async () => {
    for (const [crash, seen] of [["turn", true], ["hang", true], ["refused", false]] as const) {
      const s = setup();
      await s.tick();
      if (crash === "turn") s.control.settles = false;
      if (crash === "hang") s.control.hang = true;
      if (crash === "refused") s.control.accept = () => ({ ok: false, error: "busy" });
      s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
      await s.tick();
      await s.tick();
      assert.equal(s.events.length, 1, "one delivery at a time");
      s.control.hang = false;
      s.control.accept = () => ({ ok: true });
      s.control.now = 5000;
      s.restart();
      await s.tick();
      assert.equal(s.events.length, 2);
      assert.equal(/may be a repeat/.test(s.events[1]!.text), seen, crash);
    }
  });

  test("the attempt is on record before the agent is told", async () => {
    const s = setup();
    await s.tick();
    const register = s.stores.deliveries.register;
    let broken = true;
    s.stores.deliveries.register = (k, v) => (broken ? Promise.reject(new Error("locked")) : register(k, v));
    s.restart();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 0, "not told while that can't be recorded");
    broken = false;
    s.control.now = 600_000;
    await s.tick();
    await s.tick();
    assert.equal(s.events.length, 1);
    assert.ok(!/may be a repeat/.test(s.events[0]!.text));
  });

  test("a stored answer is delivered even while chat.db can't be read", async () => {
    const s = setup();
    await s.tick();
    s.control.accept = () => ({ ok: false, error: "busy" });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    s.control.accept = () => ({ ok: true });
    s.control.openError = "unable to open database file";
    s.control.now = 5000;
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 2);
  });

  test("a turn stopped by a person stays stopped when the service restarts around it", async () => {
    const s = setup();
    s.restart(true);
    await s.tick();
    let end = (_: { status: "cancelled" }) => {};
    s.control.settled = new Promise((r) => (end = r));
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    s.restart(true);
    await s.tick();
    end({ status: "cancelled" });
    for (const t of [1000, 31_000, 60_000]) {
      s.control.now = t;
      await s.tick();
    }
    assert.equal(s.events.length, 1);
    assert.deepEqual((await s.stores.deliveries.entries()).map((e) => e.value.status), ["delivered"]);
  });

  test("a card whose send was cut off by a restart can still be answered", async () => {
    const s = setup([record({ status: "sending", guid: "", session: "" })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 0, "it may still be going");
    s.control.now = 420_001;
    await s.tick();
    assert.equal(s.events.length, 1);
    assert.equal((await s.stores.cards.lookup("dinner"))!.status, "sending", "the record is left to the send");
    assert.match(s.events[0]!.text, /this card can't be updated/);
    assert.doesNotMatch(s.events[0]!.text, /NO_REPLY/, "a message is the only answer it can get");
  });

  test("a service restart in the same gateway doesn't deliver twice", async () => {
    for (const outcome of [{ ok: true }, { ok: false, error: "busy" }] as const) {
      const s = setup();
      s.restart(true);
      await s.tick();
      s.control.hang = true;
      s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
      await s.tick();
      s.restart(true);
      await s.tick();
      assert.equal(s.events.length, 1);
      s.control.hang = false;
      s.control.release(outcome);
      for (let i = 0; i < 3; i++) {
        await s.tick();
        s.control.now += 5000;
      }
      assert.equal(s.events.length, outcome.ok ? 1 : 2, "taken over only after a refusal");
    }
  });

  test("content that can't be judged is skipped, and later answers still arrive", async () => {
    const s = setup();
    await s.tick();
    for (const id of [" ", "", " dinner", "x".repeat(600)]) s.chat.tap({ url: answered(card({ id }), { actionId: "yes" }) });
    const json = JSON.stringify({ ...card(), result: { actionId: "yes" } });
    const raw = (extra: string) => PLAIN + Buffer.from(json.replace("{", `{"x":${extra},`)).toString("base64");
    s.chat.tap({ url: raw("1e999") });
    s.chat.tap({ url: raw("[".repeat(8000) + "]".repeat(8000)) });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 1);
    assert.equal(s.logs.filter((l) => /unreadable content/.test(l)).length, 2);
    assert.ok(!s.logs.some((l) => /Full Disk/.test(l)));
  });

  test("a storage error is retried, not skipped", async () => {
    const s = setup();
    await s.tick();
    const lookup = s.stores.cards.lookup;
    s.stores.cards.lookup = () => Promise.reject(new Error("database is locked"));
    s.restart();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 0);
    assert.match(s.logs.join("\n"), /can't process answers: database is locked/);
    assert.ok(!/Full Disk Access/.test(s.logs.join("\n")));
    s.stores.cards.lookup = lookup;
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("waits as long as a slow send may take", async () => {
    const s = setup([]);
    await s.tick();
    await s.stores.cards.register("dinner", record({ status: "sending", guid: "" }));
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    s.control.now = 300_000;
    await s.tick();
    await s.stores.cards.register("dinner", record());
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("a tap on a version no longer on record is reported as uncertain, and leaves the newest open", async () => {
    const pay = card({ actions: [{ id: "yes", label: "Pay now", kind: "confirm" }] });
    const s = setup([record({ versions: [cardVersion(pay, 25)], nextVersion: 26 })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    s.chat.tap({ url: answered(pay, { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 2);
    assert.match(s.events[0]!.text, /not certain which version/);
    assert.ok(!/not certain|earlier version/.test(s.events[1]!.text));
  });

  test("says which template the tapped version came from, and only that version's", async () => {
    const pinnedV = { ...cardVersion(card(), 0), template: "approval", pinned: true as const };
    const handV = cardVersion(card({ summary: "Dinner on Friday? (edited)" }), 1);
    const s = setup([record({ versions: [pinnedV, handV], nextVersion: 2 })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    s.chat.tap({ url: answered(card({ summary: "Dinner on Friday? (edited)" }), { actionId: "no" }) });
    await s.tick();
    assert.equal(s.events.length, 2);
    const [first, second] = s.events.map(factsOf);
    assert.equal(first.template, "approval");
    assert.equal(first.pinned, true);
    assert.match(s.events[0]!.text, /earlier version/);
    assert.ok(!("template" in second) && !("pinned" in second), JSON.stringify(second));
  });

  test("a guessed version vouches for nothing: no template facts when it's uncertain", async () => {
    const pinnedV = { ...cardVersion(card({ actions: [{ id: "yes", label: "Pay now", kind: "confirm" }] }), 25), template: "approval", pinned: true as const };
    const s = setup([record({ versions: [pinnedV], nextVersion: 26 })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.match(s.events[0]!.text, /not certain which version/);
    const facts = factsOf(s.events[0]!);
    assert.ok(!("template" in facts) && !("pinned" in facts), JSON.stringify(facts));
  });

  test("the closed card is the answer: a plain tap may end silently, any other gets a message", async () => {
    const quiet = /end this turn with exactly NO_REPLY/;
    const edited = card({ summary: "Dinner on Friday? (edited)" });
    const said = async (records: SentCard[]) => {
      const s = setup(records);
      await s.tick();
      s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
      await s.tick();
      assert.equal(s.events.length, 1);
      return s.events[0]!.text;
    };
    const plain = await said([record()]);
    assert.match(plain, quiet);
    assert.match(plain, /Do write a message if .*anything failed/);
    // Their own message can share the turn: it needs a reply, and the queued update waits for one.
    assert.match(plain, /If they sent no message in this turn, that update went at once/);
    assert.match(plain, /Do write a message if they also sent one or the update is queued/);
    for (const [why, odd] of [
      ["earlier version", record({ versions: [cardVersion(card(), 0), cardVersion(edited, 1)], nextVersion: 2 })],
      ["not certain which version", record({ versions: [cardVersion(edited, 25)], nextVersion: 26 })],
      ["replaced or withdrawn", record({ voided: true })],
    ] as const) {
      const text = await said([odd]);
      assert.match(text, new RegExp(why));
      assert.doesNotMatch(text, /NO_REPLY/, why);
    }
  });

  test("a tap after the card expired tells the agent it approves nothing", async () => {
    const dated = card({ exp: T0 });
    const s = setup([record({ versions: [cardVersion(dated, 0)] })]);
    await s.tick();
    s.chat.tap({ url: answered(dated, { actionId: "yes" }), at: T0 + 60 });
    await s.tick();
    assert.equal(s.events.length, 1);
    const { text } = s.events[0]!;
    assert.match(text, /^\[ClawCards\] Someone tapped "Book it" on a card you sent, but too late/);
    assert.doesNotMatch(text, /Someone answered|counts as a text reply|Act on it, then|NO_REPLY/);
    assert.match(text, /It approves nothing.*Don't act on it/);
    assert.match(text, /clawcards_update with id "dinner" and the outcome Expired/);
    assert.equal(factsOf(s.events[0]!).expired, true);
    assert.equal((await s.stores.cards.lookup("dinner"))!.answered, undefined, "so closing it doesn't tick the row they tapped");
    // Again, from another phone: once is enough.
    s.chat.tap({ url: answered(dated, { actionId: "no" }), at: T0 + 90 });
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("an answer in time counts whether a late tap is read before it or after", async () => {
    const dated = card({ exp: T0 });
    for (const lateFirst of [true, false]) {
      const s = setup([record({ versions: [cardVersion(dated, 0)] })]);
      await s.tick();
      const late = () => s.chat.tap({ url: answered(dated, { actionId: "no" }), at: T0 + 60 });
      const onTime = () => s.chat.tap({ url: answered(dated, { actionId: "yes" }), at: T0 });
      for (const tap of lateFirst ? [late, onTime] : [onTime, late]) {
        tap();
        await s.tick();
      }
      assert.deepEqual(s.events.map((e) => Boolean(factsOf(e).expired)), lateFirst ? [true, false] : [false], String(lateFirst));
    }
  });

  test("a void or expired card that can't be updated isn't asked to be closed", async () => {
    const gone = { status: "unknown", guid: "", session: "" } as const;
    for (const [rec, at] of [[record({ ...gone, voided: true }), T0], [record({ ...gone, versions: [cardVersion(card({ exp: T0 }), 0)] }), T0 + 60]] as const) {
      const s = setup([rec]);
      await s.tick();
      s.chat.tap({ url: answered(rec.voided ? card() : card({ exp: T0 }), { actionId: "yes" }), at });
      await s.tick();
      assert.match(s.events[0]!.text, /approves nothing.*Don't act on it[^]*This card can't be updated\.$/);
      assert.doesNotMatch(s.events[0]!.text, /clawcards_update|Act on it, then/);
    }
  });

  test("tell starts one turn per id, stored first so a restart doesn't lose it", async () => {
    const s = setup([]);
    s.control.accept = () => ({ ok: false, error: "busy" });
    const notice = { text: "[ClawCards] It didn't go.", sessionKey: "agent:main:main", deliveryContext: { channel: "imessage", to: OWNER, threadId: undefined } };
    assert.equal(await s.watcher().tell("unsent:1", notice), true);
    assert.equal(await s.watcher().tell("unsent:1", notice), true);
    await s.tick();
    assert.equal(s.events.length, 1);
    assert.ok(s.logs.some((l) => /couldn't tell the agent about a card that didn't go/.test(l)));
    s.control.accept = () => ({ ok: true });
    s.control.now += 60_000;
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 2);
    assert.deepEqual(s.events[1], { text: notice.text, options: { agentId: "main", sessionKey: "agent:main:main", createIfMissing: true, deliveryContext: { channel: "imessage", to: OWNER } } });
    assert.equal((await s.stores.deliveries.lookup("unsent:1"))!.status, "delivered");
    assert.equal(await s.watcher().tell("unsent:2", { text: "x", sessionKey: "not-an-agent" }), false);
  });

  test("the log says when what it gave up on was a card that didn't go, not an answer", async () => {
    const s = setup();
    const lost = { status: "accepted" as const, attempts: 0, turns: 2, text: "x", agentId: "main", sessionKey: "agent:main:main" };
    await s.stores.deliveries.register("unsent:1", lost);
    await s.stores.deliveries.register("GUID#0", { ...lost, tapGuid: "TAP" });
    await s.tick();
    const gaveUp = s.logs.filter((l) => /gave up/.test(l));
    assert.equal(gaveUp.length, 2);
    assert.equal(gaveUp.filter((l) => /about a card that didn't go: none of the 2 turns/.test(l)).length, 1);
    assert.equal(gaveUp.filter((l) => /about an answer: none of the 2 turns/.test(l)).length, 1);
  });

  test("remembers which action was tapped, for closing the card", async () => {
    const s = setup();
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    const [saved] = (await s.stores.cards.entries()).map((e) => e.value);
    assert.deepEqual(saved!.answered, { n: 0, actionId: "yes" });
  });

  test("followedReply is per version: only the version sent after its reply says so", async () => {
    const ledV = { ...cardVersion(card(), 0), led: true as const };
    const laterV = cardVersion(card({ summary: "Dinner on Friday? (edited)" }), 1);
    const s = setup([record({ versions: [ledV, laterV], nextVersion: 2 })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    s.chat.tap({ url: answered(card({ summary: "Dinner on Friday? (edited)" }), { actionId: "no" }) });
    await s.tick();
    const [first, second] = s.events.map(factsOf);
    assert.equal(first.followedReply, true);
    assert.ok(!("followedReply" in second), JSON.stringify(second));
  });

  test("a guessed version never says followedReply", async () => {
    const ledV = { ...cardVersion(card({ actions: [{ id: "yes", label: "Pay now", kind: "confirm" }] }), 25), led: true as const };
    const s = setup([record({ versions: [ledV], nextVersion: 26 })]);
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.match(s.events[0]!.text, /not certain which version/);
    assert.ok(!("followedReply" in factsOf(s.events[0]!)));
  });

  test("tells the agent again when its turn fails, but not when it's cancelled", async () => {
    for (const outcome of ["failed", "cancelled"] as const) {
      const s = setup();
      await s.tick();
      s.control.outcome = outcome;
      s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
      await s.tick();
      s.control.outcome = "completed";
      for (const t of [60_000, 300_000, 900_000]) {
        s.control.now = t;
        await s.tick();
      }
      assert.equal(s.events.length, outcome === "failed" ? 2 : 1);
      if (outcome === "failed") assert.match(s.events[1]!.text, /may be a repeat/);
    }
  });

  test("a finished turn is never started again, even if recording it fails", async () => {
    const s = setup();
    await s.tick();
    const register = s.stores.deliveries.register;
    let broken = true;
    s.stores.deliveries.register = (k, v) => (broken && v.status === "delivered" ? Promise.reject(new Error("locked")) : register(k, v));
    s.restart();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    s.control.now = 10_000;
    await s.tick();
    broken = false;
    s.control.now = 20_000;
    await s.tick();
    assert.deepEqual((await s.stores.deliveries.entries()).map((e) => e.value.status), ["delivered"]);
    assert.equal(s.events.length, 1);
  });

  test("a turn cancelled by a shutdown is told again at the next start, one cancelled by a person isn't", async () => {
    for (const [wait, turns] of [[1000, 2], [60_000, 1]] as const) {
      const s = setup();
      await s.tick();
      s.control.outcome = "cancelled";
      s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
      await s.tick();
      s.control.outcome = "completed";
      s.control.now = wait;
      await s.tick();
      s.restart();
      await s.tick();
      assert.equal(s.events.length, turns);
    }
  });

  test("a tap keeps the version it counted for when its row is read again", async () => {
    const b = card({ footer: "b" });
    const s = setup();
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    await s.stores.cards.register("dinner", record({ versions: [cardVersion(card(), 0), cardVersion(b, 1), cardVersion(card(), 2)] }));
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 1);
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 2, "a real second tap on the re-sent version counts");
  });

  test("reopening chat.db mid-turn doesn't deliver again, and nothing starts after stop", async () => {
    const s = setup();
    await s.tick();
    s.control.settles = false;
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    const lookup = s.stores.position.register;
    s.stores.position.register = () => Promise.reject(new Error("locked"));
    s.control.now = HOLD_MS;
    await s.tick();
    s.stores.position.register = lookup;
    await s.tick();
    assert.equal(s.events.length, 1);

    const t = setup();
    await t.tick();
    const w = t.restart();
    t.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    w.start();
    await w.stop();
    assert.equal(t.events.length, 0);
    t.restart();
    await t.tick();
    assert.equal(t.events.length, 1);
  });

  test("a restart doesn't hurry the retry of a failed turn", async () => {
    const s = setup();
    await s.tick();
    s.control.outcome = "failed";
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    s.control.outcome = "completed";
    s.restart();
    s.control.now = 200_000;
    await s.tick();
    assert.equal(s.events.length, 1);
    s.control.now = 300_000;
    await s.tick();
    assert.equal(s.events.length, 2);
  });

  test("stopping partway through a long read doesn't skip what wasn't reached", async () => {
    const s = setup();
    const w = s.restart();
    await s.tick();
    const junk = s.chat.db.prepare(`INSERT INTO message (guid, is_from_me, date, associated_message_guid, associated_message_type, balloon_bundle_id, payload_data) VALUES (?, 0, 0, 'X', 2, '${BALLOON}', x'00')`);
    for (let i = 0; i < 250; i++) junk.run(`J${i}`);
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.stores.cards.register("dinner", record({ status: "sending", guid: "", sentAt: 60_000 }));
    s.control.now = HOLD_MS;
    await s.tick(); // the position may now move past the tap, if nothing waits
    s.control.now = HOLD_MS * 2;
    w.start();
    await w.stop();
    await s.stores.cards.register("dinner", record());
    s.restart();
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("recognizes a tap whose payload is late, or while chat.db is being reopened", async () => {
    const s = setup();
    const url = answered(card(), { actionId: "yes" });
    const w = s.restart();
    assert.equal(await w.isTap(s.chat.tap({ url }).guid), true, "nothing open yet");
    await s.tick();
    const late = s.chat.tap({ payload: null });
    const asked = w.isTap(late.guid);
    s.chat.db.prepare("UPDATE message SET payload_data = ? WHERE ROWID = ?").run(payloads([url])[0]!, late.rowid);
    s.control.now = 200;
    await s.tick();
    assert.equal(await asked, true);
  });

  test("starts at most two turns for one tap, also across restarts", async () => {
    const s = setup();
    await s.tick();
    s.control.outcome = "failed";
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    for (let i = 0; i < 8; i++) {
      s.control.now += 10 * 60_000;
      await s.tick();
    }
    assert.equal(s.events.length, 2);
    assert.ok(s.logs.some((l) => /gave up/.test(l)));

    const c = setup(); // each turn takes the gateway down with it
    await c.tick();
    c.control.settles = false;
    c.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    for (let i = 0; i < 4; i++) {
      await c.tick();
      c.restart();
    }
    assert.equal(c.events.length, 2);
    assert.match(c.events[1]!.text, /may be a repeat/);
  });

  test("counts taps made before chat.db could first be read", async () => {
    const s = setup([record({ sentAt: T0 * 1000 })]);
    s.chat.tap({ url: answered(card(), { actionId: "no" }), at: T0 - 3600 });
    s.control.openError = "unable to open database file";
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }), at: T0 + 5 });
    s.control.openError = "";
    await s.tick();
    assert.deepEqual(s.events.map((e) => factsOf(e).action.id), ["yes"]);
  });

  test("reads past any number of waiting rows", async () => {
    const s = setup();
    await s.tick();
    s.chat.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
      INSERT INTO message (guid, is_from_me, date, associated_message_guid, associated_message_type, balloon_bundle_id, handle_id)
      SELECT 'JUNK-' || i, 0, 0, 'X', 2, '${BALLOON}', 2 FROM n`);
    const { rowid } = s.chat.tap({ url: answered(card(), { actionId: "yes" }), chat: 2 });
    for (let i = 0; i < 300; i++) s.chat.db.prepare("INSERT INTO chat_message_join VALUES (2, ?)").run(rowid);
    s.chat.db.prepare("INSERT INTO chat_message_join VALUES (1, ?)").run(rowid);
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("the read position follows ordinary messages, a minute behind", async () => {
    const s = setup();
    await s.tick();
    const { lastInsertRowid } = s.chat.db.prepare("INSERT INTO message (guid, is_from_me) VALUES ('HI', 0)").run();
    const at = async (t: number) => {
      s.control.now = t;
      await s.tick();
      return (await s.stores.position.lookup("chat.db"))!.rowid;
    };
    assert.equal(await at(HOLD_MS), 100);
    // A card row filled in after it was inserted, and after a later one was
    // read, is still seen.
    const tap = s.chat.tap({ url: answered(card(), { actionId: "yes" }), balloon: "later" });
    s.chat.tap({ url: answered(card(), { actionId: "nope" }) });
    assert.equal(await at(HOLD_MS * 2), Number(lastInsertRowid));
    s.chat.db.prepare("UPDATE message SET balloon_bundle_id = ? WHERE ROWID = ?").run(BALLOON, tap.rowid);
    await at(HOLD_MS * 2 + 1);
    assert.equal(s.events.length, 1);
  });

  test("a turn that's running is left alone when recording it fails", async () => {
    const s = setup();
    await s.tick();
    const register = s.stores.deliveries.register;
    s.stores.deliveries.register = (k, v) => (v.status === "accepted" ? Promise.reject(new Error("locked")) : register(k, v));
    s.restart();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    for (const t of [0, 5000, 600_000]) {
      s.control.now = t;
      await s.tick();
    }
    assert.equal(s.events.length, 1);
  });

  test("retries a refused delivery with growing waits, then gives up", async () => {
    const s = setup();
    await s.tick();
    s.control.accept = (n) => (n < 3 ? { ok: false, error: "busy" } : { ok: true });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    await s.tick();
    assert.equal(s.events.length, 1, "not before it's due");
    for (const t of [5000, 15_000, 60_000]) {
      s.control.now = t;
      await s.tick();
    }
    assert.equal(s.events.length, 3);

    const f = setup();
    await f.tick();
    f.control.accept = () => ({ ok: false, error: "gone" });
    f.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    for (let i = 0; i < 310; i++) {
      f.control.now += 10 * 60_000;
      await f.tick();
    }
    assert.equal(f.events.length, 300);
    assert.ok(f.logs.some((l) => /gave up .*300 refused.*gone/.test(l)));
    assert.ok(f.logs.length < 50, `${f.logs.length} lines`);
  });

  test("an unreadable chat.db is reported once and recovers", async () => {
    const s = setup();
    s.control.openError = "unable to open database file";
    await s.tick();
    await s.tick();
    assert.equal(s.logs.filter((l) => /Full Disk Access/.test(l)).length, 1);
    s.control.openError = "";
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 1);
  });

  test("logs carry no handles, chat ids or text", async () => {
    const s = setup();
    await s.tick();
    s.control.accept = () => ({ ok: false, error: "busy" });
    s.chat.tap({ url: answered(card(), { actionId: "yes", values: { note: "secret" } }) });
    s.chat.tap({ url: answered(card(), { actionId: "yes" }), chat: 2, handle: 2 });
    s.chat.tap({ url: answered(card(), { actionId: "nope" }) });
    await s.tick();
    assert.ok(s.logs.length >= 4);
    assert.ok(!/1555|chat123|secret|Dinner|;-;/.test(s.logs.join("\n")), s.logs.join("\n"));
  });
});

describe("chat.db reader", () => {
  test("agrees with cardlib.results_since", async () => {
    const chat = chatDb();
    const big = card({ expanded: Array.from({ length: 90 }, (_, i) => ({ type: "kv", key: `k${i}`, value: `v ${i * 7919}` })) });
    assert.ok(cardUrl(big).startsWith(DEFLATE));
    chat.tap({ url: answered(card(), { actionId: "yes", values: { time: "7:30" } }) });
    chat.tap({ url: answered(card(), { actionId: "no" }), type: 3, answers: "p:0/CARD-9", chat: 3, handle: 2 });
    const bigAnswer = DEFLATE + deflateRawSync(JSON.stringify({ ...big, result: { actionId: "yes", renderer: 2, at: T0 } })).toString("base64");
    chat.tap({ url: bigAnswer });
    chat.tap({ url: cardUrl(card()) }); // no answer in it: neither counts it
    chat.tap({ url: cardUrl(card()), fromMe: 1 });
    chat.db.exec("INSERT INTO message (guid, is_from_me, associated_message_guid, associated_message_type, balloon_bundle_id) VALUES ('SELF', 0, 'SELF', 3, '" + BALLOON + "')");
    const source = await openChatDb(chat.path, BALLOON);
    const ours = source.after(0, 100).filter((r) => r.answersGuid && !r.fromMe && r.card?.result).map((r) => {
      const result = (r.card?.result ?? {}) as Record<string, unknown>;
      return { rowid: r.rowid, answers_guid: r.answersGuid, sent_at: r.sentAt, card_id: r.card?.id, action_id: result.actionId ?? null, values: result.values ?? null, sender: r.sender, chat: r.chatGuid };
    });
    source.close();
    const script = "import json,sys; sys.path.insert(0,sys.argv[1]); import cardlib; print(json.dumps(list(cardlib.results_since(0,sys.argv[2]))))";
    const theirs = JSON.parse(execFileSync("python3", ["-I", "-c", script, new URL("examples/", root).pathname, chat.path], { env: { ...process.env, CLAWCARDS_BALLOON: BALLOON } }).toString())
      .map(({ value: _v, renderer: _r, ...r }: Record<string, unknown>) => r);
    assert.equal(ours.length, 3);
    assert.deepEqual(ours, theirs);
  });

  test("starts at the first message dated late enough, whatever was synced after it", async () => {
    const chat = chatDb();
    const { rowid } = chat.tap({ url: answered(card(), { actionId: "yes" }), at: T0 });
    chat.tap({ url: answered(card(), { actionId: "yes" }), at: T0 - 9_000_000 });
    const source = await openChatDb(chat.path, BALLOON);
    assert.equal(source.startFor(T0 - 60), rowid - 1);
    assert.equal(source.startFor(T0 + 60), rowid + 1);
    source.close();
  });

  test("opens the database read-only, and sees rows Messages adds later", async () => {
    const chat = chatDb();
    const source = await openChatDb(chat.path, BALLOON);
    assert.equal(source.after(100, 10).length, 0);
    chat.tap({ url: answered(card(), { actionId: "yes" }) });
    const [row] = source.after(100, 10);
    assert.equal(row!.sentAt, T0);
    source.close();
    const missing = join(dir, "missing.db");
    await assert.rejects(openChatDb(missing, BALLOON));
    assert.ok(!existsSync(missing), "a writable open would have created it");
  });
});

for (const gateway of ["current", "2026.10.4"] as const) test(`end to end on a ${gateway} gateway: send, tap, wake, update, tap again`, async () => {
  const chat = chatDb();
  const stores = new Map<string, unknown>();
  const events: Event[] = [];
  let factory: ToolFactory | undefined;
  let service: PluginService | undefined;
  let hook: Parameters<PluginApi["on"]>[1] | undefined;
  const fakeImsg = join(dir, "imsg");
  execFileSync("/bin/sh", ["-c", `printf '#!/bin/sh\\necho "{\\\\"messageGuid\\\\":\\\\"CARD-1\\\\",\\\\"sessionIdentifier\\\\":\\\\"S\\\\"}"\\n' > "${fakeImsg}" && chmod +x "${fakeImsg}"`]);
  const wakes: object[] = [];
  const open = ((o: { namespace: string }) => stores.get(o.namespace) ?? (stores.set(o.namespace, memoryStore()), stores.get(o.namespace))) as never;
  const api: PluginApi = {
    id: "clawcards",
    pluginConfig: { teamId: TEAM, imsgPath: fakeImsg, chatDbPath: chat.path, pollSeconds: 1 },
    logger: { info() {}, warn() {}, error() {} },
    registerTool: (t) => void (factory = t as ToolFactory),
    registerService: (s) => void (service = s),
    on: (_name, handler) => void (hook = handler),
    runtime: gateway === "current"
      ? {
          state: { openKeyedStoreV2: open },
          system: {
            enqueueSessionEvent: (text, options) => {
              events.push({ text, options });
              return { accepted: Promise.resolve({ ok: true }), settled: Promise.resolve({ status: "completed" }) };
            },
          },
        }
      : {
          state: { openKeyedStore: open },
          system: {
            enqueueSystemEvent: (text, options) => (events.push({ text, options }), true),
            requestHeartbeat: (o) => void wakes.push(o),
          },
        },
  };
  plugin.register(api);
  await service!.start();
  const until = async (n: number) => {
    for (let i = 0; i < 100 && events.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, n);
  };
  try {
    const tools = factory!({ agentId: "main", sessionKey: "agent:main:dm", deliveryContext: { channel: "imessage", to: OWNER } }) as AgentTool[];
    const run = async (name: string, c: object) =>
      assert.equal(((await tools.find((t) => t.name === name)!.execute("c", { card: c })).details as { ok: boolean }).ok, true);
    await run("clawcards_send", card());
    const { guid } = chat.tap({ url: answered(card(), { actionId: "yes", values: { time: "6:00" } }) });
    await until(1);
    // The channel passes the same row on as a message of placeholders.
    const other = chat.tap({ url: answered(card({ id: "not-ours" }), { actionId: "yes" }) }).guid;
    const ask = (messageId: string | undefined, content = "\uFFFD\uFFFC", channel = "imessage") => hook!({ messageId, content, channel });
    assert.deepEqual(await ask(guid), { handled: true });
    assert.equal(await ask(guid, "\uFFFC also, hi"), undefined, "real text goes through");
    assert.equal(await ask(other), undefined, "someone else's card goes through");
    const test = (id: string) => chat.tap({ url: answered(card({ id }), { actionId: "yes" }) }).guid;
    assert.deepEqual(await ask(test("phonetest-0a1b2c-3")), { handled: true }, "a tap on a phone-test card isn't for the agent");
    assert.equal(await ask(test("phonetest-0a1b2c-3"), "hi"), undefined, "real text still goes through");
    for (const id of ["phonetest-party", "my-phonetest-0a1b2c-3"]) assert.equal(await ask(test(id)), undefined, id);
    assert.equal(await ask("PHOTO"), undefined, "so does a photo");
    assert.equal(await ask(undefined), undefined);
    assert.equal(await ask(guid, "", "telegram"), undefined);
    assert.equal(events[0]!.options.sessionKey, "agent:main:dm");
    const step2 = card({ body: [{ type: "header", title: "Sure?" }] });
    await run("clawcards_update", step2);
    chat.tap({ url: answered(step2, { actionId: "no" }) });
    await until(2);
    assert.equal(factsOf(events[1]!).action.id, "no");
    const wake = { source: "hook", intent: "immediate", reason: "hook:clawcards", agentId: "main", sessionKey: "agent:main:dm", heartbeat: { target: "last" } };
    assert.deepEqual(wakes, gateway === "current" ? [] : [wake, wake]);
  } finally {
    await service!.stop!();
  }
  chat.tap({ url: answered(card(), { actionId: "no" }) });
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(events.length, 2, "nothing after stop");
});

test("a tap on a card sent to another chat starts its turn in the conversation that sent it, which can then close the card, but no other there", async () => {
  const s = setup([]);
  s.restart(true);
  let settle = (_: { status: "completed" }) => {};
  s.control.settled = new Promise((r) => (settle = r as typeof settle)) as never;
  const sent: string[] = [];
  const imsg = { sendBalloon: async (r: { target: { raw: string } }) => (sent.push(r.target.raw), { guid: "CARD-1", session: "S" }) };
  const parsed = parseConfig({ teamId: TEAM, recipients: [OWNER] });
  assert.ok(parsed.ok);
  const from = { channel: "telegram", to: "42", accountId: "default" };
  // The woken turn: no one's message started it, and it has the route its event gave.
  const run = async (name: string, params: object, ctx: ToolContext) => {
    const tools = createToolFactory({
      sleep: async () => {},
      config: parsed.config, configProblems: [], store: () => s.stores.cards, templates: () => memoryStore(), pinned: () => new Map(), reserved: () => new Set(),
      imsg: () => imsg as never, chatGuid: async () => null, logger: { info() {}, warn() {}, error() {} }, answers: () => true,
      now: () => T0 * 1000, inFlight: s.inFlight,
    })(ctx) as AgentTool[];
    return (await tools.find((t) => t.name === name)!.execute("c", params)).details as { ok: boolean; error?: string };
  };
  const ctx = { agentId: "main", sessionKey: "agent:main:main" };
  const { expanded: _, ...plain } = card({ body: [{ type: "header", title: "Dinner" }], actions: card().actions.slice(0, 2) }); // no inputs, so an outcome can close it
  const first = await run("clawcards_send", { card: plain, chat: OWNER }, { ...ctx, requesterSenderId: "42", deliveryContext: from });
  assert.equal(first.ok, true, first.error);
  const own = { ...ctx, requesterSenderId: OWNER, deliveryContext: { channel: "imessage", to: "+15550000002" } };
  assert.equal((await run("clawcards_send", { card: { ...plain, id: "own" } }, own)).ok, true);
  await s.tick();
  s.chat.tap({ url: answered(plain, { actionId: "yes" }) });
  await s.tick();
  assert.equal(s.events.length, 1);
  const route = s.events[0]!.options.deliveryContext as ToolContext["deliveryContext"];
  assert.deepEqual(route, from);
  const elsewhere = { ...ctx, deliveryContext: own.deliveryContext };
  assert.equal((await run("clawcards_update", { id: "own", void: true }, elsewhere)).ok, false, "not while a turn here may be about the answer");
  const closed = await run("clawcards_update", { id: "dinner", outcome: { label: "Booked" } }, { ...ctx, deliveryContext: route });
  assert.equal(closed.ok, true, closed.error);
  assert.deepEqual(sent, [OWNER, "+15550000002", OWNER]);
  settle({ status: "completed" });
  await s.tick();
  assert.equal(s.inFlight.size, 0);
  assert.equal((await run("clawcards_update", { id: "own", void: true }, elsewhere)).ok, true);
});

describe("clawcards_answer: whether a card was really answered", () => {
  const pinned = { template: "proposal", pinned: true as const, led: true as const };
  /** A tap on a pinned card, being told to the agent until `end` is called. */
  async function tapped(o: { version?: object; row?: Partial<SentCard>; tap?: object } = {}) {
    const base = record();
    const s = setup([storable(record({ versions: [{ ...base.versions[0]!, ...pinned, ...o.version }], ...o.row }))]);
    s.restart(true);
    let end = () => {};
    s.control.settled = new Promise((r) => (end = () => r({ status: "completed" } as never)));
    s.chat.tap({ url: answered(card(), { actionId: "yes" }), ...o.tap });
    await s.tick();
    return { ...s, ...asks(s), end };
  }
  const ctx: ToolContext = { agentId: "main", sessionKey: record().sessionKey!, inputProvenance: { kind: "internal_system", sourceTool: "plugin" } };
  function asks(s: ReturnType<typeof setup>) {
    const approvals = memoryStore<{ at: number }>();
    const said: string[] = [];
    const log = (m: string) => void said.push(m);
    const ask = async (over: Partial<ToolContext> = {}, cardId = "dinner") => {
      const tools = createToolFactory({
        config: null, configProblems: [], store: () => s.stores.cards, templates: () => memoryStore(), pinned: () => new Map(), reserved: () => new Set(),
        imsg: () => assert.fail("it sends nothing"), chatGuid: async () => null, logger: { info: log, warn: log, error: log }, answers: () => true,
        now: () => T0 * 1000, inFlight: s.inFlight, approvals: () => approvals,
      })({ ...ctx, ...over }) as AgentTool[];
      return (await tools.find((t) => t.name === "clawcards_answer")!.execute("c", { cardId })).details as Record<string, any>;
    };
    return { ask, said };
  }

  test("a real tap on a pinned card approves, once", async () => {
    const t = await tapped();
    const first = await t.ask();
    assert.equal(first.ok, true, first.error);
    assert.equal(first.approves, true, first.why);
    assert.equal(first.action.id, "yes");
    assert.equal(first.template, "proposal");
    assert.equal(first.from, OWNER);
    const again = await t.ask();
    assert.equal(again.ok, true);
    assert.equal(again.approves, false);
    assert.match(again.why, /already used once/);
    t.end();
    await t.tick();
    assert.equal((await t.ask()).ok, false, "nor once its turn has ended");
  });

  test("two calls at once approve once", async () => {
    const t = await tapped();
    const both = await Promise.all([t.ask(), t.ask()]);
    assert.deepEqual(both.map((r) => r.approves).sort(), [false, true]);
  });

  test("a message that only looks like one is no answer", async () => {
    const s = setup();
    s.restart(true);
    const { ask, said } = asks(s);
    await s.tick();
    const none = await ask();
    assert.equal(none.ok, false);
    assert.equal(none.approves, undefined);
    assert.equal((await ask({}, "nothing-here")).error, none.error, "the same for a card that was never sent");
    assert.equal(said.length, 2);
  });

  test("nor is a real one, asked about from anywhere but the turn that tells of it", async () => {
    const t = await tapped();
    for (const over of [
      { requesterSenderId: OWNER }, { requesterSenderId: "+15550000009" }, { inputProvenance: { kind: "inter_session" } }, { inputProvenance: { kind: "external_user" } },
      { inputProvenance: { kind: "internal_system", sourceTool: "exec" } },
      { sessionKey: "agent:main:other" }, { agentId: "family" }, { agentId: undefined },
    ] as Partial<ToolContext>[]) {
      assert.equal((await t.ask(over)).ok, false, JSON.stringify(over));
    }
    assert.equal((await t.ask()).approves, true, "and asking there didn't use it up");
  });

  test("what makes a real answer approve nothing, each with its reason", async () => {
    const cases: [string, Parameters<typeof tapped>[0], RegExp, Partial<ToolContext>?][] = [
      ["not pinned", { version: { pinned: undefined } }, /pinned template/],
      ["no full text before it", { version: { led: undefined } }, /says in full/],
      ["a gateway that doesn't say what started the turn", {}, /doesn't say what started/, { inputProvenance: undefined }],
      ["nor one that doesn't say which part of it did", {}, /doesn't say what started/, { inputProvenance: { kind: "internal_system" } }],
    ];
    for (const [name, o, why, over] of cases) {
      const t = await tapped(o);
      const r = await t.ask(over);
      assert.equal(r.ok, true, name);
      assert.equal(r.approves, false, name);
      assert.match(r.why, why, name);
      assert.equal(r.problem, undefined, `${name}: still an answer`);
    }
    const voided = await tapped({ row: { voided: true } });
    const r = await voided.ask();
    assert.equal(r.approves, false);
    assert.match(r.problem, /replaced or withdrawn/);
  });

  test("nor does one whose card changed, was voided or was closed since the tap", async () => {
    for (const change of [
      (c: SentCard) => ({ ...c, voided: true as const }),
      (c: SentCard) => ({ ...c, versions: [...c.versions, { ...c.versions[0]!, n: 1, print: "other" }] }),
      (c: SentCard) => ({ ...c, versions: [{ ...c.versions[0]!, closed: true as const }] }),
    ]) {
      for (const version of [{}, { pinned: undefined }]) {
        const t = await tapped({ version });
        await t.stores.cards.register("dinner", storable(change((await t.stores.cards.lookup("dinner"))!)));
        const r = await t.ask();
        assert.equal(r.approves, false);
        assert.match(r.problem, /changed or been closed/, "for a pick too");
      }
    }
  });

  test("nor does one told again, and it says so for any card", async () => {
    const t = await tapped();
    for (const [claim, now] of [...t.inFlight]) t.inFlight.set(claim, { ...now, repeat: true });
    const r = await t.ask();
    assert.equal(r.ok, true);
    assert.equal(r.approves, false);
    assert.match(r.problem, /may be a repeat/);
  });

  test("an answer recorded by an older version of the plugin isn't vouched for", async () => {
    const t = await tapped();
    for (const [claim, now] of [...t.inFlight]) t.inFlight.set(claim, { ...now, delivery: { ...now.delivery, facts: undefined } });
    assert.equal((await t.ask()).ok, false);
  });

  test("a turn that failed is told again as a repeat, which the tool knows", async () => {
    const base = record();
    const s = setup([record({ versions: [{ ...base.versions[0]!, ...pinned }] })]);
    s.restart(true);
    s.control.outcome = "failed";
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    await s.tick();
    assert.equal(s.events.length, 1);
    s.control.settled = new Promise(() => {});
    s.control.now += 6 * 60_000;
    await s.tick();
    assert.equal(s.events.length, 2);
    const r = await asks(s).ask();
    assert.equal(r.approves, false);
    assert.match(r.problem, /may be a repeat/);
  });

  test("the event tells the agent to ask", async () => {
    const t = await tapped();
    assert.match(t.events[0]!.text, /call clawcards_answer with cardId "dinner"/);
  });
});

describe("end to end: a queued card imsg can't send starts a turn that says so", () => {
  const sessionKey = "agent:main:dm";
  /** One gateway: its stores outlive the plugin's registrations, as a config change makes a new one. */
  function gateway() {
    const chat = chatDb();
    const stores = new Map<string, ReturnType<typeof memoryStore>>();
    const events: Event[] = [];
    const brokenImsg = join(dir, "imsg-broken");
    execFileSync("/bin/sh", ["-c", `printf '#!/bin/sh\\necho "error: bridge not running; run imsg launch" >&2\\nexit 1\\n' > "${brokenImsg}" && chmod +x "${brokenImsg}"`]);
    const register = () => {
      let factory: ToolFactory | undefined;
      let service: PluginService | undefined;
      const hooks: Record<string, (event: object, ctx: object) => unknown> = {};
      plugin.register({
        id: "clawcards",
        pluginConfig: { teamId: TEAM, imsgPath: brokenImsg, chatDbPath: chat.path, pollSeconds: 1 },
        logger: { info() {}, warn() {}, error() {} },
        registerTool: (t) => void (factory = t as ToolFactory),
        registerService: (s) => void (service = s),
        on: ((name: string, handler: never) => void (hooks[name] = handler)) as PluginApi["on"],
        runtime: {
          state: { openKeyedStoreV2: ((o: { namespace: string }) => stores.get(o.namespace) ?? (stores.set(o.namespace, memoryStore()), stores.get(o.namespace))) as never },
          system: {
            enqueueSessionEvent: (text, options) => {
              events.push({ text, options });
              return { accepted: Promise.resolve({ ok: true }), settled: Promise.resolve({ status: "completed" }) };
            },
          },
        },
      });
      return { factory: factory!, service: service!, hooks };
    };
    return { stores, events, register };
  }
  /** The agent queues a card, and its reply is delivered: 3 s later the card fails. */
  async function replyWithCard({ factory, hooks }: ReturnType<ReturnType<typeof gateway>["register"]>, runId: string) {
    const tools = factory({ agentId: "main", sessionKey, requesterSenderId: OWNER, deliveryContext: { channel: "imessage", to: OWNER } }) as AgentTool[];
    hooks.before_tool_call!({ toolName: "clawcards_send", runId, toolCallId: "c" }, { sessionKey });
    const sent = await tools.find((t) => t.name === "clawcards_send")!.execute("c", { card: card() });
    assert.equal((sent.details as { queued?: boolean }).queued, true);
    hooks.reply_payload_sending!({ kind: "final", payload: { text: "Dinner on Friday?" }, sessionKey, runId }, {});
    hooks.message_sent!({ success: true, content: "Dinner on Friday?", sessionKey }, {});
  }
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 50));
  };
  const check = (events: Event[]) => {
    assert.equal(events.length, 1);
    assert.match(events[0]!.text, /run imsg launch/);
    assert.deepEqual(events[0]!.options, { agentId: "main", sessionKey, createIfMissing: true, deliveryContext: { channel: "imessage", to: OWNER } });
  };

  test("told by the watcher that's running, though a config change registered the plugin again meanwhile", async () => {
    const g = gateway();
    const first = g.register();
    await first.service.start();
    await replyWithCard(first, "R");
    await first.service.stop!();
    const second = g.register();
    await second.service.start();
    try {
      await until(() => g.events.length > 0);
      check(g.events);
    } finally {
      await second.service.stop!();
    }
  });

  test("with none running then, the next start tells it", async () => {
    const g = gateway();
    const first = g.register();
    await first.service.start();
    await replyWithCard(first, "S");
    await first.service.stop!();
    await until(async () => ((await g.stores.get("answers")?.entries()) ?? []).length > 0);
    assert.equal(g.events.length, 0);
    const second = g.register();
    await second.service.start();
    try {
      await until(() => g.events.length > 0);
      check(g.events);
    } finally {
      await second.service.stop!();
    }
  });
});

describe("an answer nothing came of, on a gateway that can't say how a turn went", () => {
  const reminder = /reminder, and may be a repeat/;
  /** A tap, told to the agent, whose ten minutes end when `end` is called. */
  async function tapped(rec = record(), url = answered(card(), { actionId: "yes" })) {
    const s = setup([rec]);
    let end = () => {};
    s.control.settled = new Promise((r) => (end = () => r({ status: "unknown" })));
    await s.tick();
    s.chat.tap({ url });
    await s.tick();
    assert.equal(s.events.length, 1);
    return { ...s, end };
  }

  test("the turn crashed and the card is as it was: the agent is reminded, once", async () => {
    const s = await tapped();
    await s.tick();
    assert.equal(s.events.length, 1, "not before the ten minutes are up");
    s.end();
    await s.tick();
    await s.tick();
    assert.equal(s.events.length, 2);
    assert.match(s.events[1]!.text, reminder);
    assert.match(s.events[1]!.text, /asked them something and they haven't replied, end this turn with exactly NO_REPLY/);
    assert.deepEqual(factsOf(s.events[1]!), factsOf(s.events[0]!));
    assert.deepEqual(s.events[1]!.options, s.events[0]!.options);
    for (let i = 0; i < 3; i++) await s.tick();
    assert.equal(s.events.length, 2, "never a third time");
    const [{ value }] = await s.stores.deliveries.entries() as [{ value: Delivery }];
    assert.equal(value.status, "delivered");
    assert.ok(s.logs.some((l) => /nothing has happened to card dinner since it was answered.*reminding/.test(l)));
    assert.ok(s.logs.some((l) => /card dinner is still as it was .* telling the agent 2 times/.test(l)));
  });

  test("anything done to the card since says it was handled", async () => {
    for (const [what, change] of Object.entries({
      "closed or updated": { updates: 1, nextVersion: 2 },
      "an update that didn't reach it": { nextVersion: 2 },
      voided: { voided: true as const },
    })) {
      const s = await tapped();
      await s.stores.cards.register("dinner", { ...(await s.stores.cards.lookup("dinner"))!, ...change });
      s.end();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.equal(s.events.length, 1, what);
    }
  });

  test("no reminder about a card that's gone, can't be updated, or that the agent was told to ask about", async () => {
    const gone = await tapped();
    await gone.stores.cards.delete("dinner");
    const fixed = await tapped(record({ session: "" }));
    const unsure = await tapped(record({ versions: [cardVersion(card(), 1)], nextVersion: 2 }), answered(card({ footer: "unknown to us" }), { actionId: "yes" }));
    assert.match(unsure.events[0]!.text, /not certain/);
    const second = cardVersion(card({ footer: "changed since" }), 1);
    const earlier = await tapped(record({ versions: [cardVersion(card(), 0), second], nextVersion: 2, updates: 1 }));
    assert.match(earlier.events[0]!.text, /tapped an earlier version/);
    for (const s of [gone, fixed, unsure, earlier]) {
      s.end();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.equal(s.events.length, 1);
    }
  });

  test("a tap that came too late, or on a void card, is worth a reminder too", async () => {
    const late = await tapped(record({ versions: [cardVersion(card({ exp: T0 - 1 }), 0)] }), answered(card({ exp: T0 - 1 }), { actionId: "yes" }));
    assert.match(late.events[0]!.text, /too late/);
    const voided = await tapped(record({ voided: true }));
    for (const s of [late, voided]) {
      s.end();
      for (let i = 0; i < 3; i++) await s.tick();
      assert.equal(s.events.length, 2);
      assert.match(s.events[1]!.text, reminder);
    }
  });

  test("a gateway that does say how it went is believed", async () => {
    const s = setup();
    await s.tick();
    s.chat.tap({ url: answered(card(), { actionId: "yes" }) });
    for (let i = 0; i < 4; i++) await s.tick();
    assert.equal(s.events.length, 1, "completed: the agent chose to leave the card");
  });

  test("a restart just before the reminder doesn't lose it, or tell the agent a third time", async () => {
    const s = await tapped();
    const [{ key, value }] = await s.stores.deliveries.entries() as [{ key: string; value: Delivery }];
    await s.stores.deliveries.register(key, { ...value, status: "pending", reminder: true });
    s.restart();
    s.control.settled = undefined;
    s.control.outcome = "unknown";
    for (let i = 0; i < 4; i++) await s.tick();
    assert.equal(s.events.length, 2);
    assert.match(s.events[1]!.text, reminder);
  });
});

describe("older gateways", () => {
  const options = { agentId: "main", sessionKey: "agent:main:dm", deliveryContext: { channel: "imessage", to: OWNER } };

  test("queue the answer for its session, then ask for a run; it stays open for ten minutes", async () => {
    const calls: unknown[] = [];
    let wake = () => {};
    const events = sessionEvents(
      { enqueueSystemEvent: (text, o) => (calls.push([text, o]), true), requestHeartbeat: (o) => void calls.push(o.sessionKey) },
      (ms) => (assert.equal(ms, 600_000), new Promise((r) => (wake = r))),
    )!;
    const receipt = events.enqueueSessionEvent("hi", options);
    assert.deepEqual(calls, [["hi", { ...options, contextKey: "clawcards:answer" }], "agent:main:dm"]);
    assert.deepEqual(await receipt.accepted, { ok: true });
    let done = false;
    void receipt.settled.then(() => (done = true));
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
    wake();
    assert.deepEqual(await receipt.settled, { status: "unknown" }, "it never hears how the turn went");
  });

  test("an answer that isn't queued is refused, and nothing is woken", async () => {
    const events = sessionEvents({ enqueueSystemEvent: () => false, requestHeartbeat: () => assert.fail("woken") })!;
    const { accepted } = events.enqueueSessionEvent("hi", options);
    assert.equal((await accepted).ok, false);
  });

  test("the newer calls win, and a gateway with neither is named as too old", () => {
    const newer = (() => assert.fail("not called")) as never;
    assert.equal(sessionEvents({ enqueueSessionEvent: newer, enqueueSystemEvent: newer, requestHeartbeat: newer })!.enqueueSessionEvent, newer);
    assert.equal(sessionEvents({ enqueueSystemEvent: newer }), null);
    const v1 = memoryStore();
    const v2 = memoryStore();
    const o = { namespace: "n", maxEntries: 1 };
    assert.equal(openStore({ openKeyedStore: (() => v1) as never, openKeyedStoreV2: (() => v2) as never }, o), v2);
    assert.equal(openStore({ openKeyedStore: (() => v1) as never }, o), v1);
    assert.throws(() => openStore({}, o), /needs 2026\.10\.4/);
  });
});
