// What counts as hidden text in a message or a template's var (src/hidden.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hasHidden, hasUnseen } from "../src/hidden.ts";

const tag = (s: string) => [...s].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
const flag = (region: string) => `\u{1F3F4}${tag(region)}\u{E007F}`;

const show = (s: string) => JSON.stringify(s).replace(/[^\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

describe("ordinary text isn't hidden text", () => {
  const plain: Record<string, string> = {
    "plain text with tabs and breaks": "Approve [K7QM]?\r\n\t- one\n\t- two",
    "Persian: the non-joiner inside a word": "می\u200Cخواهم کتاب\u200Cها را بخرم [K7QM]",
    "Persian: after a Latin word": "PDF\u200Cها را بفرستم؟",
    "Hindi: both joiners": "क्\u200Dष और क्\u200Cष",
    "Khmer: breaks between words": "ខ្ញុំ\u200Bចង់\u200Bទិញ",
    "England, Scotland, Wales": `${flag("gbeng")} 2 - 1 ${flag("gbsct")}, ${flag("gbwls")} away`,
    "emoji made of several": "👩\u200D⚕️ 👨🏽\u200D👩🏽\u200D👧 🏳️\u200D🌈 🏴\u200D☠️ ❤️\u200D🔥 🧑🏻\u200D🤝\u200D🧑🏿",
    "Arabic verse and number signs": "\u06DD١٢ \u0601٣",
    "Hebrew: a mark after a foreign word's punctuation": "למדתי שפת C++\u200F היום",
    "Hebrew: at the end of a line": "לחצו על Settings\u200F.\nתודה",
    "Hebrew: before a line that starts with a foreign word": "\u200FiPhone חדש",
    "Hebrew: marks around a phone number": "התקשרו ל\u200E+1 555-0100\u200E עכשיו",
    "Hebrew: between a foreign word and the code": "לקנות C++\u200F? [K7QM]",
    "Arabic: its own mark": "السعر 50%\u061C.",
  };
  for (const [name, text] of Object.entries(plain)) test(name, () => assert.equal(hasHidden(text), false, show(text)));
});

describe("text that shows as something it isn't is refused", () => {
  const bad: Record<string, string> = {
    "an override": "Pay \u202E001$\u202C",
    "a left-to-right override": "Pay \u202D100\u202C",
    "an embedding": "\u202Babc\u202C",
    "an isolate, even in Hebrew": "שלום \u2067abc\u2069 עולם",
    "an override in Hebrew": "שלום \u202Eabc\u202C",
    "a space nobody sees": "Pay\u200B100",
    "a non-joiner in Latin text": "[K7\u200CQM]",
    "a joiner in Latin text": "[K7\u200DQM]",
    "a joiner after one emoji and before a word": "👩\u200Dapprove",
    "a soft hyphen": "app\u00ADrove",
    "a word joiner": "a\u2060b",
    "a byte order mark": "\uFEFFhi",
    "a message in tags": `hi ${tag("pay bob")}`,
    "a message in a flag's tags": `\u{1F3F4}${tag("paybob")}\u{E007F}`,
    "a flag with no end": `\u{1F3F4}${tag("gbeng")}`,
    "a direction mark in English": "Pay 10\u200F-\u200F20",
    "one Hebrew word doesn't make an English line read right to left": "\u200FMove it from Checking ל Savings",
    "a mark that swaps numbers in Hebrew": "שלם 100\u200F.\u200F50",
    "a mark that cuts a code in Hebrew": "אישור [K7\u200FQM]",
    "a mark beside a sign inside a word in Hebrew": "שלם 5\u200F-10",
    "a mark on another line than the Hebrew": "שלום\nPay 10\u200F-20",
    "a bell": "hi\u0007",
    "a line separator": "a\u2028b",
  };
  for (const [name, text] of Object.entries(bad)) test(name, () => assert.equal(hasHidden(text), true, show(text)));

  test("a long run of marks is judged quickly", () => {
    const start = performance.now();
    assert.equal(hasHidden(`ש a${"\u200F.".repeat(50_000)}`), false);
    assert.equal(hasHidden(`ש ${"a\u200F".repeat(50_000)}`), true);
    assert.ok(performance.now() - start < 2000);
  });
});

describe("a template's var", () => {
  test("may have the joiners and flags its words need", () => {
    for (const text of ["کتاب\u200Cها", flag("gbeng"), "👩\u200D⚕️"]) assert.equal(hasUnseen(text), false, show(text));
  });
  test("may not have breaks, or marks that could hide a code from a pattern", () => {
    for (const text of ["a\nb", "a\tb", "[P3XW\u200B]", "[P3\u200DXW]", "[\u200FP3XW] שלום", "C++\u200F היום"]) assert.equal(hasUnseen(text), true, show(text));
  });
});
