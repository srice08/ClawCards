"""Tests for scripts/check-guide.py and validate_card.py.

Run: python3 -m unittest discover -s examples/tests

Each check is shown to fail on a guide broken on purpose, so a passing run
means the guide (docs/cards.md) matches the schema and code.
"""
import importlib.util
import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("check_guide", ROOT / "scripts/check-guide.py")
check_guide = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_guide)
sys.path.insert(0, str(ROOT / "examples"))
import cardlib  # noqa: E402
import validate_card  # noqa: E402

GUIDE = (ROOT / "docs/cards.md").read_text(encoding="utf-8")


class CheckGuideTests(unittest.TestCase):
    def broken(self, old, new, *fragments):
        """Replace `old` (which must occur) and expect errors containing each fragment."""
        self.assertIn(old, GUIDE, "test is stale: the guide no longer has this text")
        errors = check_guide.lint(ROOT, GUIDE.replace(old, new, 1))
        for fragment in fragments:
            self.assertTrue(any(fragment in e for e in errors), f"{fragment!r} not in {errors}")

    def test_repo_guide_passes(self):
        self.assertEqual(check_guide.lint(ROOT), [])

    def test_guide_documents_every_node_type(self):
        schema = cardlib.load_schema(2)
        for t in schema["$defs"]["node"]["properties"]["type"]["enum"]:
            self.assertIn(f"#### `{t}`", GUIDE)

    def test_missing_field_fails(self):
        self.broken("| `subtitle` | string | | |\n", "", "`row`': field `subtitle` is in the schema")

    def test_invented_field_fails(self):
        self.broken("| `trailing` | string | | Short text on the right. |",
                    "| `trailing` | string | | Short text on the right. |\n| `detail` | string | | |",
                    "field `detail` is documented but not in the schema")

    def test_nested_field_missing_fails(self):
        self.broken("| `badge.tone` | `tone` | | |\n", "", "`header`': field `badge.tone`")

    def test_wrong_type_fails(self):
        self.broken("| `value` | number 0–1 | yes | A fraction: `0.6`, not `60`. |\n| `label` | string | yes |",
                    "| `value` | number 0–100 | yes | A fraction: `0.6`, not `60`. |\n| `label` | string | yes |",
                    "`value` has type number 0–100; the schema says number 0–1")

    def test_wrong_required_fails(self):
        self.broken("| `summary` | string | yes |", "| `summary` | string | |", "`summary` required should be yes")

    def test_missing_node_section_fails(self):
        self.broken("#### `swatches`", "#### Swatches", "node `swatches` has no section")

    def test_unknown_node_section_fails(self):
        self.broken("### Values", "#### `carousel`\n\n### Values", "section `carousel` is not a node type")

    def test_enum_drift_fails(self):
        self.broken("`neutral`, `good`, `warn`, `bad`, `accent`", "`neutral`, `good`, `warn`, `bad`",
                    "`tone` lists")

    def test_limit_drift_fails(self):
        self.broken("| Packed URL | 7 KB |", "| Packed URL | 8 KB |", "'Packed URL' says 8 KB; the code says 7 KB")
        self.broken("| Packed answer | 5,000 characters |", "| Packed answer | 7,000 characters |", "'Packed answer' says 7,000")
        self.broken("| Bubble height | 300 pt |", "| Bubble height | 320 pt |", "the code says 300 pt")
        self.broken("| Actions in the thread | 3 |", "| Actions in the thread | 4 |", "the code says 3")

    def test_invalid_card_block_fails(self):
        self.broken('"kind": "confirm"}\n ]\n}', '"kind": "snooze"}\n ]\n}', "JSON block 1 (dentist-0412)")

    def test_card_block_rule_fails(self):
        self.broken('{"id": "open", "label": "Review", "kind": "expand"}',
                    '{"id": "place", "label": "Review", "kind": "expand"}', "duplicate action id 'place'")

    def test_invalid_node_block_fails(self):
        self.broken('{"type": "kv", "key": "Total", "value": "$86.20"}',
                    '{"type": "kv", "key": "Total", "valeu": "$86.20"}', "unknown field 'valeu'")

    def test_unchecked_json_block_fails(self):
        self.broken("```bash\nexport", '```json\n{"hello": 1}\n```\n\n```bash\nexport', "nothing checks it")

    def test_unlisted_example_fails(self):
        self.broken("| [`home-check`](../examples/cards/home-check.json) |", "| `home-check` |",
                    "examples/cards/home-check.json isn't listed")

    def test_broken_link_and_anchor_fail(self):
        self.broken("(#limits)", "(#limitz)", "no heading for #limitz")
        self.broken("(../examples/card_loop.py)", "(../examples/card_lop.py)", "broken link")
        self.broken("examples/validate_card.py card.json", "examples/check_card.py card.json",
                    "examples/check_card.py doesn't exist")


