// What a message asking for approval may not hold: text that shows as
// something other than what it says.

/**
 * Control characters other than tab and line breaks, and format characters
 * (invisible ones, direction overrides, tags), except the joiner inside emoji.
 */
export const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u0085\u2028\u2029]|(?!\u200D)\p{Cf}/u;
