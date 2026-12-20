// Reads answers from Messages' chat.db, read-only. Ported from
// cardlib.results_since: a tap is a row with our balloon id
// whose associated_message_guid names the card. It's type 2 while it's
// its session's latest message and 3 once a later update replaces it; the
// original card also turns 3 but points at itself.

import type { TapRow } from "./answers.ts";
import { decodeCardUrl } from "./card.ts";
import { MAX_PAYLOAD, payloadUrl } from "./payload.ts";

export interface AnswerSource {
  /** The newest row id, where a first run starts. */
  latest(): number;
  /** Where to start to see everything dated from a time on (seconds since 1970). */
  startFor(seconds: number): number;
  /** Rows after `rowid`, oldest first. */
  after(rowid: number, limit: number): TapRow[];
  /** One answer row by its message guid. */
  find(guid: string): TapRow | undefined;
  close(): void;
}

const QUERY = `
  SELECT m.ROWID AS rowid, COALESCE(m.guid, '') AS guid,
         COALESCE(m.associated_message_guid, '') AS target,
         COALESCE(h.id, '') AS sender, c.ROWID AS chatRowid, COALESCE(c.guid, '') AS chatGuid,
         CASE WHEN m.date > 100000000000 THEN m.date / 1000000000 ELSE m.date END + 978307200 AS sentAt,
         CASE WHEN length(m.payload_data) <= ${MAX_PAYLOAD} THEN m.payload_data END AS payload,
         m.payload_data IS NULL AS empty, m.is_from_me AS fromMe,
         COALESCE(m.destination_caller_id, '') AS ownHandle
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  LEFT JOIN chat c ON c.ROWID = cmj.chat_id
  WHERE m.balloon_bundle_id = ? AND m.associated_message_type IN (2, 3)
    AND `;
const AFTER = `${QUERY} m.ROWID > ? ORDER BY m.ROWID, c.ROWID LIMIT ?`;
const BY_GUID = `${QUERY} m.guid = ? LIMIT 1`;

/** The card in a payload; null when there isn't one we can read. */
export function payloadCard(payload: unknown): Record<string, unknown> | null {
  if (!(payload instanceof Uint8Array)) return null;
  try {
    const card = decodeCardUrl(payloadUrl(payload));
    return typeof card === "object" && card !== null && !Array.isArray(card) ? card : null;
  } catch {
    return null; // malformed or oversized: someone else's data, not our error
  }
}

function toRow(r: Record<string, unknown>): TapRow {
  const target = String(r.target).split("/").at(-1)!;
  return {
    rowid: Number(r.rowid),
    guid: String(r.guid),
    answersGuid: target === r.guid ? "" : target,
    // Messages keeps a card the Mac sent as an association pointing at
    // itself. A card someone else sends looks the same, so only the Mac's.
    ...(r.fromMe && target !== "" && target === r.guid ? { self: true } : {}),
    sender: String(r.sender),
    chatRowid: r.chatRowid === null ? null : Number(r.chatRowid),
    chatGuid: String(r.chatGuid),
    sentAt: Number(r.sentAt),
    card: payloadCard(r.payload),
    ...(r.empty ? { empty: true } : {}),
    ...(r.fromMe ? { fromMe: true, ownHandle: String(r.ownHandle) } : {}),
  };
}

export async function openChatDb(path: string, balloonId: string): Promise<AnswerSource> {
  // Loaded on use: only the watcher needs SQLite, not the tools.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    const query = db.prepare(AFTER);
    const byGuid = db.prepare(BY_GUID);
    const max = db.prepare("SELECT COALESCE(MAX(ROWID), 0) AS latest FROM message");
    // Dates are nanoseconds since 2001, beyond a JS integer: compare in SQL.
    // By the first such row: old messages synced late have high row ids.
    const first = db.prepare("SELECT MIN(ROWID) AS first FROM message WHERE date >= (CAST(? AS INTEGER) - 978307200) * 1000000000");
    return {
      latest: () => Number(max.get()!.latest),
      startFor: (seconds) => {
        const row = first.get(Math.floor(seconds))!;
        return row.first === null ? Number(max.get()!.latest) : Number(row.first) - 1;
      },
      // One at a time, so a batch of large payloads is never all in memory.
      after: (rowid, limit) => Array.from(query.iterate(balloonId, rowid, limit), toRow),
      find: (guid) => {
        const r = byGuid.get(balloonId, guid);
        return r && toRow(r);
      },
      close: () => db.close(),
    };
  } catch (e) {
    db.close();
    throw e;
  }
}

/**
 * The guid of the chat with this row id (else its identifier), the way imsg
 * send-balloon resolves --chat-id: send-rich takes only --chat. Null when
 * there's no such chat.
 */
export async function chatGuidFor(path: string, rowid: number): Promise<string | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true, timeout: 500 });
  try {
    const row = db.prepare("SELECT COALESCE(NULLIF(guid, ''), chat_identifier, '') AS id FROM chat WHERE ROWID = ?").get(rowid);
    const id = row ? String(row.id) : "";
    return id || null;
  } finally {
    db.close();
  }
}
