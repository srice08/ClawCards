// The plugin end to end, against a fake gateway API and a fake `imsg`
// executable (so execFile, the argument list and the temp URL file are real).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { decodeCardUrl } from "../src/card.ts";
import { configSchema, parseConfig } from "../src/config.ts";
import type { AgentTool, PluginApi, ToolContext, ToolFactory } from "../src/host.ts";
import { balloonArgs, createImsg, parseSendOutput } from "../src/imsg.ts";
import plugin from "../src/index.ts";
import { cardVersion } from "../src/answers.ts";
import { keepVersions, memoryStore, type SentCard } from "../src/store.ts";
import { parseChatTarget } from "../src/targets.ts";
import { TOOL_NAMES } from "../src/tools.ts";
import { createHash } from "node:crypto";
import { approval, unpinned } from "./template-fixture.ts";
import { mkdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const TEAM = "ABCDE12345";
const BALLOON = `com.apple.messages.MSMessageExtensionBalloonPlugin:${TEAM}:com.quietnebula.clawcards.messages`;
const exampleCard = () => JSON.parse(readFileSync(new URL("examples/cards/dinner-pick.json", root), "utf8"));

// A fake imsg: logs each call (argv and the URL file's contents) and answers
// like `imsg send-balloon --json`. FAKE_IMSG_FAIL makes it fail.
const dir = mkdtempSync(join(tmpdir(), "clawcards-test-"));
const fakeImsg = join(dir, "imsg");
const log = join(dir, "calls.jsonl");
writeFileSync(
  fakeImsg,
  `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const urlFile = argv[argv.indexOf("--url-file") + 1];
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, url: fs.readFileSync(urlFile, "utf8") }) + "\\n");
if (process.env.FAKE_IMSG_FAIL) { console.error("error: bridge not running; run imsg launch"); process.exit(1); }
const n = fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length;
const mode = process.env.FAKE_IMSG_MODE;
console.log("connecting…");
if (mode === "noguid") console.log(JSON.stringify({ ok: true }));
else if (mode === "errorjson") console.log(JSON.stringify({ ok: false, error: { message: "chat not found" } }));
else if (mode === "pretty") console.log(JSON.stringify({ messageGuid: "GUID-" + n, sessionIdentifier: "SESSION-" + n }, null, 2) + "\\ndone");
else console.log(JSON.stringify({ messageGuid: "GUID-" + n, sessionIdentifier: "SESSION-" + n }));
`,
);
chmodSync(fakeImsg, 0o755);
const calls = (): { argv: string[]; url: string }[] =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const resetCalls = () => writeFileSync(log, "");
const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];
async function withMode<T>(mode: string, work: () => Promise<T>): Promise<T> {
  process.env.FAKE_IMSG_MODE = mode;
  try {
    return await work();
  } finally {
    delete process.env.FAKE_IMSG_MODE;
  }
}

/** Register the plugin against a fake API; returns a way to get tools for a context. */
function load(config: Record<string, unknown> | undefined, system: object = { enqueueSessionEvent() {} }) {
  let factory: ToolFactory | undefined;
  let names: string[] | undefined;
  const warnings: string[] = [];
  const errors: string[] = [];
  const services: string[] = [];
  const base = memoryStore();
  const faults = { register: false };
  const others: Record<string, ReturnType<typeof memoryStore>> = {};
  const store: typeof base = {
    ...base,
    register: (k, v, o) => {
      if (faults.register && (v as { status?: string }).status === "sent") throw new Error("disk full");
      return base.register(k, v, o);
    },
  };
  const api: PluginApi = {
    id: "clawcards",
    pluginConfig: config,
    logger: { info() {}, warn: (m) => warnings.push(m), error: (m) => errors.push(m) },
    registerTool(tool, opts) {
      factory = tool as ToolFactory;
      names = opts?.names;
    },
    registerService: (s) => services.push(s.id),
    on() {},
    runtime: {
      state: {
        openKeyedStoreV2: ((o: { namespace: string }) =>
          o.namespace === "sent-cards" ? store : (others[o.namespace] ??= memoryStore())) as never,
      },
      system: system as never,
    },
  };
  plugin.register(api);
  assert.ok(factory);
  const tools = (ctx: ToolContext) => {
    const list = factory!(ctx) as AgentTool[];
    return Object.fromEntries(list.map((t) => [t.name, t])) as Record<(typeof TOOL_NAMES)[number], AgentTool>;
  };
  return { tools, names, services, warnings, errors, store, faults, others };
}

const inIMessage = (to = "+1 (555) 000-0001", agentId = "main"): ToolContext => ({
  agentId,
  sessionKey: `agent:${agentId}:imessage:dm`,
  deliveryContext: { channel: "imessage", to },
});
const call = async (tool: AgentTool, params: unknown) => (await tool.execute("call-1", params)).details as Record<string, unknown>;
const configured = { teamId: TEAM, imsgPath: fakeImsg };

