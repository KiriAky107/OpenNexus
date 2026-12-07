from contextlib import ExitStack, contextmanager, nullcontext
from copy import deepcopy
from hashlib import sha256
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import android_sync_conflict_path_tree as path_tree
from android_sync_conflict_path_tree import (
    next_path_tree_action,
    validate_path_tree_indexed_journal_artifacts,
    validate_path_tree_journal,
    validate_path_tree_journal_artifacts,
    validate_path_tree_journal_bytes,
    validate_path_tree_journal_evidence,
    validate_path_tree_peer_journal,
    validate_path_tree_before_delete,
    validate_path_tree_preconditions,
    validate_path_tree_receipt,
    validate_path_tree_recovered_receipt,
    validate_path_tree_rejection,
    validate_path_tree_revisions,
)
from android_sync_peer import Peer
from android_sync_setup import encoded


class JournalDirectoryModel:
    """Provide controlled descriptor-relative filesystem calls without disk output."""

    def __init__(self, steps):
        self.descriptors = {10: ""}
        self.infos = {}
        self.files = {}
        self.children = {}
        self.add("")
        for step in steps:
            self.add(step["label"])
            self.add(step["label"] + "/original.bin", b"Not a journal record")
            for role, artifact in step.items():
                if role == "label":
                    continue
                for item in artifact if role == "changes_frames" else (artifact,):
                    self.add(item["file"], item["raw"])
        self.os = SimpleNamespace(
            name="posix", O_RDONLY=0, O_CLOEXEC=1, O_NOFOLLOW=2,
            O_DIRECTORY=4, O_NONBLOCK=8, O_WRONLY=16, O_CREAT=32, O_EXCL=64,
            geteuid=lambda: 1000, fsync=Mock(), write=Mock(side_effect=self.write),
            fstat=Mock(side_effect=lambda fd: self.infos[self.descriptors[fd]]),
            open=Mock(side_effect=self.open), close=Mock(side_effect=self.descriptors.pop),
            read=Mock(side_effect=self.read), stat=Mock(side_effect=self.stat),
            scandir=Mock(side_effect=self.scandir), mkdir=Mock(side_effect=self.mkdir),
        )
        self.os.supports_dir_fd = {self.os.open, self.os.stat, self.os.mkdir}
        self.os.supports_follow_symlinks = {self.os.stat}
        self.os.supports_fd = {self.os.scandir}
        self.opened = []

    def add(self, path, data=None):
        directory = data is None
        self.infos[path] = SimpleNamespace(
            st_dev=1, st_ino=len(self.infos) + 1, st_uid=1000,
            st_mode=(stat.S_IFDIR | 0o700) if directory else (stat.S_IFREG | 0o600),
            st_nlink=2 if directory else 1, st_size=0 if directory else len(data),
            st_mtime_ns=1, st_ctime_ns=1,
        )
        if directory:
            self.children[path] = []
        else:
            self.files[path] = data
        if path:
            parent, _, name = path.rpartition("/")
            self.children[parent].append(name)

    def lookup(self, dir_fd, name):
        parent = self.descriptors[dir_fd]
        return f"{parent}/{name}" if parent else name

    def mkdir(self, name, mode, *, dir_fd):
        assert mode == 0o700
        path = self.lookup(dir_fd, name)
        if path in self.infos:
            raise FileExistsError
        self.add(path)

    def open(self, name, flags, mode=None, *, dir_fd):
        path = self.lookup(dir_fd, name)
        if flags & self.os.O_CREAT:
            assert flags == 115 and mode == 0o600
            if path in self.infos:
                raise FileExistsError
            self.add(path, b"")
        self.opened.append(path)
        fd = 11 + len(self.opened)
        self.descriptors[fd] = path
        return fd

    def stat(self, name, *, dir_fd, follow_symlinks):
        assert not follow_symlinks
        return self.infos[self.lookup(dir_fd, name)]

    def write(self, fd, raw):
        path = self.descriptors[fd]
        self.files[path] += raw
        self.infos[path] = SimpleNamespace(**vars(self.infos[path]))
        self.infos[path].st_size = len(self.files[path])
        return len(raw)

    def read(self, fd, size):
        return self.files[self.descriptors[fd]][:size]

    def scandir(self, fd):
        return nullcontext(SimpleNamespace(name=name) for name in self.children[self.descriptors[fd]])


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

    def test_next_action_uses_exact_paths_content_and_original_delete_id(self):
        original, alternate, _ = self.receipts()
        expected = (
            ((), (1, "notes/original.md", "put", 0, b"old content", None)),
            ((original,), (2, "notes/Résumé.md/part.md", "put", 0, b"recreated content", None)),
            ((original, alternate), (3, "notes/original.md", "delete", 1, b"", self.original_id)),
        )
        for prefix, fields in expected:
            with self.subTest(sequence=fields[0]):
                before = deepcopy(prefix)
                action = next_path_tree_action(self.vault, self.device, prefix)
                self.assertEqual(
                    (action.sequence, action.path, action.operation, action.base_revision,
                     action.content, action.file_id),
                    fields,
                )
                self.assertEqual(prefix, before)

    def test_next_action_validates_vault_and_device_before_first_action(self):
        for vault, device in ((None, self.device), (self.vault, ""), ("v" * 32, self.device)):
            with self.subTest(vault=vault, device=device), self.assertRaises(ValueError):
                next_path_tree_action(vault, device)

    def test_next_action_rejects_foreign_publisher_and_path_alias(self):
        original, alternate, _ = self.receipts()
        for prefix in (
            (dict(original, device_id="8" * 32),),
            (original, dict(alternate, device_id="8" * 32)),
            (original, dict(alternate, path="notes/Résumé.md")),
        ):
            with self.subTest(prefix=prefix), self.assertRaises(ValueError):
                next_path_tree_action(self.vault, self.device, prefix)

    def test_next_action_rejects_out_of_order_or_reused_receipts(self):
        original, alternate, _ = self.receipts()
        for prefix in (
            (alternate,),
            (original, original),
            (original, dict(alternate, file_id=self.original_id)),
            (original, dict(alternate, operation_id=original["operation_id"])),
        ):
            with self.subTest(prefix=prefix), self.assertRaises(ValueError):
                next_path_tree_action(self.vault, self.device, prefix)

    def test_next_action_rejects_completed_sequence_and_invalid_prefix_type(self):
        original, alternate, deleted = self.receipts()
        for prefix in ((original, alternate, deleted), [original], None):
            with self.subTest(prefix=prefix), self.assertRaises(ValueError):
                next_path_tree_action(self.vault, self.device, prefix)

    def intent(self, receipt):
        body = {key: receipt[key] for key in (
            "operation_id", "file_id", "base_revision", "path", "operation",
        )}
        body.update(content_hash=receipt["hash"], size=receipt["size"])
        return {"body": body, "device_id": self.device, "sha256": sha256(encoded(body)).hexdigest()}

    def test_matches_each_fixed_action_to_direct_response_and_receipt(self):
        revisions = self.receipts()
        for index, receipt in enumerate(revisions):
            intent = self.intent(receipt)
            response = {"status": 200, "body": dict(receipt, observed_metadata="fixture")}
            evidence = revisions[:index], intent, receipt, response
            before = deepcopy(evidence)
            with self.subTest(sequence=receipt["sequence"]):
                validate_path_tree_receipt(
                    self.vault, self.device, *evidence[:3], response=response,
                )
                self.assertEqual(evidence, before)

    def test_accepts_original_receipt_without_direct_response(self):
        original, alternate, _ = self.receipts()
        validate_path_tree_receipt(
            self.vault, self.device, (original,), self.intent(alternate), alternate,
        )

    def test_rejects_intent_with_changed_digest_device_or_rehashed_action(self):
        original, _, _ = self.receipts()
        for intent in (
            dict(self.intent(original), sha256="0" * 64),
            dict(self.intent(original), device_id="8" * 32),
            self.intent(dict(original, base_revision=False)),
            self.intent(dict(original, path="notes/replacement.md")),
            self.intent(dict(original, hash="0" * 64)),
        ):
            with self.subTest(intent=intent), self.assertRaises(ValueError):
                validate_path_tree_receipt(self.vault, self.device, (), intent, original)

    def test_rejects_receipt_with_different_intent_id_or_scope(self):
        original, _, _ = self.receipts()
        intent = self.intent(original)
        for change in (
            {"operation_id": "9" * 32}, {"file_id": self.alternate_id},
            {"device_id": "8" * 32}, {"vault_id": "8" * 32},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_receipt(
                    self.vault, self.device, (), intent, dict(original, **change),
                )

    def test_rejects_foreign_delete_even_when_intent_matches_response(self):
        original, alternate, deleted = self.receipts()
        bad_delete = dict(deleted, file_id=self.alternate_id)
        with self.assertRaises(ValueError):
            validate_path_tree_receipt(
                self.vault, self.device, (original, alternate), self.intent(bad_delete),
                bad_delete, response={"status": 200, "body": bad_delete},
            )

    def test_rejects_direct_response_that_does_not_confirm_receipt(self):
        original, _, _ = self.receipts()
        for response in (
            {"status": 503, "body": original},
            {"status": 200, "body": dict(original, sequence=True)},
            {"status": 200, "body": dict(original, operation_id="8" * 32)},
            {"status": 200, "body": {}},
        ):
            with self.subTest(response=response), self.assertRaises(ValueError):
                validate_path_tree_receipt(
                    self.vault, self.device, (), self.intent(original), original, response=response,
                )

    def journal(self):
        return tuple({"intent": self.intent(receipt), "receipt": receipt} for receipt in self.receipts())

    def test_accepts_complete_ordered_journal_with_direct_and_recovered_receipts(self):
        steps = self.journal()
        steps[0]["response"] = {"status": 200, "body": dict(steps[0]["receipt"])}
        steps[2]["response"] = {"status": 200, "body": dict(steps[2]["receipt"])}
        before = deepcopy(steps)
        validate_path_tree_journal(self.vault, self.device, steps)
        self.assertEqual(steps, before)

    def test_rejects_incomplete_overlong_or_reordered_journal(self):
        steps = self.journal()
        for invalid in (steps[:2], steps + steps[:1], (steps[1], steps[0], steps[2]), list(steps)):
            with self.subTest(journal=invalid), self.assertRaises(ValueError):
                validate_path_tree_journal(self.vault, self.device, invalid)

    def test_rejects_missing_step_members_or_invalid_retained_response(self):
        steps = self.journal()
        for invalid in (
            {"intent": steps[2]["intent"]},
            {"receipt": steps[2]["receipt"]},
            dict(steps[2], response=None),
            dict(steps[2], response={"status": 503, "body": steps[2]["receipt"]}),
            dict(steps[2], response={"status": 200, "body": steps[0]["receipt"]}),
        ):
            with self.subTest(step=invalid), self.assertRaises(ValueError):
                validate_path_tree_journal(self.vault, self.device, (*steps[:2], invalid))

    def test_rejects_earlier_mismatched_intent_and_foreign_final_receipt(self):
        steps = self.journal()
        wrong_receipt = dict(steps[2]["receipt"], vault_id="8" * 32)
        for invalid in (
            (dict(steps[0], intent=steps[1]["intent"]), *steps[1:]),
            (*steps[:2], dict(steps[2], receipt=wrong_receipt)),
        ):
            with self.subTest(journal=invalid), self.assertRaises(ValueError):
                validate_path_tree_journal(self.vault, self.device, invalid)

    def journal_bytes(self):
        return tuple(
            {role: encoded(record) + b"\n" for role, record in step.items()}
            for step in self.journal()
        )

    def test_accepts_bounded_original_journal_bytes_with_retained_response(self):
        steps = self.journal_bytes()
        original, _, _ = self.receipts()
        steps[0]["response"] = encoded({"status": 200, "body": original}) + b"\n"
        before = deepcopy(steps)
        validate_path_tree_journal_bytes(self.vault, self.device, steps)
        self.assertEqual(steps, before)

    def test_rejects_duplicate_nested_keys_in_original_journal_bytes(self):
        steps = self.journal_bytes()
        intent = steps[0]["intent"].replace(b'"base_revision":0', b'"base_revision":0,"base_revision":0')
        with self.assertRaisesRegex(ValueError, "journal JSON"):
            validate_path_tree_journal_bytes(
                self.vault, self.device, (dict(steps[0], intent=intent), *steps[1:]),
            )

    def test_rejects_invalid_utf8_wrong_types_and_overlong_journal_bytes(self):
        steps = self.journal_bytes()
        receipt = steps[1]["receipt"]
        invalid = (
            b"", b"\xff", b"null", '{"x":1}'.encode("utf-16"),
            b" " * 4097, bytearray(receipt),
        )
        for raw in invalid:
            with self.subTest(kind=type(raw).__name__, length=len(raw)), self.assertRaises(ValueError):
                validate_path_tree_journal_bytes(
                    self.vault, self.device, (steps[0], dict(steps[1], receipt=raw), steps[2]),
                )

    def test_rejects_nonfinite_values_and_multiple_json_objects(self):
        steps = self.journal_bytes()
        receipt = steps[0]["receipt"].strip()
        for suffix in (b',"value":NaN}', b',"value":1e1000}'):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                validate_path_tree_journal_bytes(
                    self.vault, self.device, (dict(steps[0], receipt=receipt[:-1] + suffix), *steps[1:]),
                )
        with self.assertRaises(ValueError):
            validate_path_tree_journal_bytes(
                self.vault, self.device, (dict(steps[0], receipt=receipt + b"{}"), *steps[1:]),
            )

    def test_rejects_missing_original_record_and_retained_null_response_bytes(self):
        steps = self.journal_bytes()
        for final in ({"intent": steps[2]["intent"]}, dict(steps[2], response=b"null")):
            with self.subTest(final=final.keys()), self.assertRaises(ValueError):
                validate_path_tree_journal_bytes(self.vault, self.device, (*steps[:2], final))

    def changes_frame(self, items, *, cursor=0, boundary=None):
        end = cursor + len(items)
        if boundary is None:
            boundary = end
        path = f"/sync/v1/vaults/{self.vault}/changes?cursor={cursor}&limit=500"
        if cursor:
            path += f"&boundary={boundary}"
        return {
            "method": "GET", "path": path,
            "server_offered_progress_may_advance": True, "client_apply_acknowledged": False,
            "response": {"status": 200, "body": {
                "items": list(items), "cursor": end, "boundary": boundary, "has_more": end < boundary,
            }},
        }

    def test_recovered_receipt_matches_each_original_lookup_prefix(self):
        revisions = self.receipts()
        for index, revision in enumerate(revisions):
            with self.subTest(sequence=index + 1):
                frames = (encoded(self.changes_frame(revisions[:index + 1])),)
                validate_path_tree_recovered_receipt(
                    self.vault, self.device, revisions[:index], self.intent(revision), revision, frames,
                )

    def test_recovered_receipt_accepts_ordered_pages_and_rejects_truncated_lookup(self):
        original, alternate, deleted = self.receipts()
        pages = (
            encoded(self.changes_frame((original,), boundary=3)),
            encoded(self.changes_frame((alternate, deleted), cursor=1, boundary=3)),
        )
        args = self.vault, self.device, (original, alternate), self.intent(deleted), deleted
        validate_path_tree_recovered_receipt(*args, pages)
        with self.assertRaises(ValueError):
            validate_path_tree_recovered_receipt(*args, pages[:1])

    def test_rejects_recovered_lookup_with_wrong_path_method_or_ack(self):
        original, _, _ = self.receipts()
        frame = self.changes_frame((original,))
        for change in (
            {"method": "POST"},
            {"path": frame["path"].replace(self.vault, "8" * 32)},
            {"client_apply_acknowledged": True},
            {"server_offered_progress_may_advance": 1},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_recovered_receipt(
                    self.vault, self.device, (), self.intent(original), original,
                    (encoded(dict(frame, **change)),),
                )

    def test_rejects_missing_duplicate_and_wrong_device_or_operation_in_changes(self):
        original, alternate, _ = self.receipts()
        for items in (
            (original,), (original, original), (alternate, original),
            (original, dict(alternate, device_id="8" * 32)),
            (original, dict(alternate, operation_id="9" * 32)),
        ):
            with self.subTest(items=items), self.assertRaises(ValueError):
                validate_path_tree_recovered_receipt(
                    self.vault, self.device, (original,), self.intent(alternate), alternate,
                    (encoded(self.changes_frame(items)),),
                )

    def test_rejects_malformed_changes_payloads_and_surplus_pages(self):
        original, _, _ = self.receipts()
        frame = self.changes_frame((original,))
        frame["response"]["body"]["cursor"] = True
        valid = encoded(self.changes_frame((original,)))
        for frames in ((), (encoded(frame),), (valid, valid), (b" " * 4097,)):
            with self.subTest(frames=len(frames)), self.assertRaises(ValueError):
                validate_path_tree_recovered_receipt(
                    self.vault, self.device, (), self.intent(original), original, frames,
                )

    def journal_evidence(self):
        original, alternate, deleted = self.receipts()
        first, second, final = self.journal_bytes()
        first["response"] = encoded({"status": 200, "body": original})
        second["changes_frames"] = (encoded(self.changes_frame((original, alternate))),)
        final["response"] = encoded({"status": 200, "body": deleted})
        return first, second, final

    def test_matches_complete_journal_with_both_retained_evidence_forms(self):
        steps = self.journal_evidence()
        original, alternate, deleted = self.receipts()
        second_page = encoded(self.changes_frame((deleted,), cursor=2, boundary=3))
        first_page = encoded(self.changes_frame((original, alternate), boundary=3))
        recovered_final = dict(steps[2], changes_frames=(first_page, second_page))
        del recovered_final["response"]
        for candidate in (steps, (*steps[:2], recovered_final)):
            with self.subTest(recovered="changes_frames" in candidate[2]):
                before = deepcopy(candidate)
                validate_path_tree_journal_evidence(self.vault, self.device, candidate)
                self.assertEqual(candidate, before)

    def test_journal_evidence_requires_exactly_one_source_for_every_step(self):
        steps = self.journal_evidence()
        neither = {role: steps[1][role] for role in ("intent", "receipt")}
        both = dict(steps[1], response=steps[0]["response"])
        for invalid in (
            steps[:2], steps + steps[:1],
            (steps[0], neither, steps[2]), (steps[0], both, steps[2]),
        ):
            with self.subTest(steps=len(invalid)), self.assertRaises(ValueError):
                validate_path_tree_journal_evidence(self.vault, self.device, invalid)

    def test_journal_evidence_rejects_wrong_direct_or_recovered_result(self):
        steps = self.journal_evidence()
        original, _, _ = self.receipts()
        failed_response = encoded({"status": 503, "body": original})
        for invalid in (
            (dict(steps[0], response=failed_response), *steps[1:]),
            (steps[0], dict(steps[1], changes_frames=steps[1]["changes_frames"] * 2), steps[2]),
            (steps[0], dict(steps[1], changes_frames=(encoded(self.changes_frame((original,))),)), steps[2]),
            (steps[0], steps[2], steps[1]),
        ):
            with self.assertRaises(ValueError):
                validate_path_tree_journal_evidence(self.vault, self.device, invalid)

    def test_journal_evidence_reuses_strict_byte_limits(self):
        steps = self.journal_evidence()
        malformed = dict(steps[2], receipt=steps[2]["receipt"] + b"{}")
        oversized = dict(steps[2], response=b" " * 4097)
        for invalid in (malformed, oversized):
            with self.subTest(record=len(invalid["response"])), self.assertRaises(ValueError):
                validate_path_tree_journal_evidence(self.vault, self.device, (*steps[:2], invalid))

    def artifact(self, name, raw):
        return {"file": name, "sha256": sha256(raw).hexdigest(), "raw": raw}

    def journal_artifacts(self):
        artifacts = []
        for index, step in enumerate(self.journal_evidence(), 1):
            label = f"copy-path-{index}"
            bound = {
                "label": label,
                "intent": self.artifact(f"{label}/revision-intent.json", step["intent"]),
                "receipt": self.artifact(f"{label}/revision-receipt.json", step["receipt"]),
            }
            if "response" in step:
                bound["response"] = self.artifact(
                    f"{label}/revision-response-{index:032x}.json", step["response"],
                )
            else:
                bound["changes_frames"] = (
                    self.artifact(f"changes-{index:032x}.json", step["changes_frames"][0]),
                )
            artifacts.append(bound)
        return tuple(artifacts)

    def test_matches_artifacts_to_original_step_folders_and_lookup_bytes(self):
        artifacts = self.journal_artifacts()
        before = deepcopy(artifacts)
        validate_path_tree_journal_artifacts(self.vault, self.device, artifacts)
        self.assertEqual(artifacts, before)

    def test_rejects_wrong_step_folder_aliased_paths_and_duplicate_labels(self):
        first, second, final = self.journal_artifacts()
        for step in (
            dict(first, intent=dict(first["intent"], file=second["intent"]["file"])),
            dict(first, response=dict(first["response"], file="./" + first["response"]["file"])),
            dict(first, label=second["label"]),
        ):
            with self.subTest(label=step["label"]), self.assertRaises(ValueError):
                validate_path_tree_journal_artifacts(self.vault, self.device, (step, second, final))

    def test_rejects_changed_raw_bytes_and_bad_digest(self):
        first, second, final = self.journal_artifacts()
        receipt = final["receipt"]
        for changed in (dict(receipt, raw=receipt["raw"] + b" "), dict(receipt, sha256="0" * 64)):
            with self.assertRaises(ValueError):
                validate_path_tree_journal_artifacts(
                    self.vault, self.device, (first, second, dict(final, receipt=changed)),
                )

    def test_rejects_reuse_of_changes_filename_for_different_steps(self):
        first, second, final = self.journal_artifacts()
        name = second["changes_frames"][0]["file"]
        final["changes_frames"] = (self.artifact(name, encoded(self.changes_frame(self.receipts()))),)
        del final["response"]
        with self.assertRaises(ValueError):
            validate_path_tree_journal_artifacts(self.vault, self.device, (first, second, final))

    def test_rejects_prior_negative_lookup_even_with_matching_digest(self):
        first, second, final = self.journal_artifacts()
        original, _, _ = self.receipts()
        retained = second["changes_frames"][0]
        second["changes_frames"] = (
            self.artifact(retained["file"], encoded(self.changes_frame((original,)))),
        )
        with self.assertRaises(ValueError):
            validate_path_tree_journal_artifacts(self.vault, self.device, (first, second, final))

    def indexed_journal_artifacts(self):
        first, recovered, final = self.journal_artifacts()
        original, alternate, _ = self.receipts()
        recovered["changes_frames"] = (
            self.artifact(
                "changes-" + "a" * 32 + ".json",
                encoded(self.changes_frame((original,), boundary=2)),
            ),
            self.artifact(
                "changes-" + "b" * 32 + ".json",
                encoded(self.changes_frame((alternate,), cursor=1, boundary=2)),
            ),
        )
        index = {
            "operation_id": alternate["operation_id"],
            "body_sha256": self.intent(alternate)["sha256"],
            "vault_id": self.vault,
            "device_id": self.device,
            "sequence": alternate["sequence"],
            "actual_lookup_frames": [
                {"file": frame["file"], "sha256": frame["sha256"]}
                for frame in recovered["changes_frames"]
            ],
        }
        name = f"{recovered['label']}/revision-recovery-source.json"
        recovered["recovery_index"] = self.artifact(name, encoded(index))
        return (first, recovered, final), index

    def test_matches_positive_index_to_ordered_retained_pages(self):
        steps, _ = self.indexed_journal_artifacts()
        before = deepcopy(steps)
        validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)
        self.assertEqual(steps, before)

    def test_positive_index_is_required_for_recovery_and_forbidden_for_direct_response(self):
        (first, recovered, final), _ = self.indexed_journal_artifacts()
        index = recovered["recovery_index"]
        del recovered["recovery_index"]
        steps = (first, recovered, final)
        validate_path_tree_journal_artifacts(self.vault, self.device, steps)
        with self.assertRaises(ValueError):
            validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)

        recovered["recovery_index"] = index
        first["recovery_index"] = self.artifact(
            f"{first['label']}/revision-recovery-source.json", index["raw"],
        )
        with self.assertRaises(ValueError):
            validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)

    def test_positive_index_rejects_altered_scope_intent_and_receipt(self):
        steps, index = self.indexed_journal_artifacts()
        recovered = steps[1]
        name = recovered["recovery_index"]["file"]
        for field, value in (
            ("operation_id", "9" * 32), ("vault_id", "9" * 32), ("device_id", "9" * 32),
            ("body_sha256", recovered["intent"]["sha256"]),
            ("sequence", 3), ("sequence", 2.0), ("original_lookup_missing", False),
        ):
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                recovered["recovery_index"] = self.artifact(
                    name, encoded(dict(index, **{field: value})),
                )
                validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)

    def test_positive_index_rejects_changed_lookup_names_digests_and_order(self):
        steps, index = self.indexed_journal_artifacts()
        recovered = steps[1]
        name = recovered["recovery_index"]["file"]
        first, second = index["actual_lookup_frames"]
        for frames in (
            [second, first], [first], [first, first],
            [dict(first, file=second["file"]), second], [dict(first, sha256="0" * 64), second],
        ):
            with self.subTest(frames=frames), self.assertRaises(ValueError):
                recovered["recovery_index"] = self.artifact(
                    name, encoded(dict(index, actual_lookup_frames=frames)),
                )
                validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)

    def test_positive_index_rejects_negative_filename_and_invalid_bytes(self):
        steps, _ = self.indexed_journal_artifacts()
        recovered = steps[1]
        index = recovered["recovery_index"]
        name = index["file"]
        for artifact in (
            dict(index, file=name.replace("revision-recovery-source", "revision-attempted")),
            dict(index, file="./" + name),
            dict(index, sha256="0" * 64),
            self.artifact(name, b" " * 4097),
            self.artifact(name, b'{"sequence":2,"sequence":2}'),
        ):
            with self.subTest(file=artifact["file"]), self.assertRaises(ValueError):
                recovered["recovery_index"] = artifact
                validate_path_tree_indexed_journal_artifacts(self.vault, self.device, steps)

    def test_reads_only_complete_owned_journal_from_borrowed_root(self):
        steps, _ = self.indexed_journal_artifacts()
        model = JournalDirectoryModel(steps)
        with patch.object(path_tree, "os", model.os):
            validate_path_tree_peer_journal(10, self.vault, self.device)
        expected = []
        for step in steps:
            expected.append(step["label"])
            for role, value in step.items():
                if role != "label":
                    expected.extend(
                        item["file"] for item in (value if role == "changes_frames" else (value,))
                    )
        self.assertCountEqual(model.opened, expected)
        self.assertEqual(model.descriptors, {10: ""})
        self.assertTrue(all(call.args[1] in {7, 11} for call in model.os.open.call_args_list))
        self.assertTrue(all(call.args[1] == 4097 for call in model.os.read.call_args_list))

    def test_journal_reader_rejects_unsupported_io_before_opening_anything(self):
        steps, _ = self.indexed_journal_artifacts()
        model = JournalDirectoryModel(steps)
        model.os.supports_dir_fd.clear()
        with patch.object(path_tree, "os", model.os), self.assertRaises(ValueError):
            validate_path_tree_peer_journal(10, self.vault, self.device)
        model.os.fstat.assert_not_called()
        model.os.open.assert_not_called()

    def test_journal_reader_rejects_alias_special_file_and_size_before_open(self):
        steps, _ = self.indexed_journal_artifacts()
        filename = steps[0]["receipt"]["file"]
        for field, value in (
            ("st_mode", stat.S_IFLNK | 0o600), ("st_mode", stat.S_IFIFO | 0o600),
            ("st_nlink", 2), ("st_uid", 1001), ("st_size", 4097),
        ):
            model = JournalDirectoryModel(steps)
            setattr(model.infos[filename], field, value)
            with self.subTest(field=field, value=value), patch.object(path_tree, "os", model.os):
                with self.assertRaises(ValueError):
                    validate_path_tree_peer_journal(10, self.vault, self.device)
            self.assertNotIn(filename, model.opened)
            self.assertEqual(model.descriptors, {10: ""})

    def test_journal_reader_rejects_traversal_before_opening_changes(self):
        steps, index = self.indexed_journal_artifacts()
        filename = steps[1]["recovery_index"]["file"]
        frame = dict(index["actual_lookup_frames"][0], file="../changes-" + "a" * 32 + ".json")
        steps[1]["recovery_index"] = self.artifact(
            filename, encoded(dict(index, actual_lookup_frames=[frame])),
        )
        model = JournalDirectoryModel(steps)
        with patch.object(path_tree, "os", model.os), self.assertRaises(ValueError):
            validate_path_tree_peer_journal(10, self.vault, self.device)
        self.assertFalse(any(path.startswith("changes-") for path in model.opened))
        self.assertEqual(model.descriptors, {10: ""})

    def test_journal_reader_rejects_ambiguous_sources_and_excess_directory_entries(self):
        steps, _ = self.indexed_journal_artifacts()
        label = steps[0]["label"]
        for names in (["revision-recovery-source.json"], [f"extra-{n}" for n in range(33)]):
            model = JournalDirectoryModel(steps)
            model.children[label].extend(names)
            with self.subTest(extra=len(names)), patch.object(path_tree, "os", model.os):
                with self.assertRaises(ValueError):
                    validate_path_tree_peer_journal(10, self.vault, self.device)
            self.assertEqual(model.opened, [label])
            self.assertEqual(model.descriptors, {10: ""})

    def test_journal_reader_rejects_a_short_read_or_same_size_change(self):
        steps, _ = self.indexed_journal_artifacts()
        for short in (False, True):
            model = JournalDirectoryModel(steps)

            def read(fd, limit):
                raw = model.read(fd, limit)
                if short:
                    return raw[:-1]
                model.infos[model.descriptors[fd]].st_ctime_ns += 1
                return raw

            model.os.read.side_effect = read
            with self.subTest(short=short), patch.object(path_tree, "os", model.os):
                with self.assertRaises(ValueError):
                    validate_path_tree_peer_journal(10, self.vault, self.device)
            self.assertEqual(model.descriptors, {10: ""})

    def test_provisions_fresh_private_root_and_retains_parent(self):
        model = JournalDirectoryModel(())
        name = "sync-copy-path-peer"
        with patch.object(path_tree, "os", model.os):
            with path_tree._provision_path_tree_journal_root(10) as fd:
                self.assertEqual(model.descriptors[fd], name)
                model.add(name + "/copy-path-1")
                model.infos[name].st_mtime_ns += 1
                model.infos[name].st_nlink += 1
        model.os.mkdir.assert_called_once_with(name, 0o700, dir_fd=10)
        model.os.open.assert_called_once_with(name, 7, dir_fd=10)
        model.os.close.assert_called_once_with(fd)
        self.assertEqual(model.descriptors, {10: ""})
        self.assertIn(name + "/copy-path-1", model.infos)

    def test_refuses_existing_root_and_unowned_parent_before_open(self):
        name = "sync-copy-path-peer"
        for existing in (False, True):
            model = JournalDirectoryModel(())
            if existing:
                model.add(name)
            else:
                model.infos[""].st_mode = stat.S_IFDIR | 0o755
            with self.subTest(existing=existing), patch.object(path_tree, "os", model.os):
                with self.assertRaises(ValueError), path_tree._provision_path_tree_journal_root(10):
                    self.fail("Invalid run directory was accepted")
            model.os.open.assert_not_called()
            model.os.close.assert_not_called()
            self.assertEqual(model.os.mkdir.call_count, int(existing))

    def test_releases_owned_root_on_exit_failure_and_keeps_evidence(self):
        model = JournalDirectoryModel(())
        name = "sync-copy-path-peer"
        with patch.object(path_tree, "os", model.os), self.assertRaises(ValueError):
            with path_tree._provision_path_tree_journal_root(10) as fd:
                original = model.infos[name]
                model.os.fstat.side_effect = (
                    lambda current: original if current == fd else model.infos[""]
                )
                model.infos[name] = SimpleNamespace(**vars(original))
                model.infos[name].st_ino += 1
        model.os.close.assert_called_once_with(fd)
        self.assertEqual(model.descriptors, {10: ""})
        self.assertIn(name, model.infos)

    def write_native_journal_record(self, cleanup, path, data):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        cleanup.callback(path.unlink)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)

    @contextmanager
    def native_journal(self, steps, *, link=None):
        temp_parent = Path(tempfile.gettempdir())
        self.assertEqual(temp_parent, temp_parent.resolve(strict=True))
        root = Path(tempfile.mkdtemp(prefix="opennexus-copy-path-", dir=temp_parent))
        try:
            with ExitStack() as cleanup:
                cleanup.callback(root.rmdir)
                for step in steps:
                    folder = root / step["label"]
                    folder.mkdir(mode=0o700)
                    cleanup.callback(folder.rmdir)
                    for role, value in step.items():
                        if role == "label":
                            continue
                        for artifact in value if role == "changes_frames" else (value,):
                            file = root / artifact["file"]
                            if link is None or artifact["file"] != link[0]:
                                self.write_native_journal_record(cleanup, file, artifact["raw"])
                                continue

                            target = folder / "original.bin"
                            self.write_native_journal_record(cleanup, target, artifact["raw"])
                            if link[1] == "symbolic":
                                file.symlink_to(target.name)
                            else:
                                os.link(target, file, follow_symlinks=False)
                            cleanup.callback(file.unlink)
                fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
                cleanup.callback(os.close, fd)
                yield fd
        finally:
            self.assertFalse(root.exists())

    @unittest.skipUnless(sys.platform == "linux", "requires native Linux directory descriptors")
    def test_native_journal_accepts_original_bytes_and_retains_borrowed_root(self):
        steps, _ = self.indexed_journal_artifacts()
        with self.native_journal(steps) as fd:
            owner = os.fstat(fd)
            validate_path_tree_peer_journal(fd, self.vault, self.device)
            after = os.fstat(fd)
            self.assertEqual((after.st_dev, after.st_ino), (owner.st_dev, owner.st_ino))

    @unittest.skipUnless(sys.platform == "linux", "requires native Linux directory descriptors")
    def test_native_journal_rejects_symlink_to_identical_bytes(self):
        steps, _ = self.indexed_journal_artifacts()
        name = steps[0]["receipt"]["file"]
        with self.native_journal(steps, link=(name, "symbolic")) as fd:
            with self.assertRaisesRegex(ValueError, "Invalid owned copy-path fixture journal"):
                validate_path_tree_peer_journal(fd, self.vault, self.device)
            self.assertTrue(stat.S_ISDIR(os.fstat(fd).st_mode))

    @unittest.skipUnless(sys.platform == "linux", "requires native Linux directory descriptors")
    def test_native_journal_rejects_hardlink_to_identical_bytes(self):
        steps, _ = self.indexed_journal_artifacts()
        name = steps[0]["receipt"]["file"]
        with self.native_journal(steps, link=(name, "hard")) as fd:
            with self.assertRaisesRegex(ValueError, "Invalid owned copy-path fixture journal"):
                validate_path_tree_peer_journal(fd, self.vault, self.device)
            self.assertTrue(stat.S_ISDIR(os.fstat(fd).st_mode))

    @unittest.skipUnless(sys.platform == "linux", "requires native Linux directory descriptors")
    def test_native_journal_rejects_changed_frame_bytes(self):
        steps, _ = self.indexed_journal_artifacts()
        first, second = steps[1]["changes_frames"]
        steps[1]["changes_frames"] = (dict(first, raw=first["raw"] + b" "), second)
        with self.native_journal(steps) as fd:
            with self.assertRaisesRegex(ValueError, "recovery index does not match retained evidence"):
                validate_path_tree_peer_journal(fd, self.vault, self.device)

    @unittest.skipUnless(sys.platform == "linux", "requires native Linux directory descriptors")
    def test_native_journal_root_is_exclusive_and_only_closes_its_descriptor(self):
        name = "sync-copy-path-peer"
        with self.native_journal(()) as parent:
            try:
                with path_tree._provision_path_tree_journal_root(parent) as fd:
                    child = os.fstat(fd)
                    self.assertEqual(stat.S_IMODE(child.st_mode), 0o700)
                    record = os.stat(name, dir_fd=parent, follow_symlinks=False)
                    self.assertEqual((child.st_dev, child.st_ino), (record.st_dev, record.st_ino))
                    with self.assertRaises(ValueError), path_tree._provision_path_tree_journal_root(parent):
                        self.fail("Existing journal root was reopened")
                with self.assertRaises(OSError):
                    os.fstat(fd)
                self.assertTrue(stat.S_ISDIR(os.fstat(parent).st_mode))
            finally:
                try:
                    os.rmdir(name, dir_fd=parent)
                except FileNotFoundError:
                    pass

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

    def inbox_entry(self, receipt, state):
        sequence = receipt["sequence"]
        revision = {key: receipt[key] for key in (
            "vault_id", "device_id", "sequence", "file_id", "base_revision",
            "path", "operation", "hash", "size", "operation_id",
        ) if key != "device_id"}
        return {
            "binding": self.binding, "sequence": sequence, "revision": encoded(revision).decode(),
            "operation_id": f"89389d8a-dd5c-4b34-881e-9316abcf9d0{sequence}",
            "rename_id": f"1ee5774d-165e-412d-b6e4-7ed9394f200{sequence}", "state": state,
        }

    def before_delete_observations(self):
        seed = self.receipts()[:2]
        downloaded = {
            "sync_bindings": {"id": self.binding, "remote_vault": self.vault, "state": "active", "cursor": 2},
            "sync_heads": {}, "sync_inbox": [], "sync_conflicts": [], "files": {}, "paths": {},
        }
        for receipt in seed:
            file_id, path, digest = (receipt[key] for key in ("file_id", "path", "hash"))
            downloaded["sync_heads"][file_id] = {
                "binding": self.binding, "file_id": file_id, "revision": receipt["sequence"], "path": path, "hash": digest,
            }
            downloaded["sync_inbox"].append(self.inbox_entry(receipt, "applied"))
            downloaded["files"][file_id] = {"id": file_id, "path": path, "hash": digest, "revision": 1, "deleted": 0}
            downloaded["paths"][path] = {"kind": "regular", "hash": digest, "size": receipt["size"]}
        old = "notes/original.md"
        alternate = "notes/Résumé.md/part.md"
        recreated = deepcopy(downloaded)
        recreated["files"][self.original_id].update(path=".ainote/retired/" + self.original_id, revision=2, deleted=1)
        recreated["files"][self.alternate_id].update(path=old, revision=2)
        recreated["paths"] = {
            old: deepcopy(downloaded["paths"][alternate]),
            "notes/Résumé.md": {"kind": "absent"}, alternate: {"kind": "absent"},
            alternate + "/nested-copy.md": {"kind": "absent"},
        }
        return seed, downloaded, recreated

    def test_before_delete_matches_original_puts_and_unsynced_recreation(self):
        values = self.before_delete_observations()
        retained = deepcopy(values)
        validate_path_tree_before_delete(self.vault, self.binding, *values)
        self.assertEqual(values, retained)

    def test_before_delete_rejects_changed_apply_identity_or_remote_head(self):
        for change in ("apply-id", "receipt-bytes", "head", "cursor"):
            seed, downloaded, recreated = self.before_delete_observations()
            if change == "apply-id":
                recreated["sync_inbox"][0]["rename_id"] = "f1f0f329-2d98-474f-a8df-11bb630e17b6"
            elif change == "receipt-bytes":
                recreated["sync_inbox"][0]["revision"] = downloaded["sync_inbox"][0]["revision"] + " "
            elif change == "head":
                recreated["sync_heads"][self.alternate_id]["path"] = "notes/original.md"
            else:
                recreated["sync_bindings"]["cursor"] = 3
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_before_delete(self.vault, self.binding, seed, downloaded, recreated)

    def test_before_delete_rejects_wrong_tombstone_recreated_bytes_or_alternate_parent(self):
        for change in ("tombstone", "revision", "bytes", "parent"):
            seed, downloaded, recreated = self.before_delete_observations()
            if change == "tombstone":
                recreated["files"][self.original_id]["path"] = "notes/original.md"
            elif change == "revision":
                recreated["files"][self.alternate_id]["revision"] += 1
            elif change == "bytes":
                recreated["paths"]["notes/original.md"]["hash"] = seed[0]["hash"]
            else:
                recreated["paths"]["notes/Résumé.md"]["kind"] = "directory"
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_path_tree_before_delete(self.vault, self.binding, seed, downloaded, recreated)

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
            "sync_inbox": self.inbox_entry(deleted, "conflict"),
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

    def test_preconditions_use_remote_operation_from_original_inbox_revision(self):
        _, _, deleted = self.receipts()
        sample = self.preconditions()
        sample["sync_inbox"]["revision"] = sample["sync_inbox"]["revision"].replace(
            deleted["operation_id"], self.receipts()[0]["operation_id"],
        )
        with self.assertRaises(ValueError):
            self.validate_preconditions(sample)
        sample = self.preconditions()
        sample["sync_inbox"]["rename_id"] = sample["sync_inbox"]["operation_id"]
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

    def rejection_snapshot(self):
        _, alternate, deleted = self.receipts()
        scope = {"binding": self.binding, "sequence": deleted["sequence"], "rows": []}
        return {
            "preconditions": self.preconditions(),
            "sync_resolutions": deepcopy(scope),
            "sync_review_receipts": deepcopy(scope),
            "operations": [
                {"operation_id": "8" * 32, "fingerprint": "a" * 64, "state": "committed"},
                {"operation_id": "9" * 32, "fingerprint": "b" * 64, "state": "committed"},
            ],
            "outbox": [{
                "operation_id": "8" * 32, "file_id": self.alternate_id, "revision": 4,
                "path": "notes/original.md", "hash": alternate["hash"],
                "operation": "put", "state": "pending",
            }],
            "spool": {
                "path": ".ainote/sync-spool/" + alternate["hash"], "kind": "regular",
                "hash": alternate["hash"], "size": 17,
            },
        }

    def validate_rejection(self, before, after):
        validate_path_tree_rejection(self.vault, self.binding, *self.receipts(), before, after)

    def test_rejection_comparison_ignores_row_order_and_keeps_its_inputs(self):
        before = self.rejection_snapshot()
        after = deepcopy(before)
        after["operations"].reverse()
        inputs = deepcopy((before, after))
        self.validate_rejection(before, after)
        self.assertEqual((before, after), inputs)

    def test_rejection_rejects_orphan_receipt_or_recorded_decision_on_either_side(self):
        for table in ("sync_resolutions", "sync_review_receipts"):
            for index in (0, 1):
                snapshots = (self.rejection_snapshot(), self.rejection_snapshot())
                snapshots[index][table]["rows"].append({"unexpected": "nonempty"})
                with self.subTest(table=table, index=index), self.assertRaises(ValueError):
                    self.validate_rejection(*snapshots)

    def test_rejection_requires_the_exact_scope_for_each_empty_table(self):
        before = self.rejection_snapshot()
        after = deepcopy(before)
        after["sync_review_receipts"]["sequence"] = 2
        with self.assertRaises(ValueError):
            self.validate_rejection(before, after)
        after = deepcopy(before)
        after["sync_resolutions"]["binding"] = "64e1159f-cdae-4544-8c02-68d377747207"
        with self.assertRaises(ValueError):
            self.validate_rejection(before, after)

    def test_rejection_rejects_new_operations_and_mutated_outbox_or_live_file(self):
        before = self.rejection_snapshot()
        after = deepcopy(before)
        after["operations"].append(dict(after["operations"][0], operation_id="7" * 32))
        with self.assertRaises(ValueError):
            self.validate_rejection(before, after)
        after = deepcopy(before)
        after["outbox"][0]["state"] = "acked"
        with self.assertRaises(ValueError):
            self.validate_rejection(before, after)
        after = deepcopy(before)
        after["preconditions"]["files"]["revision"] += 1
        with self.assertRaises(ValueError):
            self.validate_rejection(before, after)

    def test_rejection_rejects_even_matching_unbounded_or_duplicate_journals(self):
        for count, duplicate in ((17, False), (2, True)):
            before = self.rejection_snapshot()
            first = before["operations"][0]
            before["operations"] = [
                dict(first, operation_id=first["operation_id"] if duplicate else f"{n:032d}")
                for n in range(count)
            ]
            with self.subTest(count=count, duplicate=duplicate), self.assertRaises(ValueError):
                self.validate_rejection(before, deepcopy(before))

    def test_rejection_requires_preexisting_unchanged_occupant_spool(self):
        for change in ({"size": 18}, {"kind": "absent"}, {"hash": "7" * 64}, {"path": ".ainote/sync-spool/other"}):
            before = self.rejection_snapshot()
            after = deepcopy(before)
            after["spool"].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.validate_rejection(before, after)
        before = self.rejection_snapshot()
        del before["spool"]
        with self.assertRaises(ValueError):
            self.validate_rejection(before, self.rejection_snapshot())

