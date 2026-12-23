// What a message asking for approval may not hold: text that shows as
// something other than what it says. Invisible characters are refused unless
// they're where ordinary writing puts them; direction overrides always are.

/** Controls, but for tab and line breaks, and the separators that show as breaks. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/u;

/**
 * Scripts whose spelling uses invisible characters: the non-joiner in Persian
 * and Urdu, both joiners in Indic scripts, a break between words that have no
 * space between them in Khmer, Thai, Lao and Burmese.
 */
const JOINING = ["Arabic", "Syriac", "Mongolian", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil", "Telugu",
  "Kannada", "Malayalam", "Sinhala", "Khmer", "Thai", "Lao", "Myanmar", "Tibetan"].map((s) => `\\p{Script=${s}}`).join("");
const tags = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");

/** Format characters in their ordinary places. What's left over of them is refused. */
const ORDINARY = new RegExp([
  // Beside a letter that uses them, on either side: Persian also puts one after a Latin word.
  `(?<=[${JOINING}])[\\u200B-\\u200D]|[\\u200B-\\u200D](?=[${JOINING}])`,
  // Emoji made of several: a family, a profession, a rainbow flag.
  "(?<=\\p{Extended_Pictographic}[\\uFE0F\\u{1F3FB}-\\u{1F3FF}]?)\\u200D(?=\\p{Extended_Pictographic})",
  // England, Scotland and Wales: a flag, then letters nobody sees. Only these three: any others could spell a message.
  `\\u{1F3F4}(?:${["gbeng", "gbsct", "gbwls"].map(tags).join("|")})\\u{E007F}`,
  // Arabic number and verse signs, which do show.
  "[\\u0600-\\u0605\\u06DD\\u070F\\u0890\\u0891\\u08E2]",
].join("|"), "gu");

const RTL = "[\\p{Script=Hebrew}\\p{Script=Arabic}\\p{Script=Syriac}\\p{Script=Thaana}\\p{Script=Nko}]";
const isRtl = new RegExp(RTL, "u");
/** Marks that act as an unseen letter of one direction: LRM, RLM, ALM. */
const MARK = "\\u200E\\u200F\\u061C";
const marks = new RegExp(`[${MARK}]`, "gu");
const LTR = `(?!${RTL})[\\p{L}\\p{N}]`;
/** A mark with a left-to-right letter or digit on each side, and no space or right-to-left letter between them. */
const markInWord = new RegExp(`${LTR}[^\\p{L}\\p{N}\\s${MARK}]*[${MARK}][^\\p{L}\\p{N}\\s]*${LTR}`, "u");

/**
 * Whether a line's direction marks only do what Hebrew and Arabic need them
 * for: putting the punctuation of a foreign word or a number on its proper
 * side. The line has to read right to left without them: it starts with such a
 * word, or half its words are. And none may be inside a word or number, whose
 * parts it would swap: "100.50" would show as "50.100".
 */
function marksFit(line: string): boolean {
  const words = (line.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((w) => /\p{L}/u.test(w));
  const rtl = words.filter((w) => isRtl.test(w)).length;
  return rtl > 0 && (isRtl.test(words[0]!) || rtl * 2 >= words.length) && !markInWord.test(line);
}

/** Whether `text` holds something its reader can't see, or shows in another order than it's written. */
export function hasHidden(text: string): boolean {
  if (CONTROL.test(text)) return true;
  const left = text.replace(ORDINARY, "");
  if (!/\p{Cf}/u.test(left)) return false;
  return left.split(/[\r\n]+/).some((line) => /\p{Cf}/u.test(line.replace(marks, "")) || (line.search(marks) >= 0 && !marksFit(line)));
}

/** The same for a value that's one line and may be matched against a pattern: no breaks, tabs or direction marks either. */
export const hasUnseen = (text: string): boolean => /[\t\r\n]/.test(text) || text.search(marks) >= 0 || hasHidden(text);
