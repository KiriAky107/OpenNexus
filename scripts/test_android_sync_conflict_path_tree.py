from copy import deepcopy
from hashlib import sha256
import unittest

from android_sync_conflict_path_tree import validate_path_tree_revisions


class CopyPathConflictFixture(unittest.TestCase):
    vault = "1" * 32
    device = "2" * 32
    original_id = "3" * 32
    alternate_id = "4" * 32

    def receipts(self):
        def revision(sequence, file_id, path, content):
            return {
                "vault_id": self.vault,
                "device_id": self.device,
                "operation_id": f"{sequence:032d}",
                "file_id": file_id,
                "sequence": sequence,
                "base_revision": 0 if content else 1,
                "path": path,
                "operation": "put" if content else "delete",
                "hash": sha256(content).hexdigest() if content else None,
                "size": len(content),
            }
        return (
            revision(1, self.original_id, "notes/original.md", b"old content"),
            revision(2, self.alternate_id, "notes/Résumé.md/part.md", b"recreated content"),
            revision(3, self.original_id, "notes/original.md", b""),
        )

    def test_receipts_fit_fixed_paths_and_preserve_input(self):
        receipts = self.receipts()
        receipts[1]["fingerprint"] = "5" * 64
        before = deepcopy(receipts)
        validate_path_tree_revisions(self.vault, *receipts)
        self.assertEqual(receipts, before)

    def test_rejects_same_file_heads_foreign_tombstone_and_duplicate_operation(self):
        original, alternate, deleted = self.receipts()
        for receipts in (
            (original, dict(alternate, file_id=self.original_id), deleted),
            (original, alternate, dict(deleted, file_id=self.alternate_id)),
            (original, alternate, dict(deleted, operation_id=alternate["operation_id"])),
        ):
            with self.subTest(receipts=receipts), self.assertRaises(ValueError):
                validate_path_tree_revisions(self.vault, *receipts)

    def test_rejects_reordered_gapped_or_mistyped_sequence(self):
        original, alternate, deleted = self.receipts()
        for receipts in (
            (alternate, original, deleted),
            (original, dict(alternate, sequence=3), dict(deleted, sequence=4)),
            (dict(original, sequence=True), alternate, deleted),
        ):
            with self.subTest(receipts=receipts), self.assertRaises(ValueError):
                validate_path_tree_revisions(self.vault, *receipts)

    def test_rejects_wrong_base_and_nonempty_tombstone(self):
        original, alternate, deleted = self.receipts()
        for change in (
            {"base_revision": 2}, {"base_revision": True},
            {"size": 1}, {"size": False}, {"hash": original["hash"]}, {"operation": "put"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_revisions(self.vault, original, alternate, dict(deleted, **change))
        with self.assertRaises(ValueError):
            validate_path_tree_revisions(self.vault, original, dict(alternate, base_revision=1), deleted)

    def test_rejects_alternate_path_aliases_and_wrong_original_path(self):
        original, alternate, deleted = self.receipts()
        for path in (
            original["path"],
            "notes/Résumé.md",
            "notes/Résumé.md/part.md/nested-copy.md",
            "notes//RÉSUMÉ.md/part.md",
            "notes/Re\u0301sume\u0301.md/part.md",
        ):
            with self.subTest(path=path), self.assertRaises(ValueError):
                validate_path_tree_revisions(self.vault, original, dict(alternate, path=path), deleted)
        with self.assertRaises(ValueError):
            validate_path_tree_revisions(self.vault, original, alternate, dict(deleted, path=alternate["path"]))

    def test_rejects_wrong_vault_content_or_missing_field(self):
        original, alternate, deleted = self.receipts()
        for change in (
            {"vault_id": "9" * 32}, {"hash": original["hash"]},
            {"size": original["size"]}, {"file_id": None},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_revisions(self.vault, original, dict(alternate, **change), deleted)
        del alternate["path"]
        with self.assertRaises(ValueError):
            validate_path_tree_revisions(self.vault, original, alternate, deleted)


if __name__ == "__main__":
    unittest.main()