@unittest.skipUnless((ROOT / "openclaw.plugin.json").is_file(), "the card-writing skill ships with the plugin repo")
class CheckSkillTests(unittest.TestCase):
    """Each skill check, shown failing on a skill or manifest broken on purpose."""

    def skill(self):
        return (ROOT / check_guide.SKILL).read_text(encoding="utf-8")

    def manifest(self):
        return json.loads((ROOT / "openclaw.plugin.json").read_text(encoding="utf-8"))

    def broken(self, old, new, *fragments, manifest=None):
        text = self.skill()
        self.assertIn(old, text, "test is stale: the skill no longer has this text")
        errors = check_guide.lint_skill(ROOT, text.replace(old, new, 1), manifest)
        for fragment in fragments:
            self.assertTrue(any(fragment in e for e in errors), f"{fragment!r} not in {errors}")

    def test_repo_skill_passes(self):
        self.assertEqual(check_guide.lint_skill(ROOT), [])

    def test_missing_node_fails(self):
        self.broken("| `toggle` | `name`, `label?` | An on/off switch. |\n", "", "node `toggle` is missing")

    def test_invented_node_fails(self):
        self.broken("| `spacer` |", "| `slider` | `name` | x |\n| `spacer` |", "`slider` is not a node type")

    def test_missing_field_fails(self):
        self.broken("| `kv` | `key`, `value` |", "| `kv` | `key` |", "`kv`: field `value` is in the schema")

    def test_invented_field_fails(self):
        self.broken("| `kv` | `key`, `value` |", "| `kv` | `key`, `value`, `note?` |", "field `note` is documented but not")

    def test_nested_field_missing_fails(self):
        self.broken("`items[].label`, `items[].checked?`", "`items[].label`", "`checklist`: field `items[].checked`")

    def test_required_flag_fails(self):
        self.broken("| `header` | `icon?`, `title`,", "| `header` | `icon?`, `title?`,", "`header`: `title` should be required")
        self.broken("| `ring` | `value`, `label`, `sublabel?` |", "| `ring` | `value`, `label`, `sublabel` |",
                    "`ring`: `sublabel` should be marked ?")

    def test_card_and_action_fields_fail(self):
        self.broken("`expanded?`, `actions`, `result?`", "`expanded?`, `actions`", "card: field `result` is in the schema")
        self.broken("`consequence?`, `value?`, `url?`, `icon?`", "`consequence?`, `value?`, `url?`",
                    "action: field `icon` is in the schema")

    def test_enum_drift_fails(self):
        self.broken("`neutral`, `good`, `warn`, `bad`, `accent`", "`neutral`, `good`, `warn`, `bad`", "'Values': `tone`")

    def test_limit_drift_fails(self):
        self.broken("| Packed URL | 7 KB |", "| Packed URL | 8 KB |", "'Packed URL' says 8 KB; the code says 7 KB")

    def test_invalid_card_block_fails(self):
        self.broken('"kind": "submit"},', '"kind": "submitt"},', "JSON block")
        self.broken('"action": "deli"}', '"action": "delly"}', "names action 'delly'")

    def test_unknown_or_missing_tool_fails(self):
        self.broken("`clawcards_validate`: checks", "`clawcards_check`: checks", "mentions clawcards_check")
        manifest = self.manifest()
        manifest["contracts"]["tools"].append("clawcards_cancel")
        self.broken("# ClawCards", "# ClawCards", "never mentions the tool clawcards_cancel", manifest=manifest)

    def test_answer_wording_drift_fails(self):
        self.broken("`[ClawCards] Someone answered a card you sent`", "`[ClawCards] A card was answered`",
                    "which neither src/answers.ts nor src/after-reply.ts writes")
        self.broken("`[ClawCards] Your reply arrived, but what you queued`", "`[ClawCards] Your card didn't go`",
                    "which neither src/answers.ts nor src/after-reply.ts writes")

    def test_sample_answer_fields_fail(self):
        self.broken('"from": <sender>, ', "", "the sample answer shows")
        self.broken('"expired": true?}', '"expired": true?, "chat": <id>}', "the sample answer shows")

    def test_indented_code_is_not_a_table(self):
        # After the catalog, inside the same section: read as a row, it would replace `kv`'s.
        text = self.skill()
        self.assertIn("### Card and action fields", text)
        # An indented fence (as in a list item) whose content line starts at column 0.
        text = text.replace("### Card and action fields", "  ```text\n| `kv` | `key` |\n  ```\n\n### Card and action fields", 1)
        self.assertEqual(check_guide.lint_skill(ROOT, text), [])

    def test_table_errors_name_their_document(self):
        errors = check_guide.table_errors("x", [["`a`", "string", ""]], [("b", "string", True)], doc="SKILL.md")
        self.assertTrue(errors and all(e.startswith("SKILL.md 'x'") for e in errors), errors)

    def test_frontmatter_fails(self):
        self.broken("name: clawcards", "name: cards", "name should be 'clawcards'")
        self.broken('description: "Design', 'description: "' + "x" * 160 + ' Design', "under 160 characters")
        self.broken('metadata: { "openclaw"', 'metadata: { openclaw', "one line of JSON with an openclaw object")
        self.broken("---\nname:", "name:", "no frontmatter")

    def test_size_cap_fails(self):
        self.broken("## Style", "## Style\n" + "x" * check_guide.MAX_SKILL_BYTES, "it's read whole")

    def test_repo_paths_fail(self):
        self.broken("## Style", "Run examples/check_fit.py first.\n\n## Style", "refers to examples/check_fit.py")

    def test_manifest_must_ship_it(self):
        manifest = self.manifest()
        del manifest["skills"]
        self.broken("# ClawCards", "# ClawCards", "'skills' should list ./skills", manifest=manifest)


