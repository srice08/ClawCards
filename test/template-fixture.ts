// A synthetic approval template, shared by the template and plugin tests.
import type { Template } from "../src/templates.ts";

// Synthetic: an approval with a code, a one-line summary and up to 3 changes.
export const NO_CODE = String.raw`^(?![\s\S]*\[[A-Za-z0-9]{4}\])[^\n\r]*$`;
export const approval = (): Template => ({
  name: "approval",
  description: "Approve or decline a coded change",
  ttlMinutes: 60,
  vars: [
    { name: "code", type: "text", required: true, pattern: "[ACDEFGHJKMNPQRTUVWX3467]{4}", example: "K7QM" },
    { name: "summary", type: "text", required: true, maxLength: 40, pattern: NO_CODE, example: "Synthetic Air: 2 changes" },
    {
      name: "changes", type: "list", required: true, max: 3, example: [{ what: "SY 101", change: "9:40 → 10:15" }],
      fields: [{ name: "what", maxLength: 16, pattern: NO_CODE }, { name: "change", maxLength: 40, pattern: NO_CODE }],
    },
  ],
  card: {
    v: 2,
    minRenderer: 2,
    id: "approval-{{code}}",
    summary: "[{{code}}] {{summary}}",
    body: [
      { type: "header", title: "[{{code}}] {{summary}}" },
      { $each: "changes", node: { type: "kv", key: "{{item.what}}", value: "{{item.change}}" } },
    ],
    actions: [
      { id: "approve-{{code}}", label: "Approve", kind: "choice" },
      { id: "decline-{{code}}", label: "Decline", kind: "choice" },
    ],
  },
});

/** The same template as an agent may save it: no patterns (those are for pinned ones). */
export const unpinned = (name = "my-approval"): Template => {
  const t = approval();
  t.name = name;
  t.description = "Mine";
  for (const v of t.vars) {
    delete v.pattern;
    for (const f of v.fields ?? []) delete f.pattern;
  }
  return t;
};
