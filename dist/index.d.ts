import type { PluginApi } from "./host.ts";
export declare const PLUGIN_ID = "clawcards";
declare const plugin: {
    id: string;
    name: string;
    description: string;
    configSchema: {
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
    register(api: PluginApi): void;
};
export default plugin;
