// The plugin end to end, against a fake gateway API and a fake `imsg`
// executable (so execFile, the argument list and the temp URL file are real).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { decodeCardUrl } from "../src/card.ts";
import { DEFAULT_TEAM_ID, configSchema, parseConfig } from "../src/config.ts";
import type { AgentTool, PluginApi, PluginService, ToolContext, ToolFactory } from "../src/host.ts";
import { resetAfterReply, unsentText } from "../src/after-reply.ts";
import { balloonArgs, createImsg, parseSendOutput } from "../src/imsg.ts";
import plugin from "../src/index.ts";
import { answerText, cardVersion, type Answer } from "../src/answers.ts";
import { keepVersions, memoryStore, type SentCard } from "../src/store.ts";
import { parseChatTarget } from "../src/targets.ts";
import { createToolFactory, SAID_NOTE, TOOL_NAMES } from "../src/tools.ts";
import type { Config } from "../src/config.ts";
import { createHash } from "node:crypto";
import { approval, unpinned } from "./template-fixture.ts";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const root = new URL("../", import.meta.url);
const TEAM = "ABCDE12345";
const BALLOON = `com.apple.messages.MSMessageExtensionBalloonPlugin:${TEAM}:com.quietnebula.clawcards.messages`;
const exampleCard = () => JSON.parse(readFileSync(new URL("examples/cards/dinner-pick.json", root), "utf8"));

