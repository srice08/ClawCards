/** Runs `work` after any earlier work on the same card id has finished. */
export declare function withCardLock<T>(key: string, work: () => Promise<T>): Promise<T>;