@unittest.skipUnless((ROOT / "Shared").is_dir() and (ROOT / "Tests").is_dir(),
                     "needs the app's Swift sources (Shared/, Tests/): run in the ClawCards-iOS repo")
class CodeDriftTests(unittest.TestCase):
    """Checks that read Swift: run on a scratch copy of the repo with one file changed."""

    def lint_with(self, path, old, new):
        import shutil
        import tempfile
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        for d in ("docs", "schema", "examples", "Tests", "Shared"):
            shutil.copytree(ROOT / d, root / d, ignore=shutil.ignore_patterns("__pycache__", ".*"))
        text = (root / path).read_text(encoding="utf-8")
        self.assertIn(old, text, "test is stale")
        (root / path).write_text(text.replace(old, new, 1), encoding="utf-8")
        return check_guide.lint(root)

    def test_copy_passes(self):
        self.assertEqual(self.lint_with("docs/cards.md", "# Writing", "# Writing"), [])

    def test_bar_limit_change_fails(self):
        errors = self.lint_with("Shared/CardRules.swift", "threadBarLimit = 3", "threadBarLimit = 4")
        self.assertIn("'Actions in the thread' says 3; the code says 4", "\n".join(errors))

    def test_moved_constant_fails_loudly(self):
        with self.assertRaises(ValueError):
            self.lint_with("Shared/CardRules.swift", "static let threadBarLimit = 3", "static var threadBarLimit: Int { 3 }")

    def test_scheme_change_fails(self):
        errors = self.lint_with("Shared/CardRules.swift", '["https", "maps", "tel"]', '["https", "maps", "tel", "sms"]')
        self.assertIn("cardlib.LOCAL_SCHEMES", "\n".join(errors))
        self.assertIn("the `url` note should list", "\n".join(errors))

    def test_test_pointing_at_missing_section_fails(self):
        errors = self.lint_with("Tests/GuideBehaviourTests.swift", "docs/cards.md#results:", "docs/cards.md#answers:")
        self.assertIn("points at docs/cards.md#answers, which has no heading", "\n".join(errors))


