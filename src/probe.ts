// A log-only probe for "the card follows the reply" (a planned change): for a
// while after each card is sent, it logs whether the gateway's hooks carry the
// ids that change would rely on. It changes nothing: every handler returns
// undefined, and it logs only true/false and the hook's own kind, never ids,
// chats or text.
//
// What it answers, per card: did before_tool_call carry a run id, and did the
// tool's execute see the same call id; then, for each reply payload and each
// sent message in that session, is it the card's run and does its text name
// the card's code.

import type { PluginLogger } from "./host.ts";

const WINDOW_MS = 5 * 60_000;
const MAX_LINES = 12;
const MAX_ENTRIES = 200;

type Watch = { runId: string | null; code: string | null; at: number; lines: number };

export type Probe = {
  beforeToolCall(event: { toolName?: string; runId?: string; toolCallId?: string }, ctx: { runId?: string; toolCallId?: string }): void;
  /** From clawcards_send, after a card is sent to the conversation the call came from. */
  sent(toolCallId: string, sessionKey: string | undefined, code: string | null): void;
  replyPayload(event: { payload?: { text?: string }; kind?: string; sessionKey?: string; runId?: string }, ctx: { sessionKey?: string; runId?: string }): void;
  messageSent(event: { success?: boolean; content?: string; sessionKey?: string; runId?: string }, ctx: { sessionKey?: string; runId?: string }): void;
};

/** Drops the oldest entries past the cap, and any older than the window. */
function prune<T extends { at: number }>(map: Map<string, T>, now: number) {
  for (const [k, v] of map) if (now - v.at > WINDOW_MS) map.delete(k);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
}

export function createProbe(logger: PluginLogger, now: () => number = Date.now): Probe {
  const runs = new Map<string, { runId: string | null; at: number }>();
  const watches = new Map<string, Watch>();
  const log = (w: Watch, line: string) => {
    if (w.lines >= MAX_LINES) return;
    w.lines += 1;
    logger.info(`clawcards probe: ${line}`);
  };
  const watching = (sessionKey: string | undefined): Watch | null => {
    if (!sessionKey) return null;
    const w = watches.get(sessionKey);
    if (!w || now() - w.at > WINDOW_MS) return null;
    return w;
  };
  const same = (w: Watch, runId: string | undefined) => (w.runId === null || !runId ? "unknown" : String(w.runId === runId));
  const hasCode = (w: Watch, text: unknown) => (w.code === null ? "n/a" : String(typeof text === "string" && text.includes(w.code)));

  // Diagnostics must never break a send or a reply: each method swallows its
  // own errors (an odd event, a logger that throws) and warns once.
  let warned = false;
  const safe = <A extends unknown[]>(f: (...a: A) => void) => (...a: A): void => {
    try {
      f(...a);
    } catch (e) {
      if (warned) return;
      warned = true;
      try {
        logger.warn(`clawcards: probe failed, ignored: ${(e as Error)?.message}`);
      } catch {
        // nothing left to tell
      }
    }
  };
  const probe: Probe = {
    beforeToolCall(event, ctx) {
      if (event.toolName !== "clawcards_send") return;
      const id = event.toolCallId ?? ctx.toolCallId;
      if (!id) return;
      prune(runs, now());
      runs.set(id, { runId: event.runId ?? ctx.runId ?? null, at: now() });
    },
    sent(toolCallId, sessionKey, code) {
      const call = runs.get(toolCallId);
      const w: Watch = { runId: call?.runId ?? null, code, at: now(), lines: 0 };
      log(w, `card sent: execute matched before_tool_call=${call !== undefined} runId=${w.runId !== null} session=${Boolean(sessionKey)}`);
      if (!sessionKey) return;
      prune(watches, now());
      watches.set(sessionKey, w);
    },
    replyPayload(event, ctx) {
      const w = watching(event.sessionKey ?? ctx.sessionKey);
      if (!w) return;
      const runId = event.runId ?? ctx.runId;
      log(w, `reply_payload_sending kind=${event.kind ?? "none"} runId=${Boolean(runId)} sameRun=${same(w, runId)} ctxRunAgrees=${!event.runId || !ctx.runId ? "unknown" : String(event.runId === ctx.runId)} hasCode=${hasCode(w, event.payload?.text)}`);
    },
    messageSent(event, ctx) {
      const w = watching(event.sessionKey ?? ctx.sessionKey);
      if (!w) return;
      const runId = event.runId ?? ctx.runId;
      log(w, `message_sent success=${event.success === true} runId=${Boolean(runId)} sameRun=${same(w, runId)} eventSession=${Boolean(event.sessionKey)} hasCode=${hasCode(w, event.content)}`);
    },
  };
  return {
    beforeToolCall: safe(probe.beforeToolCall),
    sent: safe(probe.sent),
    replyPayload: safe(probe.replyPayload),
    messageSent: safe(probe.messageSent),
  };
}
