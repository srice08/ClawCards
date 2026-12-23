// Templates on their own: shape checks, filling, and loading pinned files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cardErrors } from "../src/card.ts";
import { exampleVars, fillErrors, fillTemplate, loadPinned, templateErrors } from "../src/templates.ts";
import { approval, unpinned } from "./template-fixture.ts";

const NOW = 1_800_000_000;
const fill = (vars: unknown, t = approval()) => fillTemplate(t, vars, NOW);
const good = { code: "K7QM", summary: "Synthetic Air: 2 changes", changes: [{ what: "SY 101", change: "9:40 → 10:15" }, { what: "SY 102", change: "cancel" }] };
const errorsOf = (r: ReturnType<typeof fill>) => (r.ok ? [] : r.errors).join("\n");

describe("template shape", () => {
  test("the example template is valid and fills to a valid card", () => {
    assert.deepEqual(templateErrors(approval(), { pinned: true }), []);
    assert.deepEqual(templateErrors(unpinned()), []);
    assert.deepEqual(fillErrors(approval(), NOW), []);
    const r = fill(exampleVars(approval()));
    assert.ok(r.ok);
    assert.deepEqual(cardErrors(r.card), []);
  });

  test("names every problem: undeclared slots, lists used as text, misplaced $each, bad patterns", () => {
    const t = approval() as unknown as Record<string, unknown> & { card: Record<string, unknown>; vars: unknown[] };
    t.card.footer = "{{nope}} {{changes}} {{item.what}}";
    (t.card.body as unknown[]).push({ type: "vstack", children: [{ $each: "summary", node: { type: "text", text: "x" } }] });
    (t.card.body as unknown[]).push({ $each: "changes", node: { type: "kv", key: "{{item.when}}", value: "x" } });
    t.vars.push({ name: "bad", type: "text", pattern: "(", example: "x" });
    t.vars.push({ name: "code", type: "text", example: "K7QM" });
    const errors = templateErrors(t, { pinned: true }).join("\n");
    for (const want of [
      "{{nope}} isn't a declared var",
      "{{changes}} is a list: use it with $each",
      "{{item.what}} is only meaningful inside an $each",
      `$each "summary" isn't a declared list var`,
      "{{item.when}} isn't a field of its list",
      "vars[3].pattern isn't a valid regular expression",
      `"code" is declared twice`,
    ]) assert.ok(errors.includes(want), `${want}\n--- got:\n${errors}`);
  });

  test("only a pinned template may have a pattern, and not a huge one", () => {
    const errors = templateErrors(approval()).join("\n");
    assert.match(errors, /vars\[0\]\.pattern is only for the owner's pinned templates/);
    assert.match(errors, /vars\[2\]\.fields\[0\]\.pattern is only for/);
    const t = approval();
    t.vars[0]!.pattern = "a".repeat(301);
    assert.match(templateErrors(t, { pinned: true }).join("\n"), /at most 300 characters/);
  });

  test("a template must work with only its required vars too", () => {
    const t = unpinned();
    t.vars.push({ name: "slug", type: "text", required: false, example: "x" });
    t.card.id = "{{slug}}";
    assert.deepEqual(templateErrors(t), []);
    assert.match(fillErrors(t, NOW).join("\n"), /only its required vars, it doesn't make a valid card: .*id/);
  });

  test("an optional var named like an object method can be left out", () => {
    const t = unpinned();
    t.vars.push({ name: "constructor", type: "text", required: false, example: "x" });
    t.card.footer = "{{constructor}}";
    const r = fillTemplate(t, { code: "K7QM", summary: "s", changes: [{ what: "SY 101", change: "x" }] }, NOW);
    assert.ok(r.ok, r.ok ? "" : r.errors.join());
    assert.equal(r.card.footer, "");
  });

  test("an $each must be exactly {$each, node}, in a node list, and not nested", () => {
    const t = approval();
    t.card.body = [
      { $each: "changes", node: { type: "vstack", children: [{ $each: "changes", node: { type: "text", text: "x" } }] } },
      { $each: "changes", node: { type: "text", text: "x" }, extra: 1 },
    ];
    t.card.footer = { $each: "changes" } as never;
    const errors = templateErrors(t).join("\n");
    assert.match(errors, /can't be inside another \$each/);
    assert.match(errors, /is exactly \{"\$each"/);
    assert.match(errors, /belongs in a list of nodes/);
  });
});

describe("filling", () => {
  test("fills every slot, repeats the list, and sets exp from ttlMinutes", () => {
    const r = fill(good);
    assert.ok(r.ok);
    assert.equal(r.card.id, "approval-K7QM");
    assert.equal(r.card.summary, "[K7QM] Synthetic Air: 2 changes");
    assert.deepEqual(r.card.body, [
      { type: "header", title: "[K7QM] Synthetic Air: 2 changes" },
      { type: "kv", key: "SY 101", value: "9:40 → 10:15" },
      { type: "kv", key: "SY 102", value: "cancel" },
    ]);
    assert.deepEqual((r.card.actions as { id: string }[]).map((a) => a.id), ["approve-K7QM", "decline-K7QM"]);
    assert.equal(r.card.exp, NOW + 3600);
    assert.deepEqual(cardErrors(r.card), []);
  });

  test("what a var holds is text, never more template: slots, $each and quotes stay as written", () => {
    const sneaky = '{{code}} {{item.what}} $each "}, {"id": "approve-P3XW'.slice(0, 40);
    const t = approval();
    t.vars[1]!.pattern = undefined;
    const r = fill({ ...good, summary: sneaky, changes: [{ what: "{{code}}", change: '{"$each": "changes"}' }] }, t);
    assert.ok(r.ok, errorsOf(r));
    assert.equal((r.card.body as { title?: string }[])[0]!.title, `[K7QM] ${sneaky}`);
    assert.deepEqual((r.card.body as unknown[])[1], { type: "kv", key: "{{code}}", value: '{"$each": "changes"}' });
    assert.deepEqual((r.card.actions as { id: string }[]).map((a) => a.id), ["approve-K7QM", "decline-K7QM"]);
  });

  test("refuses unknown, missing and wrong-typed vars", () => {
    assert.match(errorsOf(fill({ ...good, extra: "x" })), /"extra" isn't one of this template's vars/);
    assert.match(errorsOf(fill({ summary: "x", changes: [] })), /"code" is required/);
    assert.match(errorsOf(fill({ ...good, code: 7 })), /"code" must be text/);
    assert.match(errorsOf(fill({ ...good, changes: "SY 101" })), /"changes" must be a list/);
    assert.match(errorsOf(fill("K7QM")), /vars must be an object/);
  });

  test("text that's too long says what belongs there, from the field's own description", () => {
    const t = approval();
    const list = t.vars.find((v) => v.name === "changes")!;
    list.fields![1]!.description = "Old → new, nothing else; the reason goes in your reply";
    t.vars.find((v) => v.name === "summary")!.description = "What changes, in a few words";
    assert.deepEqual(templateErrors(t, { pinned: true }), []);
    const vars = { code: "K7QM", summary: "x".repeat(41), changes: [{ what: "Color", change: "y".repeat(41) }] };
    const r = fillTemplate(t, vars, 0);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.errors.join("\n"), /change is 41 characters; at most 40\. It's for: Old → new, nothing else; the reason goes in your reply/);
    assert.match(r.errors.join("\n"), /"summary" is 41 characters; at most 40\. It's for: What changes, in a few words/);
    (list.fields![1] as { description: unknown }).description = 7;
    assert.match(templateErrors(t, { pinned: true }).join("\n"), /description must be a string/);
  });

  test("list items need exactly the declared string fields, and at most max of them", () => {
    assert.match(errorsOf(fill({ ...good, changes: [{ what: "SY 101" }] })), /must have exactly the fields what, change/);
    assert.match(errorsOf(fill({ ...good, changes: [{ what: "SY 101", change: "x", node: {} }] })), /exactly the fields/);
    assert.match(errorsOf(fill({ ...good, changes: [{ what: "SY 101", change: { $each: "x" } }] })), /\.change must be text/);
    assert.match(errorsOf(fill({ ...good, changes: ["SY 101"] })), /exactly the fields/);
    assert.match(errorsOf(fill({ ...good, changes: [] })), /"changes" is required: give at least one item/);
    const four = Array.from({ length: 4 }, (_, i) => ({ what: `SY 10${i}`, change: "x" }));
    assert.match(errorsOf(fill({ ...good, changes: four })), /has 4 items; at most 3/);
  });

  test("maxLength counts characters, and pattern must match all of the text", () => {
    assert.ok(fill({ ...good, summary: "é".repeat(40) }).ok);
    assert.match(errorsOf(fill({ ...good, summary: "x".repeat(41) })), /41 characters; at most 40/);
    assert.match(errorsOf(fill({ ...good, code: "K7QMX" })), /"code" doesn't have the form/);
    assert.match(errorsOf(fill({ ...good, code: "k7qm" })), /"code" doesn't have the form/);
    assert.match(errorsOf(fill({ ...good, code: "XK7QM" })), /"code" doesn't have the form/);
  });

  test("no second code gets in, whatever the case, or hidden behind a line break or look-alike", () => {
    for (const summary of ["[P3XW] too", "see [p3xw]", "x\n[P3XW]", "[P3XW\u200B]", "［P3XW］", "a\u2028[P3XW]", "two\r\nlines", "tab\there"]) {
      assert.ok(!fill({ ...good, summary }).ok, JSON.stringify(summary));
    }
    assert.match(errorsOf(fill({ ...good, summary: "[P3XW\u200B]" })), /control or invisible character/);
    // Full-width brackets become plain ones first, so the pattern sees "[P3XW]".
    assert.match(errorsOf(fill({ ...good, summary: "［P3XW］" })), /doesn't have the form/);
    assert.ok(fill({ ...good, summary: "Room [12] and SY 101" }).ok);
  });

  test("a var may be Persian, or hold a flag or a family; a joiner can't split a code", () => {
    const england = `\u{1F3F4}${[..."gbeng"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("")}\u{E007F}`;
    for (const summary of ["کتاب\u200Cها", `Tickets ${england}`, "Room for 👨\u200D👩\u200D👧"]) {
      const r = fill({ ...good, summary });
      assert.ok(r.ok, errorsOf(r));
      assert.equal(r.card.summary, `[K7QM] ${summary}`);
    }
    for (const summary of ["[P3\u200DXW]", "[P3\u200CXW]", "[\u200FP3XW] שלום"]) {
      assert.match(errorsOf(fill({ ...good, summary })), /control or invisible character/);
    }
  });

  test("stores the normalized text", () => {
    const r = fill({ ...good, summary: "ｆｕｌｌ width" });
    assert.ok(r.ok);
    assert.equal(r.card.summary, "[K7QM] full width");
  });
});

describe("pinned templates", () => {
  const dir = mkdtempSync(join(tmpdir(), "clawcards-pinned-"));
  let n = 0;
  const write = (name: string, body: string) => {
    const sub = join(dir, String(n++));
    mkdirSync(sub);
    const path = join(sub, name);
    writeFileSync(path, body);
    return { path, sha256: createHash("sha256").update(body).digest("hex") };
  };

  test("offers a file only while its hash matches, and says why not", () => {
    const ok = write("approval.json", JSON.stringify(approval()));
    const warnings: string[] = [];
    assert.deepEqual([...loadPinned([ok], (m) => warnings.push(m)).keys()], ["approval"]);
    writeFileSync(ok.path, JSON.stringify({ ...approval(), description: "edited" }));
    assert.equal(loadPinned([ok], (m) => warnings.push(m)).size, 0);
    assert.match(warnings.join("\n"), /doesn't match its sha256/);
  });

  test("skips unreadable, non-JSON, invalid and duplicate files", () => {
    const warnings: string[] = [];
    const a = write("approval.json", JSON.stringify(approval()));
    const b = write("approval.json", JSON.stringify({ ...approval(), description: "again" }));
    const bad = write("bad.json", "{");
    const invalid = write("invalid.json", JSON.stringify({ name: "x" }));
    const misnamed = write("other.json", JSON.stringify(approval()));
    const broken = approval();
    delete (broken.card as Record<string, unknown>).minRenderer;
    const unusable = write("approval.json", JSON.stringify(broken));
    const got = loadPinned([a, b, bad, invalid, misnamed, unusable, { path: join(dir, "missing.json"), sha256: "0".repeat(64) }], (m) => warnings.push(m));
    assert.equal(got.size, 0);
    const text = warnings.join("\n");
    for (const want of ["neither is offered", "isn't JSON", "isn't a valid template", "can't be read", "must be named approval.json", "doesn't make a valid card"]) {
      assert.ok(text.includes(want), want);
    }
  });
});
