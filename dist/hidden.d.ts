/** Whether `text` holds something its reader can't see, or shows in another order than it's written. */
export declare function hasHidden(text: string): boolean;
/** The same for a value that's one line and may be matched against a pattern: no breaks, tabs or direction marks either. */
export declare const hasUnseen: (text: string) => boolean;
