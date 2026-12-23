// `openclaw clawcards doctor`: whether this Mac can send cards and read the
// answers, and what to do about whatever is missing. It sends nothing, and
// prints no handles, chats, messages or balloon id.

import { execFile } from "node:child_process";
import type { AnswerSource } from "./chatdb.ts";
import { openChatDb } from "./chatdb.ts";
import { parseConfig } from "./config.ts";
import { loadPinned } from "./templates.ts";

/** The first imsg with send-balloon. */
export const MIN_IMSG = "0.22.0";

export type Check = { ok: boolean; what: string; fix?: string };
export type DoctorDeps = {
  platform: string;
  /** Runs `imsg status --json`: what it printed. Rejects when it can't run. */
  imsgStatus: (path: string) => Promise<string>;
  openDb: (path: string) => Promise<Pick<AnswerSource, "latest" | "close">>;
};

const real: DoctorDeps = {
  platform: process.platform,
  imsgStatus: (path) =>
    new Promise((resolve, reject) => {
      execFile(path, ["status", "--json"], { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(out)));
    }),
  openDb: (path) => openChatDb(path, ""),
};

/** -1, 0 or 1, by the numbers in each; anything after them ("-beta") is ignored. */
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => (v.match(/\d+(\.\d+)*/)?.[0] ?? "0").split(".").map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

type ImsgStatus = { version?: unknown; v2_ready?: unknown; selectors?: Record<string, unknown> };
function parseStatus(out: string): ImsgStatus | null {
  try {
    const status = JSON.parse(out.trim().split("\n").at(-1)!) as unknown;
    return typeof status === "object" ? (status as ImsgStatus | null) : null;
  } catch {
    return null;
  }
}

async function imsgChecks(path: string, onPath: boolean, deps: DoctorDeps): Promise<Check[]> {
  const install = `install openclaw/imsg ${MIN_IMSG} or later, or set imsgPath to it`;
  let out: string;
  try {
    out = await deps.imsgStatus(path);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    return [{ ok: false, what: missing ? "imsg isn't installed, or isn't at imsgPath" : "imsg is there, but `imsg status` failed", fix: missing ? install : "run `imsg status` to see why" }];
  }
  const status = parseStatus(out);
  if (typeof status?.version !== "string") {
    return [{ ok: false, what: "`imsg status --json` printed something unexpected", fix: install }];
  }
  if (compareVersions(status.version, MIN_IMSG) < 0) {
    return [{ ok: false, what: `imsg ${status.version} is too old to send cards`, fix: `update it to ${MIN_IMSG} or later, then run \`imsg launch\`` }];
  }
  // The gateway, run as a service, may have a shorter PATH than this terminal.
  const found = onPath ? ", on this terminal's PATH. If the gateway says it can't find imsg, set imsgPath to the full path (`which imsg`)" : "";
  const checks: Check[] = [{ ok: true, what: `imsg ${status.version}${found}` }];
  const ready = status.v2_ready === true && status.selectors?.extensionBalloonMessage === true;
  checks.push(ready
    ? { ok: true, what: "imsg is connected to Messages and can send cards" }
    : { ok: false, what: "imsg isn't connected to Messages, or its helper is too old to send cards", fix: "quit Messages, run `imsg launch`, then check `imsg status`" });
  return checks;
}

export async function doctor(raw: Record<string, unknown> | undefined, deps: DoctorDeps = real): Promise<Check[]> {
  const checks: Check[] = [];
  if (deps.platform !== "darwin") {
    checks.push({ ok: false, what: "this isn't a Mac", fix: "run the gateway on the Mac that is signed in to Messages" });
  }
  const parsed = parseConfig(raw);
  if (parsed.ok) checks.push({ ok: true, what: "the plugin's config is complete" });
  else for (const p of parsed.problems) checks.push({ ok: false, what: "the plugin's config needs a change", fix: p });

  // What else is wrong still shows while the config is incomplete.
  const text = (key: string) => (typeof raw?.[key] === "string" ? { [key]: raw[key] } : {});
  const paths = parsed.ok ? parsed : parseConfig({ teamId: "0000000000", ...text("imsgPath"), ...text("chatDbPath") });
  if (paths.ok) {
    checks.push(...(await imsgChecks(paths.config.imsgPath, !paths.config.imsgPath.includes("/"), deps)));
    try {
      const db = await deps.openDb(paths.config.chatDbPath);
      try {
        db.latest();
      } finally {
        db.close();
      }
      checks.push({ ok: true, what: "this terminal can read Messages' database (the gateway needs Full Disk Access of its own)" });
    } catch {
      checks.push({
        ok: false, what: "Messages' database can't be read, so answers won't arrive",
        fix: "in System Settings > Privacy & Security > Full Disk Access, add this terminal and whatever runs the gateway, then restart both (or set chatDbPath)",
      });
    }
  }
  if (parsed.ok && parsed.config.pinnedTemplates.length) {
    const warnings: string[] = [];
    const loaded = loadPinned(parsed.config.pinnedTemplates, (m) => warnings.push(m.replace(/^clawcards: /, "")));
    if (loaded.size) checks.push({ ok: true, what: `${loaded.size} pinned template${loaded.size === 1 ? "" : "s"} loaded` });
    for (const w of warnings) checks.push({ ok: false, what: "a pinned template isn't offered", fix: w });
  }
  return checks;
}

export function report(checks: Check[]): string {
  const bad = checks.filter((c) => !c.ok).length;
  return [
    ...checks.map((c) => `${c.ok ? "ok  " : "FIX "}  ${c.what}${c.fix ? `\n      ${c.fix}` : ""}`),
    "",
    bad ? `${bad} thing${bad === 1 ? "" : "s"} to fix. Run this again afterwards.` : "Ready. Ask your agent to send you a test card.",
  ].join("\n");
}