describe("manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("openclaw.plugin.json", root), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

  test("matches the code", () => {
    assert.equal(manifest.id, plugin.id);
    assert.deepEqual(manifest.configSchema, configSchema);
    assert.deepEqual(manifest.contracts.tools, [...TOOL_NAMES]);
  });

  test("registers exactly the tools the manifest declares", () => {
    const { names, tools } = load(configured);
    assert.deepEqual(names, [...TOOL_NAMES]);
    assert.deepEqual(Object.keys(tools(inIMessage())).sort(), [...TOOL_NAMES].sort());
  });

  test("reads answers only when configured, starting with the gateway", () => {
    assert.deepEqual(load(configured).services, ["clawcards-answers"]);
    assert.deepEqual(load({}).services, []);
    const old = load(configured, {});
    assert.deepEqual(old.services, []);
    assert.match(old.errors[0]!, /can't wake an agent/);
    assert.equal(manifest.activation.onStartup, true);
    assert.deepEqual(manifest.skills, ["./skills"], "ships the card-writing skill");
  });

  test("package.json points the gateway at the entry, source and built", () => {
    assert.deepEqual(pkg.openclaw.extensions, ["./src/index.ts"]);
    assert.deepEqual(pkg.openclaw.runtimeExtensions, ["./dist/index.js"]);
    for (const f of ["dist", "schema", "renderer.json", "openclaw.plugin.json", "skills"]) assert.ok(pkg.files.includes(f), f);
  });
});