class RuleTests(unittest.TestCase):
    def card(self, **changes):
        card = {"v": 2, "minRenderer": 2, "id": "t", "summary": "Test", "body": [], "actions": [
            {"id": "ok", "label": "OK", "kind": "confirm"}]}
        card.update(changes)
        return card

    def test_good_card_has_no_rule_errors(self):
        self.assertEqual(cardlib.rule_errors(self.card(body=[{"type": "row", "title": "x", "action": "ok"}])), [])

    def test_a_destructive_action_may_say_its_consequence(self):
        for kind in ("confirm", "choice", "submit"):
            cardlib.card_url(self.card(actions=[{"id": "x", "label": "Stop", "kind": kind, "destructive": True,
                                                 "consequence": "Ends it."}]))

    def test_rules(self):
        cases = [
            (self.card(body=[{"type": "row", "title": "x", "action": "nope"}]), "row names action 'nope'"),
            (self.card(expanded=[{"type": "tabs", "tabs": [{"title": "a", "children": [{"type": "button", "action": "gone"}]}]}]),
             "card.expanded: button names action 'gone'"),
            (self.card(actions=[{"id": "a", "label": "A", "kind": "confirm"}] * 2), "duplicate action id 'a'"),
            (self.card(actions=[{"id": "x", "label": "More", "kind": "expand"}]), "needs an 'expanded' view"),
            (self.card(actions=[{"id": "x", "label": "Go", "kind": "local", "url": "javascript:alert(1)"}]),
             "local action needs a url"),
            (self.card(actions=[{"id": "x", "label": "Stop", "kind": "confirm", "consequence": "Ends it."}]),
             "'consequence' shows only on a destructive"),
            (self.card(actions=[{"id": "x", "label": "Go", "kind": "local", "url": "https://example.com", "destructive": True,
                                 "consequence": "Ends it."}]),
             "'consequence' shows only on a destructive"),
            (self.card(result={"actionId": "ok", "renderer": 2, "at": 1}), "'result' is set by the phone"),
        ]
        for card, fragment in cases:
            with self.assertRaises(ValueError) as cm:
                cardlib.card_url(card)
            self.assertIn(fragment, str(cm.exception))


class ValidateCardTests(unittest.TestCase):
    def test_examples_pass(self):
        out = io.StringIO()
        files = sorted(str(p) for p in (ROOT / "examples/cards").glob("*.json"))
        with redirect_stdout(out):
            self.assertEqual(validate_card.main(files), 0)
        self.assertEqual(out.getvalue().count("ok "), len(files))

    def test_reports_every_problem(self):
        card = {"v": 2, "minRenderer": 2, "id": "t", "summary": "s", "actions": [],
                "body": [{"type": "row"}] * 7}
        ok, report = validate_card.check("card.json", json.dumps(card))
        self.assertFalse(ok)
        self.assertEqual(report.count("missing required field 'title'"), 7, "not cut off at five")

    def test_bad_json_and_size(self):
        self.assertFalse(validate_card.check("x", "{")[0])
        huge = {"v": 2, "minRenderer": 1, "id": "t", "summary": "s", "actions": [],
                "body": [{"type": "text", "text": "x" * 6000}]}
        ok, report = validate_card.check("x", json.dumps(huge))
        self.assertFalse(ok)
        self.assertIn("card URL is", report)


if __name__ == "__main__":
    unittest.main()
