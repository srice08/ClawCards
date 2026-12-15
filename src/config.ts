// Plugin config: plugins.entries.clawcards.config in openclaw.json. The
// gateway validates it against openclaw.plugin.json's configSchema before
// loading us; parseConfig repeats the checks so a bad value fails with a
// message that says how to fix it, and fills in defaults.

import { parseChatTarget } from "./targets.ts";

export const APP_NAME = "ClawCards";
export const MESSAGES_BUNDLE_ID = "com.quietnebula.clawcards.messages";
export const BALLOON_PREFIX = "com.apple.messages.MSMessageExtensionBalloonPlugin:";

export type Config = {
  /** Full balloon id: BALLOON_PREFIX + "<TEAMID>:" + MESSAGES_BUNDLE_ID. */
  balloonId: string;
  imsgPath: string;
  /** Chats a card may go to besides the conversation the agent is in. */
  recipients: string[];
  sendTimeoutMs: number;
};

export type ParsedConfig = { ok: true; config: Config } | { ok: false; problems: string[] };

const where = "plugins.entries.clawcards.config";

export function parseConfig(raw: Record<string, unknown> | undefined): ParsedConfig {
  const c = raw ?? {};
  const problems: string[] = [];
  const str = (key: string) => (typeof c[key] === "string" ? (c[key] as string).trim() : undefined);

  let balloonId = str("balloonId");
  const teamId = str("teamId");
  if (balloonId) {
    if (!balloonId.startsWith(BALLOON_PREFIX)) problems.push(`${where}.balloonId must start with ${BALLOON_PREFIX}`);
  } else if (teamId) {
    if (!/^[A-Z0-9]{10}$/.test(teamId)) problems.push(`${where}.teamId must be the app's 10-character Apple Team ID`);
    balloonId = `${BALLOON_PREFIX}${teamId}:${MESSAGES_BUNDLE_ID}`;
  } else {
    problems.push(`set ${where}.teamId to the ClawCards app's Apple Team ID (or ${where}.balloonId)`);
  }

  const recipients = c.recipients ?? [];
  if (!Array.isArray(recipients) || !recipients.every((r) => typeof r === "string" && r.trim())) {
    problems.push(`${where}.recipients must be a list of chat targets`);
  } else {
    for (const r of recipients as string[]) {
      if (!parseChatTarget(r)) problems.push(`${where}.recipients: "${r}" isn't a chat target (a handle, chat_guid:…, chat_identifier:… or chat_id:<number>)`);
    }
  }
  const timeout = c.sendTimeoutSeconds ?? 30;
  if (typeof timeout !== "number" || !(timeout >= 5 && timeout <= 300)) {
    problems.push(`${where}.sendTimeoutSeconds must be a number from 5 to 300`);
  }

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    config: {
      balloonId: balloonId!,
      imsgPath: str("imsgPath") || "imsg",
      recipients: (recipients as string[]).map((r) => r.trim()),
      sendTimeoutMs: (timeout as number) * 1000,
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
      description: "Apple Team ID of the ClawCards app; the balloon id is built from it.",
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
  },
} as const;
