"""Tests for scripts/check-app-sync.py, on a synthetic app repo in a temp dir."""
import importlib.util
import io
import os
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("check_app_sync", ROOT / "scripts" / "check-app-sync.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class AppSyncTests(unittest.TestCase):
    def setUp(self):
        self.app = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.app)
        for rel in sync.SHARED:
            if (ROOT / rel).is_file():
                self.write(rel, (ROOT / rel).read_text())
            else:
                shutil.copytree(ROOT / rel, self.app / rel, ignore=shutil.ignore_patterns("__pycache__", ".*"))
        facts = json.loads((ROOT / "renderer.json").read_text())
        widths = ", ".join(str(w) for w in facts["bubble"]["widths"])
        schemes = ", ".join(f'"{s}"' for s in facts["openableSchemes"])
        self.write("Shared/Card.swift", f"let rendererVersion = {facts['rendererVersion']}\n")
        self.write("Tests/BubbleSizeTests.swift",
                   f"static let widths: [CGFloat] = [{widths}]\nstatic let maxHeight: CGFloat = {facts['bubble']['maxHeight']}\n")
        self.write("Shared/CardRules.swift",
                   f"static let threadBarLimit = {facts['threadActionLimit']}\n"
                   f"static let openableSchemes: Set<String> = [{schemes}]\n")

    def write(self, rel, text):
        (self.app / rel).parent.mkdir(parents=True, exist_ok=True)
        (self.app / rel).write_text(text)

    def edit(self, rel, old, new):
        text = (self.app / rel).read_text()
        self.assertIn(old, text, "test is stale")
        (self.app / rel).write_text(text.replace(old, new, 1))

    def test_identical_copy_passes(self):
        self.assertEqual(sync.problems(ROOT, self.app), [])

    def test_changed_schema_fails(self):
        self.edit("schema/card.v2.schema.json", '"title"', '"Title"')
        self.assertEqual(sync.problems(ROOT, self.app), ["schema/card.v2.schema.json: differs from the app repo"])

    def test_drifted_or_missing_guide_fails(self):
        self.edit("docs/cards.md", "# Writing ClawCards cards", "# Writing cards")
        (self.app / "examples/cardlib.py").unlink()
        self.assertEqual(sync.problems(ROOT, self.app), [
            "docs/cards.md: differs from the app repo", "examples/cardlib.py: only in this repo"])

    def test_file_on_one_side_fails(self):
        self.write("examples/cards/new-card.json", "{}")
        (self.app / "examples/cards/restock.json").unlink()
        self.assertEqual(sync.problems(ROOT, self.app), [
            "examples/cards/new-card.json: only in the app repo",
            "examples/cards/restock.json: only in this repo",
        ])

    def test_renderer_fact_change_fails(self):
        self.edit("Shared/CardRules.swift", "threadBarLimit = 3", "threadBarLimit = 4")
        self.edit("Shared/CardRules.swift", '"tel"]', '"tel", "sms"]')
        self.assertEqual(sync.problems(ROOT, self.app), [
            "renderer.json threadActionLimit is 3; the app says 4",
            "renderer.json openableSchemes is ['https', 'maps', 'tel']; the app says ['https', 'maps', 'sms', 'tel']",
        ])

    def test_moved_constant_fails_loudly(self):
        self.edit("Shared/Card.swift", "let rendererVersion = 2", "var rendererVersion: Int { 2 }")
        with self.assertRaises(ValueError):
            sync.problems(ROOT, self.app)

    def test_no_app_repo_skips(self):
        lonely = self.app / "lonely" / "ClawCards"  # no ClawCards-iOS beside it
        lonely.mkdir(parents=True)
        with mock.patch.object(sync, "ROOT", lonely), mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            self.assertEqual(sync.main(["check-app-sync.py", str(self.app / "nowhere")]), 0)
        self.assertTrue(out.getvalue().startswith("SKIP app sync"))
        # An explicit path to a real app repo is used.
        self.assertEqual(sync.find_app(["x", str(self.app)]), self.app)


if __name__ == "__main__":
    unittest.main()