class RecoveredPeerJournal(unittest.TestCase):
    def setUp(self):
        self.peer = Peer.__new__(Peer)
        self.peer.root = Path("owned-fixture-peer")
        self.peer.device = "2" * 32
        self.peer.vault = "1" * 32
        self.peer._retain_recovered_lookup = True
        self.peer.request = Mock(side_effect=AssertionError("Unexpected transport"))
        self.peer.upload = Mock(side_effect=AssertionError("Unexpected upload"))
        self.payload = b"fixture"
        body = {
            "operation_id": "3" * 32, "file_id": "4" * 32, "base_revision": 0,
            "path": "peer-note.md", "operation": "put",
            "content_hash": sha256(self.payload).hexdigest(), "size": len(self.payload),
        }
        self.intent = {
            "body": body, "device_id": self.peer.device, "sha256": sha256(encoded(body)).hexdigest(),
        }
        self.receipt = {
            **body, "vault_id": self.peer.vault, "device_id": self.peer.device,
            "sequence": 1, "hash": body["content_hash"],
        }
        self.frames = [{"file": f"changes-{'5' * 32}.json", "sha256": "6" * 64}]
        self.receipts = [self.receipt]
        self.peer.changes = Mock(side_effect=self.changes)
        self.write = Mock()
        self.cached = False

    def changes(self):
        self.peer.last_lookup = self.frames
        return self.receipts

    def publish(self):
        with (
            patch.object(Path, "is_symlink", return_value=False),
            patch.object(Path, "mkdir"),
            patch.object(Path, "exists", autospec=True, side_effect=lambda path: (
                path.name == "revision-intent.json"
                or (self.cached and path.name == "revision-receipt.json")
            )),
            patch.object(Path, "stat", return_value=SimpleNamespace(st_size=len(self.payload))),
            patch.object(Path, "read_bytes", return_value=self.payload),
            patch("android_sync_peer.original.read_json", side_effect=lambda path: (
                self.intent if path.name == "revision-intent.json" else self.receipt
            )),
            patch("android_sync_peer.original.atomic_json", self.write),
        ):
            result = self.peer._publish("step-one", "peer-note.md", self.payload)
        self.peer.request.assert_not_called()
        self.peer.upload.assert_not_called()
        return result

    def test_records_current_positive_frames_after_the_durable_receipt(self):
        self.peer.last_lookup = [{"file": "prior-negative-lookup"}]
        self.assertIs(self.publish(), self.receipt)
        self.peer.changes.assert_called_once_with()
        receipt_write, index_write = self.write.call_args_list
        self.assertEqual(receipt_write.args[0].name, "revision-receipt.json")
        self.assertIs(receipt_write.args[1], self.receipt)
        self.assertEqual(index_write.args[0].name, "revision-recovery-source.json")
        self.assertEqual(index_write.args[1], {
            "operation_id": self.receipt["operation_id"], "body_sha256": self.intent["sha256"],
            "vault_id": self.peer.vault, "device_id": self.peer.device, "sequence": 1,
            "actual_lookup_frames": self.frames,
        })
        self.assertEqual(index_write.kwargs, {"exclusive": True})

    def test_generic_peer_and_cached_receipt_keep_their_original_behavior(self):
        self.peer._retain_recovered_lookup = False
        self.assertIs(self.publish(), self.receipt)
        self.assertEqual(self.write.call_args.args[0].name, "revision-receipt.json")
        self.write.assert_called_once()
        self.write.reset_mock()
        self.peer.changes.reset_mock()
        self.peer._retain_recovered_lookup = True
        self.cached = True
        self.assertIs(self.publish(), self.receipt)
        self.peer.changes.assert_not_called()
        self.write.assert_not_called()

    def test_does_not_write_positive_index_for_wrong_or_ambiguous_receipts(self):
        for values in ([dict(self.receipt, device_id="7" * 32)], [self.receipt, self.receipt]):
            with self.subTest(rows=len(values)), self.assertRaises(RuntimeError):
                self.receipts = values
                self.publish()
            self.write.assert_not_called()
            self.peer.request.assert_not_called()

    def test_index_failure_preserves_original_receipt_and_does_not_replay(self):
        def write(path, value, *, exclusive):
            if path.name == "revision-recovery-source.json":
                raise OSError("Fixture index write failed")

        self.write.side_effect = write
        with self.assertRaises(OSError):
            self.publish()
        self.assertEqual([call.args[0].name for call in self.write.call_args_list],
                         ["revision-receipt.json", "revision-recovery-source.json"])
        self.peer.request.assert_not_called()
        self.peer.upload.assert_not_called()


if __name__ == "__main__":
    unittest.main()