describe("config", () => {
  test("builds the balloon id from the team id, with defaults", () => {
    assert.deepEqual(parseConfig({ teamId: TEAM }), {
      ok: true,
      config: {
        balloonId: BALLOON, imsgPath: "imsg", recipients: [], sendTimeoutMs: 30000,
        owners: [], chatDbPath: join(homedir(), "Library/Messages/chat.db"), pollMs: 2000, pinnedTemplates: [],
      },
    });
  });

  test("says what to set when something is missing or wrong", () => {
    const missing = parseConfig(undefined);
    assert.ok(!missing.ok && /teamId/.test(missing.problems[0]!));
    const bad = parseConfig({ teamId: "abc", recipients: "me", sendTimeoutSeconds: 1, balloonId: "" });
    assert.ok(!bad.ok);
    assert.equal(bad.problems.length, 3);
    const badAnswers = parseConfig({ teamId: TEAM, owners: ["iMessage;-;+15550000001"], pollSeconds: 0 });
    assert.ok(!badAnswers.ok && badAnswers.problems.length === 2);
    const noCountry = parseConfig({ teamId: TEAM, owners: ["(555) 000-0001"], recipients: ["5550000002"] });
    assert.ok(!noCountry.ok && noCountry.problems.length === 2 && noCountry.problems.every((p) => /country code/.test(p)));
    assert.ok(parseConfig({ teamId: TEAM, owners: ["+1 (555) 000-0001", "Pat@Example.com"] }).ok);
    const badRecipient = parseConfig({ teamId: TEAM, recipients: ["+15550000001", "chat_id:abc"] });
    assert.ok(!badRecipient.ok && /"chat_id:abc" isn't a chat target/.test(badRecipient.problems[0]!));
    const wrongBalloon = parseConfig({ balloonId: "com.example:thing" });
    assert.ok(!wrongBalloon.ok && /must start with/.test(wrongBalloon.problems[0]!));
  });
});

describe("chat targets", () => {
  test("map to imsg arguments", () => {
    assert.deepEqual(parseChatTarget("chat_id:42")!.args, ["--chat-id", "42"]);
    assert.deepEqual(parseChatTarget("chat_guid:any;+;chat123")!.args, ["--chat", "any;+;chat123"]);
    assert.deepEqual(parseChatTarget("imessage:+1 (555) 000-0001")!.args, ["--chat", "+15550000001"]);
    assert.deepEqual(parseChatTarget("Pat@Example.com")!.args, ["--chat", "pat@example.com"]);
    assert.deepEqual(parseChatTarget("imessage:chat_id:42")!.args, ["--chat-id", "42"]);
    assert.deepEqual(parseChatTarget("any:chat_guid:any;+;chat123")!.args, ["--chat", "any;+;chat123"]);
    assert.deepEqual(parseChatTarget("chat123456")!.args, ["--chat", "chat123456"]);
    assert.equal(parseChatTarget("chat_id:abc"), null);
    assert.equal(parseChatTarget("  "), null);
  });

  test("name the same DM the same way, whatever the service prefix or formatting", () => {
    const key = (s: string) => parseChatTarget(s)!.key;
    const same = ["+15550000001", "imessage:+1 555-000-0001", "iMessage;-;+15550000001", "any;-;+15550000001", "chat_guid:SMS;-;+15550000001", "chat_identifier:+15550000001"];
    for (const s of same) assert.equal(key(s), "dm:+15550000001", s);
    assert.notEqual(key("any;+;chat123"), key("+15550000001"));
    assert.equal(key("any;+;chat123"), key("chat_guid:iMessage;+;chat123"));
    // A group named by guid, identifier or bare id, in any case, is one chat.
    for (const s of ["any;+;chatABC123", "chat_identifier:chatabc123", "chatABC123", "imessage:chat_identifier:CHATabc123"]) {
      assert.equal(key(s), "group:chatabc123", s);
    }
    assert.equal(key("imessage:chat_id:42"), key("chat_id:42"));
  });
});

describe("imsg", () => {
  test("argument list for a send and an update", () => {
    const target = parseChatTarget("+15550000001")!;
    const send = balloonArgs({ target, balloonId: BALLOON, url: "data:,x", summary: "Dinner?" }, "/tmp/u");
    assert.deepEqual(send, [
      "send-balloon", "--json", "--chat", "+15550000001", "--balloon-id", BALLOON, "--url-file", "/tmp/u",
      "--app-name", "ClawCards", "--summary", "Dinner?",
    ]);
    const update = balloonArgs({ target, balloonId: BALLOON, url: "u", summary: "s", session: "S", replaceGuid: "G" }, "/f");
    assert.deepEqual(update.slice(-4), ["--session", "S", "--replace", "G"]);
    assert.throws(() => balloonArgs({ target, balloonId: BALLOON, url: "u", summary: "s", session: "S" }, "/f"));
  });

  test("reads the JSON result line", () => {
    assert.deepEqual(parseSendOutput('log line\n{"messageGuid":"G","sessionIdentifier":"S"}\n'), { guid: "G", session: "S" });
    assert.deepEqual(parseSendOutput('{"ok":true,"guid":"G"}'), { guid: "G", session: "" });
    assert.deepEqual(parseSendOutput('{\n  "messageGuid": "G",\n  "sessionIdentifier": "S"\n}\n'), { guid: "G", session: "S" });
    assert.deepEqual(parseSendOutput('{"messageGuid":"G"}\ntrailing log'), { guid: "G", session: "" });
    const uncertain = (out: string) => (e: unknown) => (e as { uncertain: boolean }).uncertain === true;
    assert.throws(() => parseSendOutput("balloon: sent"), uncertain("no json"));
    assert.throws(() => parseSendOutput('{"ok":true}'), uncertain("no guid"));
    assert.throws(() => parseSendOutput('{"ok":false,"error":{"message":"chat not found"}}'), (e: unknown) =>
      (e as { uncertain: boolean; message: string }).uncertain === false && /chat not found/.test((e as Error).message));
  });

  test("says how to fix a missing binary or a failed send", async () => {
    const target = parseChatTarget("+15550000001")!;
    const req = { target, balloonId: BALLOON, url: "data:,x", summary: "s" };
    await assert.rejects(createImsg({ path: join(dir, "nope"), timeoutMs: 5000 }).sendBalloon(req), /imsg not found .*0\.22\.0/);
    process.env.FAKE_IMSG_FAIL = "1";
    try {
      await assert.rejects(createImsg({ path: fakeImsg, timeoutMs: 5000 }).sendBalloon(req), /bridge not running; run imsg launch/);
    } finally {
      delete process.env.FAKE_IMSG_FAIL;
    }
  });
});

describe("clawcards_validate", () => {
  test("reports the packed size of a good card", async () => {
    const d = await call(load(undefined).tools({}).clawcards_validate, { card: exampleCard() });
    assert.equal(d.ok, true);
    assert.ok((d.bytes as number) > 100 && d.limit === 7168);
  });

  test("lists every problem with its path, even when the plugin isn't configured", async () => {
    const card = { ...exampleCard(), tint: "blue", extra: 1 };
    const r = await load(undefined).tools({}).clawcards_validate.execute("c", { card });
    assert.equal((r.details as { ok: boolean }).ok, false);
    assert.match(r.content[0]!.text, /2 problems:\n- card\.tint: "blue" does not match/);
    assert.match(r.content[0]!.text, /card: unknown field 'extra'/);
  });

  test("refuses a card too big to send, saying what to do", async () => {
    const card = { ...exampleCard(), minRenderer: 1, body: [{ type: "text", text: "x".repeat(6000) }] };
    const d = await call(load(undefined).tools({}).clawcards_validate, { card });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /card URL is \d+ bytes.*Move detail into "expanded"/);
  });
});

