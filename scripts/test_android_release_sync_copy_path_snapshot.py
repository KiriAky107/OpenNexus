"""Fixed copy-path snapshot queries against SQLite in memory."""
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import patch

import android_release_sync_copy_path_snapshot as snapshot


class CopyPathSnapshotTests(unittest.TestCase):
    identity = dict(avd="opennexus-ci-123-1", qemu="1", api="36", build_type="userdebug",
                    debuggable="1", boot_id="100ba019-a58e-4c6e-a836-de6e4ea7b900")
    binding = "6144daab-39fe-4c19-9e36-153dda53233c"
    association = "f276a93d-a73a-4531-a8d9-985ecb7ba9bf"

    def database(self):
        db = sqlite3.connect(":memory:")
        db.executescript("""
            CREATE TABLE sync_bindings(id,remote_vault,state,cursor);
            CREATE TABLE sync_heads(binding,file_id,revision,path,hash);
            CREATE TABLE sync_inbox(binding,sequence,revision,operation_id,rename_id,state);
            CREATE TABLE sync_conflicts(binding);
            CREATE TABLE files(id,path,hash,revision,deleted);
            CREATE TABLE mobile_sync_binding_intents(operation_id,request_hash,state,attempt_revision,request,binding);
            CREATE TABLE credential_store(payload);
        """)
        db.execute("INSERT INTO sync_bindings VALUES (?,?,?,?)", (self.binding, "a"*32, "active", 2))
        receipt = json.dumps(dict(id=self.binding, remote_vault="a"*32, cursor=0,
                                  endpoint="https://sample.invalid", account="owned"))
        db.execute("INSERT INTO mobile_sync_binding_intents VALUES (?,?,?,?,?,?)",
                   (self.association, "b"*64, "bound", 1, "outside projected columns", receipt))
        for sequence, file_id, path in ((2, "d"*32, "notes/Résumé.md/part.md"), (1, "c"*32, "notes/original.md")):
            db.execute("INSERT INTO sync_heads VALUES (?,?,?,?,?)", (self.binding, file_id, sequence, path, "e"*64))
            db.execute("INSERT INTO sync_inbox VALUES (?,?,?,?,?,?)",
                       (self.binding, sequence, "{}", str(sequence), str(sequence+2), "applied"))
            db.execute("INSERT INTO files VALUES (?,?,?,?,?)", (file_id, path, "e"*64, 1, 0))
        return db

    def test_reads_fixed_columns_and_orders_inbox_by_remote_sequence(self):
        with closing(self.database()) as db:
            statements = []
            db.set_trace_callback(statements.append)
            value = snapshot._read_rows(db, self.association)
        rows = value["rows"]
        self.assertEqual(set(rows), {"sync_bindings", "sync_heads", "sync_inbox", "sync_conflicts", "files"})
        self.assertEqual(rows["sync_bindings"]["id"], self.binding)
        self.assertEqual([row["sequence"] for row in rows["sync_inbox"]], [1, 2])
        self.assertEqual(set(rows["sync_heads"]), {"c"*32, "d"*32})
        self.assertEqual(set(value["association"]), {"operation_id", "request_hash", "state", "attempt_revision"})
        self.assertFalse(any("credential_store" in sql or ",request " in sql for sql in statements))

    def test_rejects_wrong_binding_association_duplicate_files_or_large_revision(self):
        checks = (
            ("UPDATE sync_heads SET binding='foreign'", self.association),
            ("UPDATE sync_inbox SET sequence=1", self.association),
            ("UPDATE files SET id='cccccccccccccccccccccccccccccccc'", self.association),
            ("UPDATE sync_inbox SET revision=hex(zeroblob(2500))", self.association),
            ("UPDATE mobile_sync_binding_intents SET binding='{}'", self.association),
            ("SELECT 1", self.binding),
        )
        for statement, identifier in checks:
            with self.subTest(statement=statement), closing(self.database()) as db:
                db.execute(statement)
                with self.assertRaises(ValueError):
                    snapshot._read_rows(db, identifier)

    def test_rejects_extra_row_without_filtering_it_to_another_binding(self):
        with closing(self.database()) as db:
            db.execute("INSERT INTO sync_conflicts VALUES ('foreign')")
            with self.assertRaises(RuntimeError):
                snapshot._read_rows(db, self.association)

    def manifest(self):
        files = {name: {"bytes": 17, "sha256": "a"*64} for name in snapshot._DATABASE_FILES}
        return dict(package=snapshot.APP, files=files, identity=self.identity,
                    app_stopped_before_and_after=True, credential_store_copied=False,
                    SQL_executed_on_device=False, normal_phone_permissions_verified=False)

    def test_project_copies_only_host_and_rechecks_originals_after_the_sql(self):
        original = Path.cwd() / "unused-copy-path-original"
        working = Path.cwd() / "unused-copy-path-working"
        manifest = self.manifest()
        raw_manifest = json.dumps(manifest).encode("utf-8")
        run = {"GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1"}
        with patch.dict(snapshot.os.environ, run), patch.object(snapshot, "_check_layout") as layout, \
                patch.object(snapshot, "bounded_bytes", return_value=raw_manifest) as read_manifest, \
                patch.object(snapshot, "copy_originals") as copy_originals, \
                patch.object(snapshot, "file_hash", return_value=(17, "a"*64)) as file_hash, \
                patch.object(snapshot, "open_copy", side_effect=lambda *_: self.database()) as open_copy:
            value = snapshot.project_copy_path_database(
                original, working, identity=self.identity, association_id=self.association,
            )
        self.assertEqual(value["identity"], self.identity)
        self.assertIsNot(value["identity"], self.identity)
        self.assertEqual(value["association"]["operation_id"], self.association)
        copy_originals.assert_called_once_with(original, working, {
            "files": {name: manifest["files"][name] for name in snapshot._HOST_FILES},
        })
        open_copy.assert_called_once_with(working / snapshot.DATABASES[1], snapshot._COLUMNS)
        self.assertEqual(layout.call_count, 2)
        self.assertEqual(read_manifest.call_count, 2)
        self.assertEqual({call.args[0] for call in file_hash.call_args_list},
                         {original / name for name in snapshot._HOST_FILES})

    def test_manifest_rejects_foreign_identity_and_extra_content(self):
        original = Path.cwd() / "unused-copy-path-original"
        for change in ("identity", "content"):
            manifest = deepcopy(self.manifest())
            if change == "identity":
                manifest["identity"]["boot_id"] = "d1fbbc8f-029c-4d9e-85b2-7609ba0e4d3d"
            else:
                manifest["files"]["vault/notes/original.md"] = {"bytes": 1, "sha256": "a"*64}
            with self.subTest(change=change), patch.object(snapshot, "strict_json", return_value=manifest):
                with self.assertRaises(ValueError):
                    snapshot._host_manifest(original, b"manifest", self.identity)


if __name__ == "__main__":
    unittest.main()
