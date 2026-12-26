// What older gateways (2026.10.4 is the oldest supported) offer in place of
// the calls we'd rather use. Chosen by what's there, not by version.

import type { KeyedStore, PluginApi, SessionEvents } from "./host.ts";

/** Longer than an agent is usually busy: until its turn starts, only the gateway's memory holds the answer. */
const SETTLE_MS = 10 * 60_000;

/**
 * Starts a turn for an agent, or null if this gateway has no way to.
 *
 * The older way is the one OpenClaw's Slack channel used for button clicks:
 * queue an event for the session, then ask for an immediate run. The gateway
 * waits and retries while the agent is busy, but never reports how the turn
 * went. So "settled" is only a ten-minute wait, and its status is "unknown": if
 * the gateway stops within it, the answer is still open and the agent is told
 * again at the next start. After it, the watcher looks at the card instead.
 */
export function sessionEvents(
  system: PluginApi["runtime"]["system"],
  sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref()),
): SessionEvents | null {
  if (system.enqueueSessionEvent) return { enqueueSessionEvent: system.enqueueSessionEvent };
  const { enqueueSystemEvent, requestHeartbeat } = system;
  if (!enqueueSystemEvent || !requestHeartbeat) return null;
  return {
    enqueueSessionEvent(text, { agentId, sessionKey, deliveryContext }) {
      const queued = enqueueSystemEvent(text, {
        agentId, sessionKey, contextKey: "clawcards:answer", ...(deliveryContext ? { deliveryContext } : {}),
      });
      if (!queued) {
        return {
          accepted: Promise.resolve({ ok: false, error: "the gateway didn't queue it" }),
          settled: Promise.resolve({ status: "failed" }),
        };
      }
      requestHeartbeat({
        source: "hook", intent: "immediate", reason: "hook:clawcards", agentId, sessionKey, heartbeat: { target: "last" },
      });
      return {
        accepted: Promise.resolve({ ok: true }),
        settled: sleep(SETTLE_MS).then(() => ({ status: "unknown" })),
      };
    },
  };
}

export function openStore<T>(
  state: PluginApi["runtime"]["state"],
  options: { namespace: string; maxEntries: number; defaultTtlMs?: number },
): KeyedStore<T> {
  if (state.openKeyedStoreV2) return state.openKeyedStoreV2<T>(options);
  if (state.openKeyedStore) return state.openKeyedStore<T>(options);
  throw new Error("this OpenClaw version has no plugin state store; ClawCards needs 2026.10.4 or later");
}
