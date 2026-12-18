// Sending through `imsg send-balloon` (openclaw/imsg 0.22.0+). Always
// execFile with an argument list, never a shell. The card URL goes through a
// private temp file (--url-file): it can be several KB and needn't sit in
// the process list.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_NAME } from "./config.js";
export class ImsgError extends Error {
    /** The card may have been delivered anyway (timeout, cancel, unreadable result). */
    uncertain;
    constructor(message, options = {}) {
        super(message);
        this.name = "ImsgError";
        this.uncertain = options.uncertain ?? false;
    }
}
/** The argument list for one send (exported for tests). */
export function balloonArgs(request, urlFile) {
    const args = [
        "send-balloon", "--json", ...request.target.args,
        "--balloon-id", request.balloonId, "--url-file", urlFile,
        "--app-name", APP_NAME, "--summary", request.summary,
    ];
    if (request.session || request.replaceGuid) {
        if (!request.session || !request.replaceGuid)
            throw new ImsgError("an update needs both the session and the card's guid");
        args.push("--session", request.session, "--replace", request.replaceGuid);
    }
    return args;
}
/**
 * The last JSON object imsg printed, on one line or pretty-printed across
 * several, with log lines before or after it.
 */
function lastJsonObject(stdout) {
    const asObject = (text) => {
        try {
            const v = JSON.parse(text);
            return v && typeof v === "object" && !Array.isArray(v) ? v : null;
        }
        catch {
            return null;
        }
    };
    const lines = stdout.split("\n");
    for (let start = lines.length - 1; start >= 0; start--) {
        if (!lines[start].trimStart().startsWith("{"))
            continue;
        for (let end = start; end < lines.length; end++) {
            const v = asObject(lines.slice(start, end + 1).join("\n"));
            if (v)
                return v;
        }
    }
    return null;
}
/**
 * imsg's result after it exited 0: messageGuid and sessionIdentifier. Exit 0
 * means imsg handed the card to Messages, so a result we can't read is
 * uncertain, not a failure: the card may well have arrived.
 */
export function parseSendOutput(stdout) {
    const out = lastJsonObject(stdout);
    const shown = stdout.trim().slice(-120) || "no output";
    if (!out)
        throw new ImsgError(`imsg printed no JSON result (${shown})`, { uncertain: true });
    if (out.ok === false || typeof out.error === "string" || (out.error && typeof out.error === "object")) {
        const e = out.error;
        const message = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : JSON.stringify(out).slice(0, 200);
        throw new ImsgError(`imsg send-balloon failed: ${message}`);
    }
    const pick = (...keys) => {
        for (const k of keys)
            if (typeof out[k] === "string" && out[k])
                return out[k];
        return "";
    };
    const guid = pick("messageGuid", "guid", "message_id");
    if (!guid)
        throw new ImsgError(`imsg returned no message guid (${shown})`, { uncertain: true });
    return { guid, session: pick("sessionIdentifier", "session", "session_id") };
}
export function createImsg(options) {
    return {
        async sendBalloon(request, signal) {
            const dir = await mkdtemp(join(tmpdir(), "clawcards-"));
            try {
                const urlFile = join(dir, "card.url");
                await writeFile(urlFile, request.url, { mode: 0o600 });
                const stdout = await new Promise((resolve, reject) => {
                    execFile(options.path, balloonArgs(request, urlFile), { timeout: options.timeoutMs, maxBuffer: 1024 * 1024, signal, windowsHide: true }, (error, out, err) => {
                        if (!error)
                            return resolve(out);
                        const code = error.code;
                        if (code === "ENOENT") {
                            return reject(new ImsgError(`imsg not found at ${options.path}: install openclaw/imsg 0.22.0 or later, or set imsgPath`));
                        }
                        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
                            return reject(new ImsgError("imsg printed more output than expected; the card may still arrive", { uncertain: true }));
                        }
                        if (error.killed || code === "ABORT_ERR") {
                            return reject(new ImsgError("imsg send-balloon timed out or was cancelled; the card may still arrive", { uncertain: true }));
                        }
                        const detail = (err || out || error.message).trim().split("\n").slice(-3).join(" ").slice(0, 400);
                        reject(new ImsgError(`imsg send-balloon failed: ${detail}`));
                    });
                });
                return parseSendOutput(stdout);
            }
            finally {
                await rm(dir, { recursive: true, force: true });
            }
        },
    };
}
