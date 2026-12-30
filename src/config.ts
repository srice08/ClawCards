// Plugin config: plugins.entries.clawcards.config in openclaw.json. The
// gateway validates it against openclaw.plugin.json's configSchema before
// loading us; parseConfig repeats the checks so a bad value fails with a
// message that says how to fix it, and fills in defaults.

import { homedir } from "node:os";
import { normalizeHandle, parseChatTarget } from "./targets.ts";

export const APP_NAME = "ClawCards";
export const MESSAGES_BUNDLE_ID = "com.quietnebula.clawcards.messages";
export const BALLOON_PREFIX = "com.apple.messages.MSMessageExtensionBalloonPlugin:";

/** The Apple Team ID of ClawCards on the App Store (and TestFlight). */
export const DEFAULT_TEAM_ID = "57XDD4HMEP";

export type Config = {
  /** Full balloon id: BALLOON_PREFIX + "<TEAMID>:" + MESSAGES_BUNDLE_ID. */
  balloonId: string;
  imsgPath: string;
  /** Chats a card may go to besides the conversation the agent is in. */
  recipients: string[];
  sendTimeoutMs: number;
  /** In a group chat, only these people's answers count. */
  owners: string[];
  chatDbPath: string;
  pollMs: number;
  /** The operator's templates: offered only while each file's sha256 matches. */
  pinnedTemplates: { path: string; sha256: string }[];
};

export type ParsedConfig = { ok: true; config: Config } | { ok: false; problems: string[] };

const where = "plugins.entries.clawcards.config";

/** A path with a leading ~/ as the home folder. */
export const expandHome = (path: string) => path.replace(/^~(?=\/)/, () => homedir());

export function parseConfig(raw: Record<string, unknown> | undefined): ParsedConfig {
  const c = raw ?? {};
  const problems: string[] = [];
  const str = (key: string) => (typeof c[key] === "string" ? (c[key] as string).trim() : undefined);

  // A value of the wrong type is a problem, not a reason to use the default.
  if (c.balloonId !== undefined && typeof c.balloonId !== "string") problems.push(`${where}.balloonId must be text`);
  let balloonId = str("balloonId");
  if (balloonId) {
    if (!balloonId.startsWith(BALLOON_PREFIX)) problems.push(`${where}.balloonId must start with ${BALLOON_PREFIX}`);
  } else {
    const teamId = c.teamId === undefined ? DEFAULT_TEAM_ID : (str("teamId") ?? "");
    if (!/^[A-Z0-9]{10}$/.test(teamId)) problems.push(`${where}.teamId must be the app's 10-character Apple Team ID; leave it out for the App Store app`);
    balloonId = `${BALLOON_PREFIX}${teamId}:${MESSAGES_BUNDLE_ID}`;
  }

  const recipients = c.recipients ?? [];
  if (!Array.isArray(recipients) || !recipients.every((r) => typeof r === "string" && r.trim())) {
    problems.push(`${where}.recipients must be a list of chat targets`);
  } else {
    for (const r of recipients as string[]) {
      if (!parseChatTarget(r)) problems.push(`${where}.recipients: "${r}" isn't a chat target (a handle, chat_guid:…, chat_identifier:… or chat_id:<number>)`);
      else if (/^dm:\d+$/.test(parseChatTarget(r)!.key)) problems.push(`${where}.recipients: "${r}" needs its country code (+1…)`);
    }
  }
  const timeout = c.sendTimeoutSeconds ?? 30;
  if (typeof timeout !== "number" || !(timeout >= 5 && timeout <= 300)) {
    problems.push(`${where}.sendTimeoutSeconds must be a number from 5 to 300`);
  }

  const owners = c.owners ?? [];
  // Messages names people by +<country code><number> or email. A number
  // without the code never matches, and its answers would be dropped.
  if (!Array.isArray(owners) || !owners.every((o) => typeof o === "string" && /^(\+\d+|[^\s;:]+@[^\s;:]+)$/.test(normalizeHandle(o)))) {
    problems.push(`${where}.owners must be a list of phone numbers with their country code (+1…) or email addresses`);
  }
  const poll = c.pollSeconds ?? 2;
  if (typeof poll !== "number" || !(poll >= 1 && poll <= 60)) {
    problems.push(`${where}.pollSeconds must be a number from 1 to 60`);
  }

  const pinned = c.pinnedTemplates ?? [];
  const pinnedOk = Array.isArray(pinned) && pinned.every((t) =>
    typeof t === "object" && t !== null && !Array.isArray(t) &&
    Object.keys(t).sort().join() === "path,sha256" &&
    typeof (t as { path: unknown }).path === "string" && (t as { path: string }).path.trim() !== "" &&
    typeof (t as { sha256: unknown }).sha256 === "string" && /^[0-9a-fA-F]{64}$/.test((t as { sha256: string }).sha256));
  if (!pinnedOk) problems.push(`${where}.pinnedTemplates must be a list of {"path": "<file>", "sha256": "<64 hex digits>"}`);

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    config: {
      balloonId,
      imsgPath: expandHome(str("imsgPath") || "imsg"),
      recipients: (recipients as string[]).map((r) => r.trim()),
      sendTimeoutMs: (timeout as number) * 1000,
      owners: (owners as string[]).map((o) => o.trim()),
      chatDbPath: expandHome(str("chatDbPath") || "~/Library/Messages/chat.db"),
      pollMs: (poll as number) * 1000,
      pinnedTemplates: (pinned as { path: string; sha256: string }[]).map((t) => ({ path: t.path.trim(), sha256: t.sha256.toLowerCase() })),
    },
  };
}

/** openclaw.plugin.json's configSchema; test/plugin.test.ts checks they match. */
export const configSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    teamId: {
      type: "string",
      pattern: "^[A-Z0-9]{10}$",
      description: "Only for your own build of the ClawCards app: its Apple Team ID. Default: the App Store app's.",
    },
    balloonId: {
      type: "string",
      description: `Full balloon id, overriding teamId: ${BALLOON_PREFIX}<TEAMID>:<bundle id>.`,
    },
    imsgPath: {
      type: "string",
      description: "imsg binary (openclaw/imsg 0.22.0 or later, with `imsg launch` running). Default: imsg on PATH.",
    },
    recipients: {
      type: "array",
      items: { type: "string" },
      description:
        "Chats a card may be sent to besides the iMessage conversation the agent is in: handles, chat_guid:…, chat_identifier:… or chat_id:….",
    },
    sendTimeoutSeconds: { type: "number", minimum: 5, maximum: 300, description: "Default 30." },
    owners: {
      type: "array",
      items: { type: "string" },
      description:
        "Phone numbers (with country code, +1…) or email addresses whose answers count when a card is sent to a group chat. In a direct chat, the person the card was sent to can answer.",
    },
    chatDbPath: { type: "string", description: "Messages' database, read for answers. Default ~/Library/Messages/chat.db." },
    pollSeconds: { type: "number", minimum: 1, maximum: 60, description: "How often to look for answers. Default 2." },
    pinnedTemplates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "sha256"],
        properties: {
          path: { type: "string", description: "A template file (JSON)." },
          sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$", description: "The file's sha256; the template is offered only while it matches." },
        },
      },
      description: "The operator's card templates. The agent can use them but not change or delete them, and answers to their cards say so.",
    },
  },
} as const;
