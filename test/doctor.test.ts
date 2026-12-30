import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { describe, test } from "node:test";
import { doctor, report, type DoctorDeps } from "../src/doctor.ts";
import plugin from "../src/index.ts";
import type { CliCommand, PluginApi } from "../src/host.ts";

const TEAM = "ABCDE12345";
const status = (o: object = {}) => JSON.stringify({ version: "0.22.0", v2_ready: true, selectors: { extensionBalloonMessage: true }, ...o });
const good = (o: Partial<DoctorDeps> = {}): DoctorDeps => ({
  platform: "darwin", imsgStatus: async () => status(), openDb: async () => ({ latest: () => 1, close() {} }), ...o,
});
const fixes = async (raw: Record<string, unknown> | undefined, deps: DoctorDeps) => (await doctor(raw, deps)).filter((c) => !c.ok);

describe("clawcards doctor", () => {
  test("says when everything is ready, without the balloon id", async () => {
    const checks = await doctor({ teamId: TEAM }, good());
    assert.ok(checks.every((c) => c.ok));
    assert.match(report(checks), /^ok .*\n[\s\S]*Ready\./);
    assert.ok(!report(checks).includes(TEAM));
  });

  test("names what's wrong with imsg, and what to do", async () => {
    const cases: [DoctorDeps["imsgStatus"], RegExp, RegExp][] = [
      [async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); }, /isn't installed/, /install openclaw\/imsg 0\.22\.0/],
      [async () => { throw new Error("boom"); }, /status` failed/, /run `imsg status`/],
      [async () => status({ version: "0.21.9" }), /0\.21\.9 is too old/, /update it/],
      [async () => status({ v2_ready: false }), /isn't connected/, /imsg launch/],
      [async () => status({ selectors: {} }), /isn't connected/, /imsg launch/],
      [async () => "hello", /unexpected/, /install/],
      [async () => "null", /unexpected/, /install/],
    ];
    for (const [imsgStatus, what, fix] of cases) {
      const bad = await fixes({ teamId: TEAM }, good({ imsgStatus }));
      assert.equal(bad.length, 1);
      assert.match(bad[0]!.what, what);
      assert.match(bad[0]!.fix!, fix);
    }
    for (const version of ["0.22.0", "0.22.1-beta.1", "0.100.0", "1.0"]) {
      assert.deepEqual(await fixes({ teamId: TEAM }, good({ imsgStatus: async () => status({ version }) })), [], version);
    }
  });

  test("says when only this terminal's PATH was searched for imsg", async () => {
    assert.match(report(await doctor({ teamId: TEAM }, good())), /this terminal's PATH.*set imsgPath/);
    assert.doesNotMatch(report(await doctor({ teamId: TEAM, imsgPath: "/opt/homebrew/bin/imsg" }, good())), /PATH/);
  });

  test("an unreadable database points at Full Disk Access", async () => {
    const bad = await fixes({ teamId: TEAM }, good({ openDb: async () => { throw new Error("unable to open"); } }));
    assert.match(bad[0]!.fix!, /Full Disk Access/);
  });

  test("with a wrong config it still checks the rest, at the paths that were set", async () => {
    const seen: string[] = [];
    const bad = await fixes({ teamId: "abc", chatDbPath: "~/copy.db", imsgPath: "/opt/imsg" }, good({
      imsgStatus: async (p) => (seen.push(p), status()), openDb: async (p) => (seen.push(p), { latest: () => 1, close() {} }),
    }));
    assert.match(bad[0]!.fix!, /teamId/);
    assert.deepEqual([bad.length, ...seen], [1, "/opt/imsg", `${homedir()}/copy.db`]);
    assert.match(report(await doctor(undefined, good({ platform: "linux" }))), /isn't a Mac[\s\S]*1 thing to fix/);
  });

  test("no settings are needed", async () => {
    assert.deepEqual(await fixes(undefined, good()), []);
  });

  test("a pinned template that can't be used is named", async () => {
    const bad = await fixes({ teamId: TEAM, pinnedTemplates: [{ path: "/none/x.json", sha256: "0".repeat(64) }] }, good());
    assert.match(bad[0]!.fix!, /\/none\/x\.json can't be read/);
  });

  test("is there when only commands are listed, where the runtime can't be read", () => {
    const names: string[] = [];
    const command: CliCommand = { command: (n) => (names.push(n), command), description: () => command, action: () => command };
    let listed: unknown;
    plugin.register({
      id: "clawcards", registrationMode: "cli-metadata", logger: { info() {}, warn() {}, error() {} },
      registerTool() {}, registerService() { throw new Error("not here"); }, on() { throw new Error("not here"); },
      registerCli(run, opts) { listed = opts.descriptors; run({ program: command, config: {} }); },
      get runtime(): never { throw new Error("not here"); },
    } as unknown as PluginApi);
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    assert.deepEqual(listed, manifest.cliCommands, "openclaw --help lists the manifest's");
    assert.deepEqual(names, ["clawcards", "doctor"]);
  });
});
