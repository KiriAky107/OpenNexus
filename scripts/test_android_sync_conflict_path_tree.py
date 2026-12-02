from copy import deepcopy
from hashlib import sha256
import unittest

from android_sync_conflict_path_tree import (
    validate_path_tree_preconditions,
    validate_path_tree_revisions,
)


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


    binding = "7501fff9-d8d8-43a2-a560-3adb84ead763"

    def preconditions(self):
        _, alternate, deleted = self.receipts()
        original_path = "notes/original.md"
        alternate_path = "notes/Résumé.md/part.md"
        return {
            "sync_bindings": {
                "id": self.binding, "remote_vault": self.vault, "state": "active", "cursor": 3,
            },
            "sync_heads": {
                self.original_id: {
                    "binding": self.binding, "file_id": self.original_id,
                    "revision": 3, "path": original_path, "hash": "",
                },
                self.alternate_id: {
                    "binding": self.binding, "file_id": self.alternate_id,
                    "revision": 2, "path": alternate_path, "hash": alternate["hash"],
                },
            },
            "files": {
                "id": self.alternate_id, "path": original_path,
                "hash": alternate["hash"], "revision": 4, "deleted": 0,
            },
            "sync_conflicts": {
                "binding": self.binding, "sequence": 3, "file_id": self.original_id,
                "local_path": original_path, "local_hash": alternate["hash"], "state": "open",
            },
            "sync_inbox": {
                "binding": self.binding, "sequence": 3,
                "operation_id": deleted["operation_id"], "state": "conflict",
            },
            "paths": {
                original_path: {"kind": "regular", "hash": alternate["hash"], "size": 17},
                "notes/Résumé.md": {"kind": "absent"},
                alternate_path: {"kind": "absent"},
                alternate_path + "/nested-copy.md": {"kind": "absent"},
            },
        }

    def validate_preconditions(self, observation):
        validate_path_tree_preconditions(self.vault, self.binding, *self.receipts(), observation)

    def test_preconditions_match_both_heads_and_preserve_observations(self):
        sample = self.preconditions()
        before = deepcopy(sample)
        self.validate_preconditions(sample)
        self.assertEqual(sample, before)

    def test_preconditions_revalidate_the_synthetic_receipts(self):
        original, alternate, deleted = self.receipts()
        with self.assertRaises(ValueError):
            validate_path_tree_preconditions(
                self.vault, self.binding, original, alternate,
                dict(deleted, base_revision=2), self.preconditions(),
            )

    def test_preconditions_reject_foreign_binding_and_wrong_occupants(self):
        for section, field, value in (
            ("sync_bindings", "id", "64e1159f-cdae-4544-8c02-68d377747207"),
            ("sync_bindings", "remote_vault", "9" * 32),
            ("files", "id", self.original_id),
            ("files", "deleted", 1),
            ("files", "deleted", False),
            ("sync_conflicts", "file_id", self.alternate_id),
        ):
            sample = self.preconditions()
            sample[section][field] = value
            with self.subTest(section=section, field=field, value=value), self.assertRaises(ValueError):
                self.validate_preconditions(sample)
        sample = self.preconditions()
        sample["sync_heads"][self.alternate_id]["binding"] = "64e1159f-cdae-4544-8c02-68d377747207"
        with self.assertRaises(ValueError):
            self.validate_preconditions(sample)

    def test_preconditions_reject_stale_or_mismatched_delete(self):
        for section, field, value in (
            ("sync_bindings", "cursor", 2),
            ("sync_conflicts", "sequence", 2),
            ("sync_conflicts", "state", "resolved"),
            ("sync_inbox", "sequence", 2),
            ("sync_inbox", "operation_id", "7" * 32),
        ):
            sample = self.preconditions()
            sample[section][field] = value
            with self.subTest(section=section, field=field), self.assertRaises(ValueError):
                self.validate_preconditions(sample)
        sample = self.preconditions()
        sample["sync_heads"][self.original_id]["revision"] = 1
        with self.assertRaises(ValueError):
            self.validate_preconditions(sample)

    def test_preconditions_require_explicit_physical_absence(self):
        for path, kind in (
            ("notes/Résumé.md", "directory"),
            ("notes/Résumé.md/part.md", "regular"),
            ("notes/Résumé.md/part.md/nested-copy.md", "symlink"),
            ("notes/Résumé.md/part.md", "unknown"),
        ):
            sample = self.preconditions()
            sample["paths"][path] = {"kind": kind}
            with self.subTest(path=path, kind=kind), self.assertRaises(ValueError):
                self.validate_preconditions(sample)
        sample = self.preconditions()
        del sample["paths"]["notes/Résumé.md/part.md"]
        with self.assertRaises(ValueError):
            self.validate_preconditions(sample)

if __name__ == "__main__":
    unittest.main()