// A fake imsg: logs each call (argv and the URL file's contents) and answers
// like `imsg send-balloon --json` or `imsg send-rich --json`. FAKE_IMSG_FAIL
// makes it fail; FAKE_IMSG_FAIL_CMD fails only that command, and
// FAKE_IMSG_NOGUID_CMD makes only that one's result unreadable.
const dir = mkdtempSync(join(tmpdir(), "clawcards-test-"));
const fakeImsg = join(dir, "imsg");
const log = join(dir, "calls.jsonl");
writeFileSync(
  fakeImsg,
  `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const at = argv.indexOf("--url-file");
const url = at < 0 ? "" : fs.readFileSync(argv[at + 1], "utf8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, url }) + "\\n");
if (process.env.FAKE_IMSG_FAIL || process.env.FAKE_IMSG_FAIL_CMD === argv[0]) { console.error("error: bridge not running; run imsg launch"); process.exit(1); }
if (process.env.FAKE_IMSG_NOGUID_CMD === argv[0]) { console.log(JSON.stringify({ ok: true })); process.exit(0); }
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
async function withEnv<T>(name: string, value: string, work: () => Promise<T>): Promise<T> {
  process.env[name] = value;
  try {
    return await work();
  } finally {
    delete process.env[name];
  }
}

/** Register the plugin against a fake API; returns a way to get tools for a context. */
function load(config: Record<string, unknown> | undefined, system: object = { enqueueSessionEvent() {} }) {
  let factory: ToolFactory | undefined;
  let names: string[] | undefined;
  const warnings: string[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const hooks: Record<string, (...args: never[]) => unknown> = {};
  const services: string[] = [];
  const started: PluginService[] = [];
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
    logger: { info: (m) => infos.push(m), warn: (m) => warnings.push(m), error: (m) => errors.push(m) },
    registerTool(tool, opts) {
      factory = tool as ToolFactory;
      names = opts?.names;
    },
    registerService: (s) => {
      services.push(s.id);
      started.push(s);
    },
    on: ((hook: string, handler: (...args: never[]) => unknown) => {
      hooks[hook] = handler;
    }) as PluginApi["on"],
    runtime: {
      state: {
        openKeyedStoreV2: ((o: { namespace: string }) =>
          o.namespace === "sent-cards" ? store : (others[o.namespace] ??= memoryStore())) as never,
      },
      system: system as never,
    },
  };
  resetAfterReply();
  plugin.register(api);
  assert.ok(factory);
  const tools = (ctx: ToolContext) => {
    const list = factory!(ctx) as AgentTool[];
    return Object.fromEntries(list.map((t) => [t.name, t])) as Record<(typeof TOOL_NAMES)[number], AgentTool>;
  };
  return { tools, names, services, started, warnings, errors, infos, hooks, store, faults, others, api };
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

  test("reads answers only when configured, starting with the gateway", async () => {
    assert.deepEqual(load(configured).services, ["clawcards-answers"]);
    assert.deepEqual(load({ teamId: "abc" }).services, []);
    const old = load(configured, {});
    assert.deepEqual(old.errors, [], "nothing read from the runtime at register");
    await old.started[0]!.start();
    await old.started[0]!.stop?.();
    assert.match(old.errors[0]!, /can't wake an agent/);
    assert.equal(manifest.activation.onStartup, true);
    assert.deepEqual(manifest.skills, ["./skills"], "ships the card-writing skill");
  });

  test("outside the gateway (cli-metadata), declares only the tools and never reads the runtime", () => {
    let factory: ToolFactory | undefined;
    const hooks: string[] = [];
    const services: string[] = [];
    const api = {
      id: "clawcards", pluginConfig: configured, registrationMode: "cli-metadata",
      logger: { info() {}, warn() {}, error() {} },
      registerTool: (t: ToolFactory) => void (factory = t),
      registerService: (sv: PluginService) => void services.push(sv.id),
      on: (h: string) => void hooks.push(h),
      get runtime(): never { throw new Error("runtime is intentionally unavailable during cli-metadata"); },
    } as unknown as PluginApi;
    plugin.register(api);
    assert.ok(factory, "tools still declared");
    assert.deepEqual(hooks, []);
    assert.deepEqual(services, []);
  });

  test("in the gateway, hooks the card-after-reply path", () => {
    assert.deepEqual(Object.keys(load(configured).hooks).sort(), ["before_dispatch", "before_tool_call", "message_sent", "reply_payload_sending"]);
  });

  test("if the gateway refuses a reply hook, calls get no run, so cards go the old way rather than never", () => {
    const hooks: string[] = [];
    const warnings: string[] = [];
    const api = {
      id: "clawcards", pluginConfig: configured, logger: { info() {}, warn: (m: string) => warnings.push(m), error() {} },
      registerTool() {}, registerService() {},
      on: (h: string) => {
        if (h === "message_sent") throw new Error("unknown hook");
        hooks.push(h);
      },
      runtime: { state: { openKeyedStoreV2: () => memoryStore() }, system: { enqueueSessionEvent() {} } },
    } as unknown as PluginApi;
    plugin.register(api);
    assert.ok(!hooks.includes("before_tool_call"), JSON.stringify(hooks));
    assert.ok(warnings.some((w) => /hook message_sent not registered/.test(w)));
  });

  test("package.json points the gateway at the entry, source and built", () => {
    assert.deepEqual(pkg.openclaw.extensions, ["./src/index.ts"]);
    assert.deepEqual(pkg.openclaw.runtimeExtensions, ["./dist/index.js"]);
    for (const f of ["assets/icon.png", "dist", "schema", "renderer.json", "openclaw.plugin.json", "skills"]) assert.ok(pkg.files.includes(f), f);
  });

  test("package.json has what ClawHub needs, and the README installs that package and version", () => {
    assert.match(pkg.name, /^@[a-z0-9-]+\/clawcards$/);
    assert.match(pkg.openclaw.build.openclawVersion, /^\d{4}\.\d+\.\d+$/);
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    assert.ok(readme.includes(`openclaw plugins install clawhub:${pkg.name}\n`));
    assert.ok(readme.includes(`ClawCards@v${pkg.version}\n`));
    const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
    assert.deepEqual([lock.name, lock.version, lock.packages[""].version], [pkg.name, pkg.version, pkg.version]);
    assert.ok(readFileSync(new URL("../assets/icon.png", import.meta.url)).length <= 512 * 1024);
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

  test("needs no settings: cards go to the App Store app", () => {
    const app = `com.apple.messages.MSMessageExtensionBalloonPlugin:${DEFAULT_TEAM_ID}:com.quietnebula.clawcards.messages`;
    assert.match(DEFAULT_TEAM_ID, /^[A-Z0-9]{10}$/);
    for (const raw of [undefined, {}, { imsgPath: "imsg" }]) {
      const parsed = parseConfig(raw);
      assert.ok(parsed.ok);
      assert.equal(parsed.config.balloonId, app);
    }
    const own = parseConfig({ balloonId: BALLOON });
    assert.ok(own.ok && own.config.balloonId === BALLOON, "another build's balloon id still wins");
  });

  test("a bad team or balloon id is refused, never replaced by the default", () => {
    for (const raw of [{ teamId: "abc" }, { teamId: "" }, { teamId: 5 }, { balloonId: 5 }]) {
      const parsed = parseConfig(raw);
      assert.ok(!parsed.ok && parsed.problems.length === 1, JSON.stringify(raw));
    }
  });

  test("a path may start with ~", () => {
    const parsed = parseConfig({ teamId: TEAM, imsgPath: "~/bin/imsg", chatDbPath: "~/chat.db" });
    assert.ok(parsed.ok);
    assert.deepEqual([parsed.config.imsgPath, parsed.config.chatDbPath], [join(homedir(), "bin/imsg"), join(homedir(), "chat.db")]);
    const other = parseConfig({ teamId: TEAM, imsgPath: "/opt/~/imsg" });
    assert.ok(other.ok && other.config.imsgPath === "/opt/~/imsg");
  });

  test("says what to set when something is wrong", () => {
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
    const send = balloonArgs({ target, balloonId: BALLOON, url: "data:,x", summary: "Dinner?", detail: "" }, "/tmp/u");
    assert.deepEqual(send, [
      "send-balloon", "--json", "--chat", "+15550000001", "--balloon-id", BALLOON, "--url-file", "/tmp/u",
      "--app-name", "ClawCards", "--summary", "Dinner?",
    ]);
    const update = balloonArgs({ target, balloonId: BALLOON, url: "u", summary: "s", detail: "-5° tonight", session: "S", replaceGuid: "G" }, "/f");
    assert.deepEqual(update.slice(-5), ["--subcaption=-5° tonight", "--session", "S", "--replace", "G"]);
    assert.throws(() => balloonArgs({ target, balloonId: BALLOON, url: "u", summary: "s", detail: "", session: "S" }, "/f"));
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
    const req = { target, balloonId: BALLOON, url: "data:,x", summary: "s", detail: "" };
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
    assert.match(String(d.error), /card URL is \d+ bytes.*Shorten it: detail belongs in your reply/);
  });

  test("refuses a card no phone could answer, but not one with nothing to answer", async () => {
    const big = { ...exampleCard(), minRenderer: 1, body: [{ type: "text", text: "x".repeat(4000) }] };
    const t = load(undefined).tools({}).clawcards_validate;
    assert.match(String((await call(t, { card: big })).error), /an answer to this card could be \d+ bytes; a phone can send back 5000\. Shorten it/);
    assert.equal((await call(t, { card: { ...big, actions: [] } })).ok, true);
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
        versions: 1, nextVersion: 1, sentAt: 0, updatedAt: 0, updates: 0, card,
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

  test("explains a wrong config instead of sending", async () => {
    resetCalls();
    const { tools, warnings } = load({ teamId: "abc" });
    const d = await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    assert.equal(d.ok, false);
    assert.match(String(d.error), /isn't configured yet.*teamId/);
    assert.match(warnings[0]!, /not configured/);
    assert.equal(calls().length, 0);
  });

  test("a card whose send didn't confirm can be voided by its agent, but not changed", async () => {
    const { tools, store } = load(configured);
    const t = tools(inIMessage());
    const sent = await withMode("noguid", () => call(t.clawcards_send, { card: exampleCard() }));
    assert.equal(sent.maybeSent, true);
    assert.match(String(sent.error), /void this one/);
    assert.match(String((await call(t.clawcards_update, { card: exampleCard() })).error), /didn't confirm.*void this one/);
    const other = tools(inIMessage(undefined, "other"));
    assert.match(String((await call(other.clawcards_update, { id: "dinner-pick", void: true })).error), /can be changed from here/);
    assert.equal((await store.lookup("dinner-pick") as SentCard).voided, undefined);
    assert.equal((await call(t.clawcards_update, { id: "dinner-pick", void: true })).voided, true);
    const row = (await store.lookup("dinner-pick")) as SentCard;
    assert.equal(row.voided, true);
    assert.equal(row.status, "unknown", "still not something to update");
  });

  test("a card with inputs, or from before outcomes, can be voided: nothing about it has to be shown", async () => {
    resetCalls();
    const { tools, store } = load(configured);
    const t = tools(inIMessage());
    assert.equal((await call(t.clawcards_send, { card: exampleCard() })).ok, true);
    const before = calls().length;
    assert.match(String((await call(t.clawcards_update, { id: "dinner-pick", outcome: { label: "Booked" } })).error), /has inputs/);
    assert.deepEqual(await call(t.clawcards_update, { id: "dinner-pick", void: true }), { ok: true, cardId: "dinner-pick", voided: true });
    assert.equal((await store.lookup("dinner-pick") as SentCard).voided, true);
    assert.equal(calls().length, before, "nothing sent");

    assert.equal((await call(t.clawcards_send, { card: { ...exampleCard(), id: "old" } })).ok, true);
    const { card: _, ...old } = (await store.lookup("old")) as SentCard;
    await store.register("old", old);
    assert.equal((await call(t.clawcards_update, { id: "old", void: true })).voided, true);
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
    assert.match(String(unknown.error), /No card with id "dinner-pick" can be changed from here/);
    await call(tools(inIMessage()).clawcards_send, { card: exampleCard() });
    const other = await call(tools(inIMessage(undefined, "family")).clawcards_update, { card: exampleCard() });
    assert.equal(other.error, unknown.error, "the same answer, so it doesn't say the card exists");
    const anonymous = await call(tools({ deliveryContext: { channel: "imessage", to: "+15550000001" } }).clawcards_update, { card: exampleCard() });
    assert.equal(anonymous.error, unknown.error, "a missing agent id doesn't bypass the check");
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

describe("lead text", () => {
  const pinFile = (t: { name: string }) => {
    const sub = join(dir, `pinned-${Math.random().toString(36).slice(2)}`);
    mkdirSync(sub);
    const path = join(sub, `${t.name}.json`);
    const body = JSON.stringify(t);
    writeFileSync(path, body);
    return { path, sha256: createHash("sha256").update(body).digest("hex") };
  };
  const vars = { code: "K7QM", summary: "Synthetic Air: 1 change", changes: [{ what: "SY 101", change: "9:40 → 10:15" }] };
  /** The approval template, requiring a text that names the code. */
  const withRule = () => ({ ...approval(), text: { required: true, includes: "[{{code}}]" } });
  const proposal = "Proposal [K7QM]: SY 101 moves from 9:40 to 10:15. Reply OK K7QM, or tap Approve.";
  // A synthetic chat.db with one chat, for chat_id:N targets.
  const chatDb = join(dir, "chat.db");
  {
    const db = new DatabaseSync(chatDb);
    db.exec("CREATE TABLE IF NOT EXISTS chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT)");
    db.exec("INSERT OR REPLACE INTO chat VALUES (7, 'iMessage;-;+15550000001', '+15550000001'), (8, '', 'chat8')");
    db.close();
  }

  test("goes as a message just before the card, to the same chat", async () => {
    resetCalls();
    const { tools } = load(configured);
    const card = exampleCard();
    const r = await tools(inIMessage()).clawcards_send.execute("c", { card, text: "-- The details, in full." });
    const d = r.details as Record<string, unknown>;
    assert.equal(d.ok, true, String(d.error));
    assert.equal(d.textGuid, "GUID-1");
    assert.equal(d.guid, "GUID-2");
    const said = r.content[0]!.text;
    assert.match(said, /Sent the text and card .*If a message starting \[ClawCards\] started this turn \(a tap, say\), end it with exactly NO_REPLY/);
    assert.match(said, /If anything else did \(a forwarded email, say\), don't use NO_REPLY.*one short line/, "silence there has the model asked again");
    const [text, balloon] = calls();
    assert.match(balloon!.argv.find((a) => a.startsWith("--subcaption="))!, /6:45.*or reply here$/, "a Mac sees what the card says");
    assert.deepEqual(text!.argv, ["send-rich", "--json", "--no-dd-scan", "--chat=+15550000001", "--text=-- The details, in full."]);
    assert.equal(balloon!.argv[0], "send-balloon");
    assert.equal(flag(balloon!.argv, "--chat"), "+15550000001");
  });

  test("every turn the plugin starts opens with the words that let it end silently", () => {
    const marker = SAID_NOTE.match(/starting (\S+) started this turn/)![1]!;
    const record = { cardId: "a", summary: "Dinner", session: "S" } as SentCard;
    const answer: Answer = { claim: "g#0", version: 0, superseded: false, uncertain: false, action: { id: "yes", label: "Yes" }, values: {}, sender: "+15550000001", group: false };
    const item = { kind: "send", cardId: "a", summary: "Dinner" } as Parameters<typeof unsentText>[0][number]["item"];
    for (const text of [
      answerText(record, answer, 0),
      answerText(record, { ...answer, voided: true }, 0),
      answerText(record, { ...answer, expired: { onTime: "g#0" } }, 0),
      unsentText([{ item, why: "imsg failed" }]),
    ]) assert.ok(text.startsWith(marker), text.slice(0, 40));
  });

  test("only a card and text that are the whole answer end the turn quietly", async () => {
    const said = async (ctx: ToolContext, params: object, config: object = configured) =>
      (await load({ ...config }).tools(ctx).clawcards_send.execute("c", { card: exampleCard(), ...params })).content[0]!.text;
    assert.doesNotMatch(await said(inIMessage(), {}), /NO_REPLY/, "a card alone may need its text yet");
    const other = await said(inIMessage(), { text: "Read me", chat: "+15550000002" }, { ...configured, recipients: ["+15550000002"] });
    assert.match(other, /don't repeat the text/);
    assert.doesNotMatch(other, /NO_REPLY/, "it went to another chat, so this one has heard nothing");
  });

  test("finds a chat_id target's guid in chat.db; nothing goes when there's no such chat", async () => {
    resetCalls();
    const { tools } = load({ ...configured, chatDbPath: chatDb });
    const t = tools(inIMessage("chat_id:7"));
    assert.equal((await call(t.clawcards_send, { card: { ...exampleCard(), id: "a" }, text: "Read me" })).ok, true);
    assert.deepEqual(calls().map((c) => c.argv.find((a) => a.startsWith("--chat"))), ["--chat=iMessage;-;+15550000001", "--chat-id"]);
    assert.equal((await call(tools(inIMessage("chat_id:8")).clawcards_send, { card: { ...exampleCard(), id: "b" }, text: "Read me" })).ok, true);
    assert.equal(calls()[2]!.argv[3], "--chat=chat8", "an empty guid falls back to the identifier");
    resetCalls();
    const missing = await call(tools(inIMessage("chat_id:99")).clawcards_send, { card: { ...exampleCard(), id: "c" }, text: "Read me" });
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /Nothing was sent.*Reply with the text/);
    assert.equal(calls().length, 0);
    const unreadable = await call(load({ ...configured, chatDbPath: join(dir, "none.db") }).tools(inIMessage("chat_id:7")).clawcards_send,
      { card: { ...exampleCard(), id: "d" }, text: "Read me" });
    assert.match(String(unreadable.error), /Nothing was sent: chat\.db couldn't be read/);
    assert.equal(calls().length, 0);
  });

  test("a failed text sends no card and frees the id", async () => {
    resetCalls();
    const { tools } = load(configured);
    const t = tools(inIMessage());
    const d = await withEnv("FAKE_IMSG_FAIL_CMD", "send-rich", () => call(t.clawcards_send, { card: exampleCard(), text: "Read me" }));
    assert.equal(d.ok, false);
    assert.equal(d.textSent, false);
    assert.match(String(d.error), /imsg send-rich failed: .*Nothing was sent.*Reply with the text/);
    assert.deepEqual(calls().map((c) => c.argv[0]), ["send-rich"]);
    assert.equal((await call(t.clawcards_send, { card: exampleCard(), text: "Read me" })).ok, true, "the id is free again");
  });

  test("a text that may have arrived sends no card", async () => {
    resetCalls();
    const { tools } = load(configured);
    const d = await withEnv("FAKE_IMSG_NOGUID_CMD", "send-rich", () =>
      call(tools(inIMessage()).clawcards_send, { card: exampleCard(), text: "Read me" }));
    assert.equal(d.ok, false);
    assert.equal(d.textSent, "maybe");
    assert.match(String(d.error), /may have arrived, but the card wasn't sent/);
    assert.deepEqual(calls().map((c) => c.argv[0]), ["send-rich"]);
  });

  test("a card that fails after its text says not to repeat the text", async () => {
    resetCalls();
    const { tools } = load(configured);
    const t = tools(inIMessage());
    const failed = await withEnv("FAKE_IMSG_FAIL_CMD", "send-balloon", () => call(t.clawcards_send, { card: exampleCard(), text: "Read me" }));
    assert.equal(failed.ok, false);
    assert.equal(failed.textSent, true);
    assert.match(String(failed.error), /send-balloon failed.*The text was sent, so don't repeat it; say in one line that the card didn't go/);
    const maybe = await withEnv("FAKE_IMSG_NOGUID_CMD", "send-balloon", () =>
      call(t.clawcards_send, { card: { ...exampleCard(), id: "other" }, text: "Read me" }));
    assert.equal(maybe.maybeSent, true);
    assert.equal(maybe.textSent, true);
    assert.match(String(maybe.error), /Don't send it again.*The text was sent, so don't repeat it/);
  });

  test("refuses a text that isn't one before sending anything", async () => {
    resetCalls();
    const t = load(configured).tools(inIMessage());
    assert.match(String((await call(t.clawcards_send, { card: exampleCard(), text: 7 })).error), /must be a string/);
    assert.match(String((await call(t.clawcards_send, { card: exampleCard(), text: "  " })).error), /is blank/);
    assert.match(String((await call(t.clawcards_send, { card: exampleCard(), text: "x".repeat(8001) })).error), /8001 characters; at most 8000/);
    assert.match(String((await call(t.clawcards_update, { card: exampleCard(), text: "Read me" })).error), /sends no text/);
    assert.equal(calls().length, 0);
  });

  test("a template can require a text that names its code, on send and validate", async () => {
    resetCalls();
    const { tools } = load({ ...configured, pinnedTemplates: [pinFile(withRule())] });
    const t = tools(inIMessage());
    assert.match(String((await call(t.clawcards_send, { template: "approval", vars })).error), /can't wait for your reply, so pass what it asks as `text`, including "\[K7QM\]": it goes just before the card/);
    for (const tool of [t.clawcards_send, t.clawcards_validate]) {
      assert.match(String((await call(tool, { template: "approval", vars, text: "Approve the flight change?" })).error),
        /needs `text` to include "\[K7QM\]"/);
    }
    // A draft may be for an update, which sends no text: validate notes the rule.
    const draft = await t.clawcards_validate.execute("c", { template: "approval", vars });
    assert.equal((draft.details as { ok: boolean }).ok, true);
    assert.match(draft.content[0]!.text, /goes after your reply, and only if the reply includes "\[K7QM\]"; to another chat it needs `text` that includes it/);
    assert.equal(calls().length, 0);
    const d = await call(t.clawcards_send, { template: "approval", vars, text: proposal });
    assert.equal(d.ok, true, String(d.error));
    assert.deepEqual(calls().map((c) => c.argv[0]), ["send-rich", "send-balloon"]);
    const listed = await t.clawcards_template.execute("c", { action: "list" });
    assert.match(listed.content[0]!.text, /approval \(pinned\).*goes after a reply that includes "\[\{\{code\}\}\]" \(to another chat: with `text` that includes it\)/);
  });

  test("a template's text rule is checked when it's saved", async () => {
    const t = load(configured).tools(inIMessage()).clawcards_template;
    const save = async (text: unknown) => String((await call(t, { action: "save", template: { ...unpinned(), text } })).error ?? "saved");
    assert.equal(await save({ required: true, includes: "[{{code}}]" }), "saved");
    assert.match(await save({}), /text must set required, includes or both/);
    assert.match(await save({ required: "yes" }), /text\.required must be true or false/);
    assert.match(await save({ needs: true }), /text has unknown key "needs"/);
    assert.match(await save({ includes: "" }), /text\.includes must be text/);
    assert.match(await save({ includes: "{{nope}}" }), /\{\{nope\}\} must be a required text var/);
    assert.match(await save({ includes: "{{changes}}" }), /\{\{changes\}\} must be a required text var/);
    assert.match(await save("required"), /text must be an object/);
  });

  test("refuses control characters and direction overrides; keeps line breaks", async () => {
    resetCalls();
    const t = load(configured).tools(inIMessage());
    for (const bad of ["Approve \u0000[K7QM]", "\u202E[K7QM] approve", "a\u001Bb", "[K7\u200BQM]", "tag\u{E0041}", "a\u2028b"]) {
      assert.match(String((await call(t.clawcards_send, { card: exampleCard(), text: bad })).error), /control character or a direction override/);
    }
    assert.equal(calls().length, 0);
    assert.equal((await call(t.clawcards_send, { card: exampleCard(), text: "Line one\nLine two\twith a tab 👨‍👩‍👧" })).ok, true);
    await assert.rejects(createImsg({ path: fakeImsg, timeoutMs: 5000 }).sendText({ chat: "c", text: "a\u0000b" }), /send-rich couldn't start/);
  });

  test("a rule's includes alone still needs a text, and its vars can't be blank", async () => {
    resetCalls();
    const t = load(configured).tools(inIMessage());
    const rule = { ...unpinned("needs-code"), text: { includes: "[{{code}}]" } };
    assert.deepEqual(await call(t.clawcards_template, { action: "save", template: rule }), { ok: true });
    const mine = { code: "K7QM", summary: "Synthetic Air", changes: [{ what: "SY 101", change: "9:40 → 10:15" }] };
    assert.match(String((await call(t.clawcards_send, { template: "needs-code", vars: mine })).error), /pass what it asks as `text`/);
    assert.match(String((await call(t.clawcards_send, { template: "needs-code", vars: { ...mine, code: "  " }, text: "[] ok" })).error),
      /"code" can't be blank/);
    assert.equal(calls().length, 0);
  });

  test("an update can't re-fill a text-rule template to show what its text never named", async () => {
    resetCalls();
    const fixed = withRule();
    (fixed.card as Record<string, unknown>).id = "approval-fixed";
    const { tools } = load({ ...configured, pinnedTemplates: [pinFile(fixed)] });
    const t = tools(inIMessage());
    assert.equal((await call(t.clawcards_send, { template: "approval", vars, text: proposal })).ok, true);
    const other = await call(t.clawcards_update, { template: "approval", vars: { ...vars, code: "M3QA" } });
    assert.match(String(other.error), /didn't include "\[M3QA\]": send that as a new card/);
    assert.equal(calls().length, 2);
    assert.equal((await call(t.clawcards_update, { template: "approval", vars })).ok, true, "a retry of the same fill is fine");
    const freehand = {
      v: 2, minRenderer: 2, id: "approval-fixed", summary: "[K7QM] Synthetic Air: 1 change",
      body: [{ type: "header", title: "[M3QA] Something else" }],
      actions: [{ id: "approve-M3QA", label: "Approve", kind: "choice" }],
    };
    assert.match(String((await call(t.clawcards_update, { card: freehand })).error), /Update it only from the same template and vars, or close it/);
    const closed = await call(t.clawcards_update, { card: { ...freehand, actions: [] } });
    assert.equal(closed.ok, true, String(closed.error));
  });

  test("a text meant for another chat isn't to be posted here", async () => {
    resetCalls();
    const { tools } = load({ ...configured, recipients: ["+15550000002"] });
    const d = await withEnv("FAKE_IMSG_FAIL_CMD", "send-rich", () =>
      call(tools(inIMessage()).clawcards_send, { card: exampleCard(), text: "Read me", chat: "+15550000002" }));
    assert.match(String(d.error), /Nothing was sent.*Don't post it here: it was for \+15550000002/);
    assert.doesNotMatch(String(d.error), /Reply with the text/);
  });

  test("the card's send gets its own window after a slow text", async () => {
    let clock = 0;
    const store = memoryStore<SentCard>();
    const seen: SentCard[] = [];
    const imsg = {
      async sendText() { clock += 10 * 60_000; return { guid: "T" }; },
      async sendBalloon() { seen.push((await store.lookup("dinner-pick"))!); return { guid: "G", session: "S" }; },
    };
    const config = parseConfig({ teamId: TEAM }) as { ok: true; config: Config };
    const factory = createToolFactory({
      sleep: async () => {},
      config: config.config, configProblems: [], store: () => store, templates: () => memoryStore(), pinned: () => new Map(),
      reserved: () => new Set(), imsg: () => imsg, chatGuid: async () => null, logger: { info() {}, warn() {}, error() {} },
      answers: () => true, now: () => clock,
    });
    const send = (factory(inIMessage()) as AgentTool[]).find((x) => x.name === "clawcards_send")!;
    const d = (await send.execute("c", { card: exampleCard(), text: "Read me" })).details as Record<string, unknown>;
    assert.equal(d.ok, true, String(d.error));
    assert.equal(seen[0]!.status, "sending");
    assert.equal(seen[0]!.sentAt, 10 * 60_000, "sentAt restarts once the text is sent");
  });

  /** clawcards_send over a fake imsg and store, with the text's send able to do something in between. */
  function direct(onText: () => void, store = memoryStore<SentCard>()) {
    const balloons: string[] = [];
    const imsg = {
      async sendText() { onText(); return { guid: "T" }; },
      async sendBalloon() { balloons.push("card"); return { guid: "G", session: "S" }; },
    };
    const config = parseConfig({ teamId: TEAM }) as { ok: true; config: Config };
    const factory = createToolFactory({
      sleep: async () => {},
      config: config.config, configProblems: [], store: () => store, templates: () => memoryStore(), pinned: () => new Map(),
      reserved: () => new Set(), imsg: () => imsg, chatGuid: async () => null, logger: { info() {}, warn() {}, error() {} }, answers: () => true,
    });
    return { send: (factory(inIMessage()) as AgentTool[]).find((x) => x.name === "clawcards_send")!, balloons, store };
  }

  test("a turn cancelled after the text sends no card and frees the id", async () => {
    const abort = new AbortController();
    const { send, balloons, store } = direct(() => abort.abort());
    const d = (await send.execute("c", { card: exampleCard(), text: "Read me" }, abort.signal)).details as Record<string, unknown>;
    assert.equal(d.ok, false);
    assert.equal(d.textSent, true);
    assert.match(String(d.error), /cancelled after the text was sent, so the card wasn't sent\. The text was sent, so don't repeat it/);
    assert.deepEqual(balloons, []);
    assert.equal(await store.lookup("dinner-pick"), undefined);
  });

  test("a card that can't be recorded after its text says the text went", async () => {
    const base = memoryStore<SentCard>();
    let writes = 0;
    const store = { ...base, register: (k: string, v: SentCard, o?: unknown) => (++writes >= 1 ? Promise.reject(new Error("disk full")) : base.register(k, v, o as never)) };
    const { send, balloons } = direct(() => {}, store as typeof base);
    const d = (await send.execute("c", { card: exampleCard(), text: "Read me" })).details as Record<string, unknown>;
    assert.equal(d.textSent, true, JSON.stringify(d));
    assert.match(String(d.error), /couldn't be recorded \(disk full\), so the card wasn't sent/);
    assert.deepEqual(balloons, []);
  });
});
