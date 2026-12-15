// Sending through `imsg send-balloon` (openclaw/imsg 0.22.0+). Always
// execFile with an argument list, never a shell. The card URL goes through a
// private temp file (--url-file): it can be several KB and needn't sit in
// the process list.

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_NAME } from "./config.ts";
import type { ChatTarget } from "./targets.ts";

export type BalloonRequest = {
  target: ChatTarget;
  balloonId: string;
  url: string;
  summary: string;
  /** Both set to replace an earlier card in place. */
  session?: string;
  replaceGuid?: string;
};

export type BalloonSent = { guid: string; session: string };

export interface Imsg {
  sendBalloon(request: BalloonRequest, signal?: AbortSignal): Promise<BalloonSent>;
}

export class ImsgError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImsgError";
  }
}

/** The argument list for one send (exported for tests). */
export function balloonArgs(request: BalloonRequest, urlFile: string): string[] {
  const args = [
    "send-balloon", "--json", ...request.target.args,
    "--balloon-id", request.balloonId, "--url-file", urlFile,
    "--app-name", APP_NAME, "--summary", request.summary,
  ];
  if (request.session || request.replaceGuid) {
    if (!request.session || !request.replaceGuid) throw new ImsgError("an update needs both the session and the card's guid");
    args.push("--session", request.session, "--replace", request.replaceGuid);
  }
  return args;
}

/** imsg prints one JSON object (the last line) with messageGuid and sessionIdentifier. */
export function parseSendOutput(stdout: string): BalloonSent {
  const line = stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  let out: Record<string, unknown>;
  try {
    out = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new ImsgError(`imsg printed no JSON result (${line.slice(0, 120) || "no output"})`);
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof out[k] === "string" && out[k]) return out[k] as string;
    return "";
  };
  return { guid: pick("messageGuid", "guid", "message_id"), session: pick("sessionIdentifier", "session", "session_id") };
}

export function createImsg(options: { path: string; timeoutMs: number }): Imsg {
  return {
    async sendBalloon(request, signal) {
      const dir = await mkdtemp(join(tmpdir(), "clawcards-"));
      try {
        const urlFile = join(dir, "card.url");
        await writeFile(urlFile, request.url, { mode: 0o600 });
        const stdout = await new Promise<string>((resolve, reject) => {
          execFile(
            options.path,
            balloonArgs(request, urlFile),
            { timeout: options.timeoutMs, maxBuffer: 1024 * 1024, signal, windowsHide: true },
            (error, out, err) => {
              if (!error) return resolve(out);
              const code = (error as NodeJS.ErrnoException).code;
              if (code === "ENOENT") {
                return reject(new ImsgError(`imsg not found at ${options.path}: install openclaw/imsg 0.22.0 or later, or set imsgPath`));
              }
              if (error.killed || code === "ABORT_ERR") {
                return reject(new ImsgError(`imsg send-balloon timed out or was cancelled; the card may still arrive`));
              }
              const detail = (err || out || error.message).trim().split("\n").slice(-3).join(" ").slice(0, 400);
              reject(new ImsgError(`imsg send-balloon failed: ${detail}`));
            },
          );
        });
        return parseSendOutput(stdout);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
