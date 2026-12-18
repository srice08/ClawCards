export type Schema = {
    [keyword: string]: unknown;
};
/** Python's json.dumps(x, ensure_ascii=False) layout: ", " and ": " separators. */
export declare function pyShow(x: unknown): string;
/** Errors for `value` against `schema`, each as "<path>: <problem>". */
export declare function schemaErrors(value: unknown, schema: Schema, root?: Schema, path?: string): string[];
