"""Fixed copy-path snapshot queries against SQLite in memory."""
from contextlib import closing
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
import shlex
import sqlite3
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import android_release_sync_copy_path_snapshot as snapshot
import test_android_sync_conflict_path_tree as fixture


def local_evidence(seed, recreated):
    intents, outbox, operations = [], [], {}
    for index, kind, destination in ((0, "delete", ""), (1, "rename", snapshot.ORIGINAL_PATH)):
        original = seed[index]
        file_id, digest, path = (original[name] for name in ("file_id", "hash", "path"))
        revision = recreated["files"][file_id]["revision"]
        operation_id = ("a6dc2fed-e3db-4f6d-a37a-944b3869ec18", "47dd4e46-4fa1-49f7-9831-0474c02a1309")[index]
        intents.append(f"{operation_id}\n{digest}\n".encode("ascii"))
        outbox.append(dict(operation_id=operation_id, file_id=file_id, revision=revision,
                           path=snapshot.ORIGINAL_PATH, hash="" if index == 0 else digest,
                           operation="delete" if index == 0 else "put", state="pending"))
        fingerprint = sha256(f'["{kind}","{path}","{destination}","{digest}","local"]'.encode("utf-8")).hexdigest()
        operations[operation_id] = (fingerprint, dict(file_id=file_id, path=snapshot.ORIGINAL_PATH, hash=digest,
            revision=revision, deleted=index == 0, is_folder=False, expected=digest))
    return {"driver_intents": tuple(intents), "local_edits": {"outbox": outbox, "operations": operations}}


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
            CREATE TABLE outbox(operation_id,file_id,revision,path,hash,operation,state,content);
            CREATE TABLE operations(operation_id,fingerprint,state,result);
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
        self.assertFalse(any("credential_store" in sql or ",request " in sql or "content" in sql for sql in statements))

    def test_recreated_reads_pending_edits_in_native_order_and_matches_frozen_intents(self):
        seed, _, recreated = fixture.CopyPathConflictFixture().before_delete_observations()
        evidence = local_evidence(seed, recreated)
        with closing(self.database()) as db:
            db.execute("INSERT INTO operations VALUES ('foreign','hash','other','{}')")
            for record in evidence["local_edits"]["outbox"]:
                identifier = record["operation_id"]
                fingerprint, result = evidence["local_edits"]["operations"][identifier]
                db.execute("INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?)", (*record.values(), b"private"))
                db.execute("INSERT INTO operations VALUES (?,?,?,?)", (identifier, fingerprint, "committed", json.dumps(result)))
            value = snapshot._read_rows(db, self.association, stage="recreated")
            self.assertEqual(value["local_edits"], evidence["local_edits"])
            with self.assertRaises(RuntimeError):
                snapshot._read_rows(db, self.association)
        snapshot.verify_copy_path_local_edits({"rows": recreated, **evidence}, seed)

    def test_rejects_replaced_intents_outbox_order_and_native_fingerprint(self):
        seed, _, recreated = fixture.CopyPathConflictFixture().before_delete_observations()
        for change in ("intent", "order", "fingerprint", "result", "outbox-state"):
            observed = {"rows": recreated, **local_evidence(seed, recreated)}
            edits = observed["local_edits"]
            first = edits["outbox"][0]["operation_id"]
            if change == "intent":
                original, alternate = observed["driver_intents"]
                observed["driver_intents"] = (b"0" + original[1:], alternate)
            elif change == "order":
                edits["outbox"].reverse()
            elif change == "fingerprint":
                edits["operations"][first] = ("0"*64, edits["operations"][first][1])
            elif change == "result":
                edits["operations"][first][1]["is_folder"] = True
            else:
                edits["outbox"][0]["state"] = "acked"
            with self.subTest(change=change), self.assertRaises(ValueError):
                snapshot.verify_copy_path_local_edits(observed, seed)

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
        open_copy.assert_called_once_with(working / snapshot.DATABASES[1], snapshot._TABLES)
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