describe("clawcards_send", () => {
  test("sends to the iMessage conversation the agent is in and records the card", async () => {
    resetCalls();
    const { tools, store } = load(configured);
    const card = exampleCard();
    const d = await call(tools(inIMessage()).clawcards_send, { card });
    assert.deepEqual(d, { ok: true, cardId: card.id, guid: "GUID-1", updatable: true });
    const [c] = calls();
    assert.equal(flag(c!.argv, "--chat"), "+15550000001");
    assert.equal(flag(c!.argv, "--balloon-id"), BALLOON);
    assert.equal(flag(c!.argv, "--summary"), card.summary);
    assert.deepEqual(decodeCardUrl(c!.url), card);
    assert.ok(!existsSync(flag(c!.argv, "--url-file")!), "the temp URL file is removed");
    const saved = await store.lookup(card.id);
    assert.deepEqual(
      { ...(saved as object), sentAt: 0, updatedAt: 0, versions: 1 },
      {
        cardId: card.id, status: "sent", chat: "+1 (555) 000-0001", chatKey: "dm:+15550000001", guid: "GUID-1",
        session: "SESSION-1", summary: card.summary, agentId: "main", sessionKey: "agent:main:imessage:dm",
        deliveryContext: { channel: "imessage", to: "+1 (555) 000-0001" },
        versions: 1, nextVersion: 1, sentAt: 0, updatedAt: 0, updates: 0,
      },
    );
  });

  test("refuses a second card with the same id, pointing at update", async () => {
    resetCalls();
    const { tools } = load(configured);
    await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /already sent.*clawcards_update/);
    assert.equal(calls().length, 1);
  });

  test("sends a racing duplicate only once", async () => {
    resetCalls();
    const { tools } = load(configured);
    const results = await Promise.all([1, 2, 3].map(() => call(tools(inIMessage()).clawcards_send, { card: exampleCard() })));
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(calls().length, 1);
  });

  test("sends only to the current conversation or a configured recipient", async () => {
    resetCalls();
    const { tools } = load({ ...configured, owners: ["+15550000001"], recipients: ["imessage:+15550000002", "chat_guid:any;+;chat123"] });
    const t = tools(inIMessage());
    const other = await call(t.clawcards_send, { card: { ...exampleCard(), id: "a" }, chat: "+15550000003" });
    assert.equal(other.ok, false);
    assert.match(String(other.error), /neither.*recipients/);
    assert.equal((await call(t.clawcards_send, { card: { ...exampleCard(), id: "b" }, chat: "iMessage;-;+1 555 000 0002" })).ok, true);
    assert.equal((await call(t.clawcards_send, { card: { ...exampleCard(), id: "c" }, chat: "chat_guid:iMessage;+;chat123" })).ok, true);
    assert.equal((await call(t.clawcards_send, { card: { ...exampleCard(), id: "d" }, chat: "any;-;+15550000001" })).ok, true, "the current chat by another name");
    assert.deepEqual(calls().map((c) => flag(c.argv, "--chat")), ["iMessage;-;+15550000002", "iMessage;+;chat123", "any;-;+15550000001"]);
  });

  test("refuses a chat that isn't a string instead of falling back to the current one", async () => {
    resetCalls();
    const { tools } = load(configured);
    const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard(), chat: 15550000002 });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /must be a chat target string/);
    assert.equal(calls().length, 0);
  });

  test("keeps the id when the send may have gone through, so a retry can't duplicate it", async () => {
    resetCalls();
    const { tools, store } = load(configured);
    const first = await withMode("noguid", () => call(tools(inIMessage()).clawcards_send, { card: exampleCard() }));
    assert.equal(first.ok, false);
    assert.equal(first.maybeSent, true);
    assert.match(String(first.error), /Don't send it again.*new id/);
    assert.equal((await store.lookup(exampleCard().id) as { status: string }).status, "unknown");
    const retry = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    assert.match(String(retry.error), /may already have arrived/);
    const update = await call(tools(inIMessage()).clawcards_update, { card: exampleCard() });
    assert.match(String(update.error), /didn't confirm/);
    assert.equal(calls().length, 1);
  });

  test("frees the id when imsg reports a definite failure", async () => {
    resetCalls();
    const { tools } = load(configured);
    const d = await withMode("errorjson", () => call(tools(inIMessage()).clawcards_send, { card: exampleCard() }));
    assert.match(String(d.error), /chat not found/);
    assert.equal((await call(tools(inIMessage()).clawcards_send, { card: exampleCard() })).ok, true);
  });

  test("reads imsg's result when it's pretty-printed", async () => {
    const { tools } = load(configured);
    const d = await withMode("pretty", () => call(tools(inIMessage()).clawcards_send, { card: exampleCard() }));
    assert.equal(d.ok, true);
  });

  test("says so when a sent card can't be recorded, instead of inviting a resend", async () => {
    const { tools, faults, errors } = load(configured);
    faults.register = true;
    const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    assert.equal(d.ok, true);
    assert.equal(d.updatable, false);
    assert.match(errors[0]!, /sent but couldn't be recorded: disk full/);
  });

  test("refuses buttons in a group when no one could answer them", async () => {
    const group = inIMessage("chat_guid:any;+;chat123");
    const noOwners = await call(load(configured).tools(group).clawcards_send, { card: exampleCard() });
    assert.match(String(noOwners.error), /only the plugin's owners can answer/);
    assert.equal((await call(load({ ...configured, owners: ["+15550000001"] }).tools(group).clawcards_send, { card: exampleCard() })).ok, true);
    const plain = { ...exampleCard(), actions: [], body: exampleCard().body.map(({ action: _, ...n }: Record<string, unknown>) => n) };
    const t = load(configured).tools(group);
    assert.equal((await call(t.clawcards_send, { card: plain })).ok, true);
    assert.match(String((await call(t.clawcards_update, { card: exampleCard() })).error), /only the plugin's owners can answer/);
    const byRowid = await load(configured).tools(inIMessage("chat_id:42")).clawcards_send.execute("c", { card: exampleCard() });
    assert.match(byRowid.content[0]!.text, /If this is a group chat/);
  });

  test("needs a chat when the conversation isn't iMessage", async () => {
    const { tools } = load(configured);
    const d = await call(tools({ agentId: "main", deliveryContext: { channel: "telegram", to: "123" } }).clawcards_send, { card: exampleCard() });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /isn't iMessage/);
  });

  test("explains the missing config instead of sending", async () => {
    resetCalls();
    const { tools, warnings } = load({});
    const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /isn't configured yet.*teamId/);
    assert.match(warnings[0]!, /not configured/);
    assert.equal(calls().length, 0);
  });

  test("frees the id when imsg fails, so the agent can retry", async () => {
    resetCalls();
    const { tools } = load(configured);
    process.env.FAKE_IMSG_FAIL = "1";
    try {
      const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
      assert.match(String(d.error), /run imsg launch/);
    } finally {
      delete process.env.FAKE_IMSG_FAIL;
    }
    assert.equal((await call(tools(inIMessage()).clawcards_send, { card: exampleCard() })).ok, true);
  });
});

describe("clawcards_update", () => {
  test("replaces the card in its session, pointing at the original", async () => {
    resetCalls();
    const { tools, store } = load(configured);
    const card = exampleCard();
    await call(tools(inIMessage()).clawcards_send, { card });
    // Closed after an answer: no buttons, so rows no longer name actions.
    const done = { ...card, actions: [], body: card.body.map(({ action: _, ...node }: Record<string, unknown>) => node) };
    const d = await call(tools(inIMessage()).clawcards_update, { card: done });
    assert.deepEqual(d, { ok: true, cardId: card.id, updates: 1 });
    const [, c] = calls();
    assert.equal(flag(c!.argv, "--session"), "SESSION-1");
    assert.equal(flag(c!.argv, "--replace"), "GUID-1");
    assert.equal(flag(c!.argv, "--chat"), "+15550000001");
    assert.deepEqual(decodeCardUrl(c!.url), done);
    // A second update still points at the original card.
    await call(tools(inIMessage()).clawcards_update, { card: done });
    assert.equal(flag(calls()[2]!.argv, "--replace"), "GUID-1");
    assert.equal((await store.lookup(card.id) as { updates: number }).updates, 2);
  });

  test("numbers each version once, whatever happens to its send", async () => {
    const { tools, store } = load(configured);
    const t = tools(inIMessage());
    const titled = (footer: string) => ({ ...exampleCard(), footer });
    const numbers = async () => ((await store.lookup(exampleCard().id)) as SentCard).versions.map((v) => v.n);
    await call(t.clawcards_send, { card: exampleCard() });
    await withMode("errorjson", () => call(t.clawcards_update, { card: titled("a") }));
    assert.deepEqual(await numbers(), [0], "a definite failure leaves no version behind");
    await withMode("noguid", () => call(t.clawcards_update, { card: titled("b") }));
    assert.deepEqual(await numbers(), [0, 2], "an unconfirmed update can still be tapped; 1 isn't reused");
    const retry = await t.clawcards_update.execute("c", { card: titled("b") });
    assert.deepEqual(await numbers(), [0, 2], "the same content is the same version");
    assert.match(retry.content[0]!.text, /already answered, another tap won't count/);
  });

  test("a send the gateway never finished stops blocking its card as \"being sent\"", async () => {
    const { tools, store } = load(configured);
    const t = tools(inIMessage());
    await call(t.clawcards_send, { card: exampleCard() });
    const sent = (await store.lookup(exampleCard().id)) as SentCard;
    for (const [ago, says] of [[1000, /being sent right now/], [151_000, /may already have arrived/]] as const) {
      await store.register(sent.cardId, { ...sent, status: "sending", sentAt: Date.now() - ago });
      assert.match(String((await call(t.clawcards_send, { card: exampleCard() })).error), says);
    }
    assert.match(String((await call(t.clawcards_update, { card: exampleCard() })).error), /didn't confirm/);
  });

  test("updates a card recorded before versions were kept", async () => {
    const { tools, store } = load(configured);
    await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    const { versions: _v, nextVersion: _n, ...old } = (await store.lookup(exampleCard().id)) as SentCard;
    await store.register(exampleCard().id, old);
    assert.equal((await call(tools(inIMessage()).clawcards_update, { card: { ...exampleCard(), footer: "new" } })).ok, true);
    assert.deepEqual(((await store.lookup(exampleCard().id)) as SentCard).versions.map((v) => v.n), [1]);
  });

  test("works from a context with fields missing, but not with buttons no one would hear", async () => {
    const { tools } = load(configured);
    const bare = { deliveryContext: { channel: "imessage", to: "+15550000001", accountId: undefined } };
    const plain = { ...exampleCard(), actions: [], body: exampleCard().body.map(({ action: _, ...n }: Record<string, unknown>) => n) };
    assert.equal((await call(tools(bare).clawcards_send, { card: plain })).ok, true);
    assert.equal((await call(tools(bare).clawcards_update, { card: plain })).ok, true);
    const buttons = { ...exampleCard(), id: "buttons" };
    assert.match(String((await call(tools(bare).clawcards_send, { card: buttons })).error), /isn't an agent conversation/);
    const old = load(configured, {}).tools(inIMessage()).clawcards_send;
    assert.match(String((await call(old, { card: buttons })).error), /too old to tell an agent/);
    const blank = await call(tools(bare).clawcards_send, { card: { ...exampleCard(), id: " " } });
    assert.match(String(blank.error), /`id` must not be blank/);
  });

  test("keeps the newest versions within a size limit", () => {
    const v = (n: number, size = 1) => ({ ...cardVersion(exampleCard(), n), inputs: ["x".repeat(size)] });
    assert.deepEqual(keepVersions(Array.from({ length: 30 }, (_, n) => v(n))).map((x) => x.n), Array.from({ length: 20 }, (_, i) => i + 10));
    assert.deepEqual(keepVersions([v(0, 30_000), v(1, 30_000), v(2, 30_000)]).map((x) => x.n), [1, 2]);
    assert.deepEqual(keepVersions([v(0), v(1, 90_000)]).map((x) => x.n), [1]);
  });

  test("refuses an unknown card, or another agent's", async () => {
    const { tools } = load(configured);
    const unknown = await call(tools(inIMessage()).clawcards_update, { card: exampleCard() });
    assert.match(String(unknown.error), /send it with clawcards_send first/);
    await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    const other = await call(tools(inIMessage(undefined, "family")).clawcards_update, { card: exampleCard() });
    assert.match(String(other.error), /another agent/);
    const anonymous = await call(tools({ deliveryContext: { channel: "imessage", to: "+15550000001" } }).clawcards_update, { card: exampleCard() });
    assert.match(String(anonymous.error), /another agent/, "a missing agent id doesn't bypass the check");
  });

  test("notes that Messages keeps the first summary", async () => {
    const { tools } = load(configured);
    await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    const r = await tools(inIMessage()).clawcards_update.execute("c", { card: { ...exampleCard(), summary: "Dinner: done" } });
    assert.match(r.content[0]!.text, /keeps the first summary/);
  });
});

describe("templates", () => {
  const pinFile = (t: { name: string }) => {
    const sub = join(dir, `pinned-${Math.random().toString(36).slice(2)}`);
    mkdirSync(sub);
    const path = join(sub, `${t.name}.json`);
    const body = JSON.stringify(t);
    writeFileSync(path, body);
    return { path, sha256: createHash("sha256").update(body).digest("hex") };
  };
  const vars = { code: "K7QM", summary: "Synthetic Air: 1 change", changes: [{ what: "SY 101", change: "9:40 → 10:15" }] };
  const mine = () => unpinned();
  const versionsOf = async (store: ReturnType<typeof load>["store"], id: string) => ((await store.lookup(id)) as SentCard).versions;

  test("save, list, show and delete the agent's own; save checks the examples make a valid card", async () => {
    const { tools } = load(configured);
    const t = tools(inIMessage()).clawcards_template;
    assert.equal((await call(t, { action: "list" })).ok, true);
    assert.deepEqual(await call(t, { action: "save", template: mine() }), { ok: true });
    const listed = await call(t, { action: "list" });
    assert.deepEqual((listed.templates as { name: string; pinned: boolean }[]).map((x) => [x.name, x.pinned]), [["my-approval", false]]);
    assert.equal(((await call(t, { action: "show", name: "my-approval" })).template as { name: string }).name, "my-approval");
    const broken = mine();
    (broken.vars[0] as { example: unknown }).example = 7;
    assert.match(String((await call(t, { action: "save", template: broken })).error), /can't be used as it is/);
    const invalidCard = mine();
    (invalidCard.card as Record<string, unknown>).minRenderer = undefined;
    delete (invalidCard.card as Record<string, unknown>).minRenderer;
    assert.match(String((await call(t, { action: "save", template: invalidCard })).error), /doesn't make a valid card/);
    assert.match(String((await call(t, { action: "save", template: approval() })).error), /pattern is only for the owner's pinned templates/);
    assert.deepEqual(await call(t, { action: "delete", name: "my-approval" }), { ok: true });
    assert.equal((await call(t, { action: "show", name: "my-approval" })).ok, false);
  });

  test("pinned ones are listed as pinned and can't be saved over or deleted", async () => {
    const { tools } = load({ ...configured, pinnedTemplates: [pinFile(approval())] });
    const t = tools(inIMessage()).clawcards_template;
    const listed = await call(t, { action: "list" });
    assert.deepEqual((listed.templates as { name: string; pinned: boolean }[]).map((x) => [x.name, x.pinned]), [["approval", true]]);
    assert.match(String((await call(t, { action: "save", template: unpinned("approval") })).error), /is a pinned template/);
    assert.match(String((await call(t, { action: "delete", name: "approval" })).error), /pinned by the owner/);
  });

  test("a send from a pinned template records it, and its card is the filled template", async () => {
    resetCalls();
    const { tools, store } = load({ ...configured, pinnedTemplates: [pinFile(approval())] });
    const d = await call(tools(inIMessage()).clawcards_send, { template: "approval", vars });
    assert.equal(d.ok, true, String(d.error));
    assert.equal(d.cardId, "approval-K7QM");
    const sent = decodeCardUrl(calls()[0]!.url) as Record<string, unknown>;
    assert.equal(sent.summary, "[K7QM] Synthetic Air: 1 change");
    const [v] = await versionsOf(store, "approval-K7QM");
    assert.equal(v!.template, "approval");
    assert.equal(v!.pinned, true);
    assert.equal(typeof v!.exp, "number");
  });

  test("the agent's own template is recorded, but never as pinned", async () => {
    const { tools, store } = load(configured);
    await call(tools(inIMessage()).clawcards_template, { action: "save", template: mine() });
    assert.equal((await call(tools(inIMessage()).clawcards_send, { template: "my-approval", vars })).ok, true);
    const [v] = await versionsOf(store, "approval-K7QM");
    assert.equal(v!.template, "my-approval");
    assert.ok(!("pinned" in v!));
  });

  test("an update drawn by hand isn't pinned, even on a pinned template's card; nor is a changed re-fill", async () => {
    const { tools, store } = load({ ...configured, pinnedTemplates: [pinFile(approval())] });
    const ts = tools(inIMessage());
    await call(ts.clawcards_send, { template: "approval", vars });
    const sent = decodeCardUrl(calls().at(-1)!.url) as Record<string, unknown>;
    const handDrawn = { ...sent, body: [...(sent.body as unknown[]), { type: "text", text: "and one more thing" }] };
    assert.equal((await call(ts.clawcards_update, { card: handDrawn })).ok, true);
    const again = { ...vars, changes: [{ what: "SY 101", change: "9:40 → 10:30" }] };
    assert.equal((await call(ts.clawcards_update, { template: "approval", vars: again })).ok, true);
    const [v0, v1, v2] = await versionsOf(store, "approval-K7QM");
    assert.equal(v0!.pinned, true);
    assert.ok(!("pinned" in v1!) && !("template" in v1!));
    assert.equal(v2!.template, "approval");
    assert.ok(!("pinned" in v2!), "a re-fill showing other changes isn't the card the owner pinned");
  });

  test("a pinned card re-filled with other vars isn't pinned; re-filled unchanged, it's the same pinned version", async () => {
    const { tools, store } = load({ ...configured, pinnedTemplates: [pinFile(approval())] });
    const ts = tools(inIMessage());
    await call(ts.clawcards_send, { template: "approval", vars: { ...vars, code: "C4QM" } });
    assert.equal((await call(ts.clawcards_update, { template: "approval", vars: { ...vars, code: "C4QM" } })).ok, true);
    let versions = await versionsOf(store, "approval-C4QM");
    assert.equal(versions.length, 1, "an unchanged re-fill is the same version");
    assert.equal(versions[0]!.pinned, true);
    const swapped = { ...vars, code: "C4QM", changes: [{ what: "SY 999", change: "cancel" }] };
    assert.equal((await call(ts.clawcards_update, { template: "approval", vars: swapped })).ok, true);
    versions = await versionsOf(store, "approval-C4QM");
    assert.equal(versions.length, 2);
    assert.ok(!("pinned" in versions[1]!), "other changes under the same code aren't pinned");
  });

  test("a pinned name stays the owner's while its file can't be used", async () => {
    const pin = pinFile(approval());
    const { tools } = load({ ...configured, pinnedTemplates: [pin] });
    writeFileSync(pin.path, JSON.stringify({ ...approval(), description: "mid-edit" }));
    const t = tools(inIMessage()).clawcards_template;
    assert.match(String((await call(t, { action: "save", template: unpinned("approval") })).error), /is a pinned template/);
    assert.equal((await call(tools(inIMessage()).clawcards_send, { template: "approval", vars })).ok, false);
  });

  test("an agent template saved under a name before the owner pinned it is never served in its place", async () => {
    const pin = pinFile(approval());
    const { tools, others } = load({ ...configured, pinnedTemplates: [pin] });
    const ts = tools(inIMessage());
    await call(ts.clawcards_template, { action: "list" }); // opens the store
    await others.templates!.register("approval", unpinned("approval"));
    writeFileSync(pin.path, JSON.stringify({ ...approval(), description: "mid-edit" }));
    const d = await call(ts.clawcards_send, { template: "approval", vars });
    assert.match(String(d.error), /No template is named "approval"/);
    const listed = await call(ts.clawcards_template, { action: "list" });
    assert.deepEqual(listed.templates, []);
  });

  test("an update filled from a pinned template stays pinned only if the card began as that template", async () => {
    resetCalls();
    const other = { ...approval(), name: "other", description: "Other" };
    other.card = { ...other.card, footer: "From the other template" };
    const { tools, store } = load({ ...configured, pinnedTemplates: [pinFile(approval()), pinFile(other)] });
    const ts = tools(inIMessage());
    // Began freehand, with its own summary: a pinned fill can't vouch for it.
    const freehand = { ...exampleCard(), id: "approval-K7QM", summary: "Something else" };
    assert.equal((await call(ts.clawcards_send, { card: freehand })).ok, true);
    assert.equal((await call(ts.clawcards_update, { template: "approval", vars })).ok, true);
    let [, v1] = await versionsOf(store, "approval-K7QM");
    assert.equal(v1!.template, "approval");
    assert.ok(!("pinned" in v1!));
    // Began as another pinned template.
    await call(ts.clawcards_send, { template: "other", vars: { ...vars, code: "P3XW" } });
    const fromApproval = await call(ts.clawcards_update, { template: "approval", vars: { ...vars, code: "P3XW" } });
    assert.equal(fromApproval.ok, true);
    [, v1] = await versionsOf(store, "approval-P3XW");
    assert.ok(!("pinned" in v1!));
  });

  test("a retried update from a template with ttlMinutes is the same version, not a new one", async () => {
    const pin = pinFile(approval());
    const { tools, store } = load({ ...configured, pinnedTemplates: [pin] });
    const ts = tools(inIMessage());
    await call(ts.clawcards_send, { template: "approval", vars });
    const again = { ...vars, changes: [{ what: "SY 101", change: "done" }] };
    await call(ts.clawcards_update, { template: "approval", vars: again });
    await new Promise((r) => setTimeout(r, 1100));
    const retry = await call(ts.clawcards_update, { template: "approval", vars: again });
    assert.equal(retry.ok, true);
    const versions = await versionsOf(store, "approval-K7QM");
    assert.equal(versions.length, 2, JSON.stringify(versions.map((v) => v.n)));
    assert.ok(!("pinned" in versions[1]!), "other changes: not pinned, and the retry doesn't change that");
  });

  test("a pinned file edited after it was pinned isn't offered", async () => {
    const pin = pinFile(approval());
    const { tools, warnings } = load({ ...configured, pinnedTemplates: [pin] });
    writeFileSync(pin.path, JSON.stringify({ ...approval(), description: "edited" }));
    const d = await call(tools(inIMessage()).clawcards_send, { template: "approval", vars });
    assert.match(String(d.error), /No template is named "approval"/);
    assert.match(warnings.join("\n"), /doesn't match its sha256/);
  });

  test("takes a card or a template, not both, and reports vars that don't fit", async () => {
    const { tools } = load({ ...configured, pinnedTemplates: [pinFile(approval())] });
    const ts = tools(inIMessage());
    assert.match(String((await call(ts.clawcards_validate, { card: exampleCard(), template: "approval" })).error), /either `card` or `template`/);
    assert.match(String((await call(ts.clawcards_validate, {})).error), /Give the `card`/);
    assert.match(String((await call(ts.clawcards_validate, { card: exampleCard(), vars })).error), /`vars` goes with `template`/);
    const bad = await call(ts.clawcards_validate, { template: "approval", vars: { ...vars, summary: "[P3XW] sneaky" } });
    assert.match(String(bad.error), /don't fit template "approval"/);
    assert.equal((await call(ts.clawcards_validate, { template: "approval", vars })).ok, true);
  });

  test("the config takes pinned templates only as {path, sha256}", () => {
    for (const pinnedTemplates of [["x.json"], [{ path: "x.json" }], [{ path: "x.json", sha256: "abc" }], [{ path: "", sha256: "0".repeat(64) }], [{ path: "x", sha256: "0".repeat(64), extra: 1 }]]) {
      const r = parseConfig({ teamId: TEAM, pinnedTemplates });
      assert.ok(!r.ok && r.problems.some((p) => p.includes("pinnedTemplates")), JSON.stringify(pinnedTemplates));
    }
  });
});
