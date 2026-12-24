import type { AnswerSource } from "./chatdb.ts";
/** The first imsg with send-balloon. */
export declare const MIN_IMSG = "0.22.0";
export type Check = {
    ok: boolean;
    what: string;
    fix?: string;
};
export type DoctorDeps = {
    platform: string;
    /** Runs `imsg status --json`: what it printed. Rejects when it can't run. */
    imsgStatus: (path: string) => Promise<string>;
    openDb: (path: string) => Promise<Pick<AnswerSource, "latest" | "close">>;
};
export declare function doctor(raw: Record<string, unknown> | undefined, deps?: DoctorDeps): Promise<Check[]>;
export declare function report(checks: Check[]): string;