class CopyPathStoppedCollectionTests(unittest.TestCase):
    app = "/data/user/0/" + snapshot.APP
    root = app + "/files/"
    alt_parent = root + "vault/notes/Résumé.md"
    original_file = root + "vault/notes/original.md"
    alternate_file = alt_parent + "/part.md"

    def observer(self, stage):
        self.commands = []
        self.directories = {self.app, self.root.rstrip("/"), self.root + "vault", self.root + "vault/notes"}
        self.files = {self.original_file: (b"recreated content", 1, 40)}
        self.links = set()
        self.errors = {}
        self.uid = b"0\n"
        if stage == "downloaded":
            self.directories.add(self.alt_parent)
            self.files = {
                self.original_file: (b"old content", 1, 39),
                self.alternate_file: (b"recreated content", 1, 40),
            }
        observer = object.__new__(snapshot.StoppedReleaseObserver)
        observer.allowed = set(snapshot._DATABASE_FILES)
        observer.device = self.device
        observer.output = Path("unused-copy-path-original")
        observer.identity = dict(CopyPathSnapshotTests.identity)
        observer.discover_data_root = Mock(return_value=self.root)
        observer.require_stopped = Mock()
        observer.copy_stopped = Mock()
        return observer

    def device(self, mode, transport, command, *, check):
        self.assertEqual((mode, transport, check), ("shell", "-T", False))
        args = tuple(shlex.split(command))
        self.commands.append(args)
        if args in self.errors:
            return self.errors[args]
        name = args[-1]
        content = self.files.get(name)
        status, stdout = 0, b""
        if args == ("id", "-u"):
            stdout = self.uid
        elif args[:3] == ("test", "!", "-L"):
            status = int(name in self.links)
        elif args[:2] == ("test", "-e"):
            status = int(name not in self.directories and content is None)
        elif args[:2] == ("test", "-d"):
            status = int(name not in self.directories)
        elif args[:2] == ("test", "-f"):
            status = int(content is None)
        elif args[0] == "realpath":
            stdout = (name.replace("/data/user/0/", "/data/data/", 1) + "\n").encode()
        elif args[:3] == ("stat", "-c", "%s:%h:%i") and content is not None:
            data, links, inode = content
            stdout = f"{len(data)}:{links}:{inode}\n".encode()
        elif args[0] == "sha256sum" and content is not None:
            stdout = f"{sha256(content[0]).hexdigest()}  {name}\n".encode()
        elif args[:4] == ("run-as", snapshot.DRIVER, "sh", "-c"):
            candidates = snapshot._INTENTS
            index = next(i for i, filename in enumerate(candidates) if filename in args[4])
            self.assertIn("head -c 103 no_backup/" + candidates[index], args[4])
            seed, _, recreated = fixture.CopyPathConflictFixture().before_delete_observations()
            stdout = local_evidence(seed, recreated)["driver_intents"][index]
        else:
            self.fail(f"Unexpected copy-path command {args}")
        return SimpleNamespace(returncode=status, stdout=stdout, stderr=b"")

    def collect(self, observer, stage):
        run = {"GITHUB_RUN_ID": "123", "GITHUB_RUN_ATTEMPT": "1"}
        association_id = CopyPathSnapshotTests.association
        working = Path("unused-copy-path-working")
        with patch.dict(snapshot.os.environ, run), patch.object(snapshot, "project_copy_path_database",
                return_value={"rows": {"files": {}}, "identity": observer.identity}) as project:
            self.project = project
            value = snapshot.collect_copy_path_snapshot(observer, working, stage=stage, association_id=association_id)
        project.assert_called_once_with(observer.output / "snapshot", working,
            identity=observer.identity, association_id=association_id, stage=stage)
        return value

    def test_brackets_downloaded_fixed_paths_and_does_not_read_content_bytes(self):
        observer = self.observer("downloaded")
        value = self.collect(observer, "downloaded")
        self.assertEqual(value["android_root"], self.root)
        self.assertEqual(value["rows"]["paths"], {
            "notes/original.md": {"kind": "regular", "size": 11, "hash": sha256(b"old content").hexdigest()},
            "notes/Résumé.md/part.md": {"kind": "regular", "size": 17, "hash": sha256(b"recreated content").hexdigest()},
        })
        observer.copy_stopped.assert_called_once_with(self.root, "snapshot")
        self.assertEqual(observer.require_stopped.call_count, 2)
        self.assertEqual(self.commands.count(("sha256sum", self.original_file)), 2)
        self.assertEqual(self.commands.count(("sha256sum", self.alternate_file)), 2)
        self.assertFalse(any(cmd[0] in {"cat", "head", "pull"} for cmd in self.commands))

    def test_recreated_paths_derive_descendant_absence_from_missing_nonlink_parent(self):
        observer = self.observer("recreated")
        value = self.collect(observer, "recreated")
        paths = value["rows"]["paths"]
        self.assertEqual(len(value["driver_intents"]), 2)
        self.assertEqual(observer.require_stopped.call_count, 3)
        self.assertEqual(paths["notes/original.md"]["hash"], sha256(b"recreated content").hexdigest())
        self.assertTrue(all(paths[name] == {"kind": "absent"} for name in paths if name != "notes/original.md"))
        self.assertEqual(self.commands.count(("test", "!", "-L", self.alt_parent)), 2)
        self.assertEqual(self.commands.count(("test", "-e", self.alt_parent)), 2)
        self.assertFalse(any(cmd[-1].startswith(self.alt_parent + "/") for cmd in self.commands))

    def test_refuses_links_non_root_and_unexpected_path_replies_before_copy(self):
        for failure in ("symlink", "hardlink", "uid", "unknown"):
            observer = self.observer("recreated")
            if failure == "symlink":
                self.links.add(self.alt_parent)
            elif failure == "hardlink":
                self.files[self.original_file] = (b"recreated content", 2, 40)
            elif failure == "uid":
                self.uid = b"2000\n"
            else:
                self.errors[("test", "-e", self.alt_parent)] = SimpleNamespace(returncode=1, stdout=b"", stderr=b"denied")
            with self.subTest(failure=failure), self.assertRaises(ValueError):
                self.collect(observer, "recreated")
            observer.copy_stopped.assert_not_called()

    def test_refuses_same_bytes_with_replaced_inode_before_sql(self):
        observer = self.observer("recreated")
        def replace_file(*_):
            self.files[self.original_file] = (b"recreated content", 1, 41)
        observer.copy_stopped.side_effect = replace_file
        with self.assertRaises(ValueError):
            self.collect(observer, "recreated")
        self.project.assert_not_called()

    def test_partial_private_intent_stops_before_second_read_and_sql(self):
        observer = self.observer("recreated")
        prepared_device = observer.device

        def partial_device(*args, **kwargs):
            reply = prepared_device(*args, **kwargs)
            if shlex.split(args[2])[0] == "run-as":
                return SimpleNamespace(returncode=0, stdout=reply.stdout[:-1], stderr=b"")
            return reply

        observer.device = partial_device
        with self.assertRaises(ValueError):
            self.collect(observer, "recreated")
        self.assertEqual(sum(cmd[0] == "run-as" for cmd in self.commands), 1)
        self.project.assert_not_called()

    def test_invalid_stage_or_extra_copy_path_never_reads_device(self):
        for stage, paths in (("unknown", set()), ("downloaded", {"vault/notes/original.md"})):
            observer = self.observer(stage)
            observer.allowed.update(paths)
            with self.subTest(stage=stage), self.assertRaises(ValueError):
                self.collect(observer, stage)
            self.assertEqual(self.commands, [])
            observer.discover_data_root.assert_not_called()


if __name__ == "__main__":
    unittest.main()
