// One lock per card id, for the whole process: a tool call and a card going
// after its reply (after-reply.ts) both read a card's record, send, then write
// it again, and must not interleave. Module-level, so a second registration
// (a config change) shares it with the first.
const tails = new Map();
/** Runs `work` after any earlier work on the same card id has finished. */
export function withCardLock(key, work) {
    const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => { });
    tails.set(key, tail);
    void tail.then(() => tails.get(key) === tail && tails.delete(key));
    return run;
}
