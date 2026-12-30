export declare const APP_NAME = "ClawCards";
export declare const MESSAGES_BUNDLE_ID = "com.quietnebula.clawcards.messages";
export declare const BALLOON_PREFIX = "com.apple.messages.MSMessageExtensionBalloonPlugin:";
/** The Apple Team ID of ClawCards on the App Store (and TestFlight). */
export declare const DEFAULT_TEAM_ID = "57XDD4HMEP";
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
    pinnedTemplates: {
        path: string;
        sha256: string;
    }[];
};
export type ParsedConfig = {
    ok: true;
    config: Config;
} | {
    ok: false;
    problems: string[];
};
/** A path with a leading ~/ as the home folder. */
export declare const expandHome: (path: string) => string;
export declare function parseConfig(raw: Record<string, unknown> | undefined): ParsedConfig;
/** openclaw.plugin.json's configSchema; test/plugin.test.ts checks they match. */
export declare const configSchema: {
    readonly type: "object";
    readonly additionalProperties: false;
    readonly properties: {
        readonly teamId: {
            readonly type: "string";
            readonly pattern: "^[A-Z0-9]{10}$";
            readonly description: "Only for your own build of the ClawCards app: its Apple Team ID. Default: the App Store app's.";
        };
        readonly balloonId: {
            readonly type: "string";
            readonly description: "Full balloon id, overriding teamId: com.apple.messages.MSMessageExtensionBalloonPlugin:<TEAMID>:<bundle id>.";
        };
        readonly imsgPath: {
            readonly type: "string";
            readonly description: "imsg binary (openclaw/imsg 0.22.0 or later, with `imsg launch` running). Default: imsg on PATH.";
        };
        readonly recipients: {
            readonly type: "array";
            readonly items: {
                readonly type: "string";
            };
            readonly description: "Chats a card may be sent to besides the iMessage conversation the agent is in: handles, chat_guid:…, chat_identifier:… or chat_id:….";
        };
        readonly sendTimeoutSeconds: {
            readonly type: "number";
            readonly minimum: 5;
            readonly maximum: 300;
            readonly description: "Default 30.";
        };
        readonly owners: {
            readonly type: "array";
            readonly items: {
                readonly type: "string";
            };
            readonly description: "Phone numbers (with country code, +1…) or email addresses whose answers count when a card is sent to a group chat. In a direct chat, the person the card was sent to can answer.";
        };
        readonly chatDbPath: {
            readonly type: "string";
            readonly description: "Messages' database, read for answers. Default ~/Library/Messages/chat.db.";
        };
        readonly pollSeconds: {
            readonly type: "number";
            readonly minimum: 1;
            readonly maximum: 60;
            readonly description: "How often to look for answers. Default 2.";
        };
        readonly pinnedTemplates: {
            readonly type: "array";
            readonly items: {
                readonly type: "object";
                readonly additionalProperties: false;
                readonly required: readonly ["path", "sha256"];
                readonly properties: {
                    readonly path: {
                        readonly type: "string";
                        readonly description: "A template file (JSON).";
                    };
                    readonly sha256: {
                        readonly type: "string";
                        readonly pattern: "^[0-9a-fA-F]{64}$";
                        readonly description: "The file's sha256; the template is offered only while it matches.";
                    };
                };
            };
            readonly description: "The operator's card templates. The agent can use them but not change or delete them, and answers to their cards say so.";
        };
    };
};
