// Chat targets: what the agent or config names, how imsg takes it, and a key
// for deciding whether two names are the same chat. Accepts the iMessage
// channel's forms (extensions/imessage/src/targets.ts in OpenClaw):
// chat_id:N, chat_guid:…, chat_identifier:…, an optional service prefix
// (imessage:, sms:, auto:, any:) and a bare handle or chat guid.

export type ChatTarget = {
  /** As given, trimmed: what we store and show. */
  raw: string;
  /** Arguments for `imsg send-balloon`. */
  args: string[];
  /** Equal keys name the same chat. */
  key: string;
};

const SERVICE = /^(imessage|sms|auto|any|rcs):/i;

export function normalizeHandle(handle: string): string {
  const h = handle.trim().replace(/^tel:/i, "");
  if (/^[+\d\s().-]+$/.test(h)) return h.replace(/[\s().-]/g, "");
  return h.toLowerCase();
}

/** Key for a chat guid or identifier: DMs by handle, whatever the service prefix. */
export function chatKey(id: string): string {
  // Guids look like "iMessage;-;+15551234567" (DM) or "any;+;chat123" (group).
  const dm = id.split(";-;");
  if (dm.length === 2 && dm[1]) return `dm:${normalizeHandle(dm[1])}`;
  const group = id.split(";+;");
  if (group.length === 2 && group[1]) return `group:${group[1].toLowerCase()}`;
  return isGroupId(id) ? `group:${id.toLowerCase()}` : `dm:${normalizeHandle(id)}`;
}

/** A group chat's identifier (chat123…, or 32 hex digits), not a handle. */
const isGroupId = (id: string) => /^chat[0-9a-z]+$/i.test(id) || /^[0-9a-f]{32}$/i.test(id);

export function parseChatTarget(input: string): ChatTarget | null {
  const raw = input.trim();
  // The service prefix is a routing hint only: imessage:chat_id:5 is chat_id:5.
  const bare = raw.replace(SERVICE, "").trim();
  if (!bare) return null;
  const lower = bare.toLowerCase();
  if (lower.startsWith("chat_id:")) {
    const id = bare.slice("chat_id:".length).trim();
    return /^\d+$/.test(id) ? { raw, args: ["--chat-id", id], key: `rowid:${id}` } : null;
  }
  for (const prefix of ["chat_guid:", "chat_identifier:"]) {
    if (lower.startsWith(prefix)) {
      const id = bare.slice(prefix.length).trim();
      return id ? { raw, args: ["--chat", id], key: chatKey(id) } : null;
    }
  }
  // A guid passes through, with a DM's handle normalized; a bare handle goes
  // as the DM's chat identifier.
  if (bare.includes(";")) {
    const dm = bare.split(";-;");
    const guid = dm.length === 2 && dm[1] ? `${dm[0]};-;${normalizeHandle(dm[1])}` : bare;
    return { raw, args: ["--chat", guid], key: chatKey(bare) };
  }
  if (isGroupId(bare)) return { raw, args: ["--chat", bare], key: chatKey(bare) };
  const handle = normalizeHandle(bare);
  return { raw, args: ["--chat", handle], key: `dm:${handle}` };
}
