"""Read copy-path fixture rows from a stopped, owned Android snapshot."""
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3

from android_release_observation import APP, DATABASES, MAX_FILE, StoppedReleaseObserver, admit_identity, admit_root
from android_release_sync_quota_snapshot import (
    bounded_bytes, copy_originals, file_hash, open_copy, rows, safe_path, strict_json,
)
from android_runtime_probe import DRIVER
from android_sync_conflict_path_tree import ALTERNATE_CONTENT, ALTERNATE_HEAD_PATH, ORIGINAL_CONTENT, ORIGINAL_PATH

_ERROR = "RELEASE_SYNC_COPY_PATH_SNAPSHOT_SCOPE"
_HOST = DATABASES[1]
_HOST_FILES = frozenset(_HOST + suffix for suffix in ("", "-wal", "-shm"))
_DATABASE_FILES = frozenset(db + suffix for db in DATABASES for suffix in ("", "-wal", "-shm"))
_LAYOUT = {
    ".": {"snapshot.json", "vault", *(name for name in _DATABASE_FILES if "/" not in name)},
    "vault": {".ainote"},
    "vault/.ainote": {name.rsplit("/", 1)[-1] for name in _HOST_FILES},
}
_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_HASH = re.compile(r"[0-9a-f]{64}")
_ALTERNATE_PARENT = ALTERNATE_HEAD_PATH.rsplit("/", 1)[0]
_COLUMNS = {
    "sync_bindings": ("id,remote_vault,state,cursor", 1),
    "sync_heads": ("binding,file_id,revision,path,hash", 2),
    "sync_inbox": ("binding,sequence,revision,operation_id,rename_id,state", 2),
    "sync_conflicts": ("binding", 0),
    "files": ("id,path,hash,revision,deleted", 2),
    "mobile_sync_binding_intents": ("operation_id,request_hash,state,attempt_revision,binding", 1),
    "outbox": ("operation_id,file_id,revision,path,hash,operation,state", 0),
}
_TABLES = (*_COLUMNS, "operations")
_INTENT_SIZE = 36 + 1 + 64 + 1
_INTENTS = ("owned-copy-path-local-delete-intent", "owned-copy-path-local-move-intent")


def _need(value):
    if not value:
        raise ValueError(_ERROR)


def _check_layout(original):
    for relative, allowed in _LAYOUT.items():
        directory = original / relative
        safe_path(directory)
        _need(directory.is_dir())
        for entry in directory.iterdir():
            _need(entry.name in allowed)
            safe_path(entry)


def _host_manifest(original, raw, identity):
    manifest = strict_json(raw)
    _need(type(manifest) is dict and manifest.keys() == {
        "package", "identity", "files", "app_stopped_before_and_after",
        "credential_store_copied", "SQL_executed_on_device", "normal_phone_permissions_verified",
    } and manifest["package"] == APP and manifest["identity"] == identity
        and manifest["app_stopped_before_and_after"] is True
        and manifest["credential_store_copied"] is False
        and manifest["SQL_executed_on_device"] is False
        and manifest["normal_phone_permissions_verified"] is False)
    files = manifest["files"]
    _need(type(files) is dict and files.keys() == _DATABASE_FILES)
    for name, metadata in files.items():
        if metadata is None:
            path = original / name
            _need(name.endswith(("-wal", "-shm")) and not path.exists() and not path.is_symlink())
        else:
            _need(type(metadata) is dict and metadata.keys() == {"bytes", "sha256"}
                  and type(metadata["bytes"]) is int and 0 <= metadata["bytes"] <= MAX_FILE
                  and type(metadata["sha256"]) is str and _HASH.fullmatch(metadata["sha256"]))
    return {name: files[name] for name in _HOST_FILES}


def _read_rows(db, association_id, *, stage="downloaded"):
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16384)
    values = {table: rows(db, table, columns, 2 if table == "outbox" and stage == "recreated" else count)
              for table, (columns, count) in _COLUMNS.items()}
    binding, = values["sync_bindings"]
    association, = values["mobile_sync_binding_intents"]
    _need(type(binding["id"]) is str and _UUID.fullmatch(binding["id"])
          and type(binding["remote_vault"]) is str and re.fullmatch(r"[0-9a-f]{32}", binding["remote_vault"])
          and binding["state"] == "active" and type(binding["cursor"]) is int and binding["cursor"] == 2
          and association["operation_id"] == association_id and association["state"] == "bound"
          and type(association["request_hash"]) is str and _HASH.fullmatch(association["request_hash"])
          and type(association["attempt_revision"]) is int and association["attempt_revision"] >= 1)
    raw_binding = association.pop("binding")
    _need(type(raw_binding) is str and 0 < len(raw_binding.encode("utf-8")) <= 4096)
    receipt = strict_json(raw_binding)
    _need(type(receipt) is dict and receipt.keys() == {"id", "endpoint", "remote_vault", "account", "cursor"}
          and receipt["id"] == binding["id"] and receipt["remote_vault"] == binding["remote_vault"]
          and type(receipt["cursor"]) is int and receipt["cursor"] == 0
          and type(receipt["endpoint"]) is str and type(receipt["account"]) is str)
    heads = values["sync_heads"]
    inbox = values["sync_inbox"]
    files = values["files"]
    _need(all(row["binding"] == binding["id"] for row in heads + inbox))
    _need(all(type(row["sequence"]) is int for row in inbox)
          and sorted(row["sequence"] for row in inbox) == [1, 2])
    _need(all(type(row["revision"]) is str and 0 < len(row["revision"].encode("utf-8")) <= 4096
              for row in inbox))
    for records, key in ((heads, "file_id"), (files, "id")):
        _need(all(type(row[key]) is str and re.fullmatch(r"[A-Za-z0-9-]{16,80}", row[key])
                  for row in records) and records[0][key] != records[1][key])
    outbox = values["outbox"]
    operations = {}
    if outbox:
        identifiers = tuple(row["operation_id"] for row in outbox)
        _need(all(type(value) is str and _UUID.fullmatch(value) for value in identifiers)
              and len(set(identifiers)) == 2)
        records = db.execute(
            "SELECT operation_id,fingerprint,state,result FROM operations WHERE operation_id IN (?,?) LIMIT 3",
            identifiers,
        ).fetchall()
        _need(len(records) == 2 and {row[0] for row in records} == set(identifiers))
        for operation_id, fingerprint, state, raw in records:
            _need(state == "committed" and type(fingerprint) is str and _HASH.fullmatch(fingerprint)
                  and type(raw) is str and 0 < len(raw.encode("utf-8")) <= 4096)
            operations[operation_id] = (fingerprint, strict_json(raw))
    return {
        "association": association,
        "local_edits": {"outbox": outbox, "operations": operations},
        "rows": {
            "sync_bindings": binding,
            "sync_heads": {row["file_id"]: row for row in heads},
            "sync_inbox": sorted(inbox, key=lambda row: row["sequence"]),
            "sync_conflicts": [],
            "files": {row["id"]: row for row in files},
        },
    }


def project_copy_path_database(snapshot, working, *, identity, association_id, stage="downloaded"):
    """Use only a new private host DB working copy and an original association.

    The caller supplies the owned stopped identity and removes its working
    directory after use. Content-path observations come from the same stop
    bracket and are added by the caller before sequence validation.
    """
    _need(type(association_id) is str and _UUID.fullmatch(association_id)
          and type(stage) is str and stage in ("downloaded", "recreated"))
    identity = admit_identity(identity, os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"])
    original, copy = Path(snapshot).absolute(), Path(working).absolute()
    _need(not copy.is_relative_to(original) and not original.is_relative_to(copy)
          and copy == copy.resolve() and not copy.exists() and not copy.is_symlink())
    safe_path(copy.parent)
    _check_layout(original)
    manifest_path = original / "snapshot.json"
    raw = bounded_bytes(manifest_path, 16384)
    files = _host_manifest(original, raw, identity)
    copy_originals(original, copy, {"files": files})
    with closing(open_copy(copy / _HOST, _TABLES)) as db:
        value = _read_rows(db, association_id, stage=stage)
    _check_layout(original)
    _need(bounded_bytes(manifest_path, 16384) == raw)
    for name, metadata in files.items():
        path = original / name
        if metadata is None:
            _need(not path.exists() and not path.is_symlink())
        else:
            _need(file_hash(path) == (metadata["bytes"], metadata["sha256"]))
    return {**value, "identity": dict(identity)}


def _reply(observer, *args, statuses=(0,), limit=0):
    result = observer.shell(*args, check=False)
    _need(type(result.returncode) is int and result.returncode in statuses
          and type(result.stdout) is bytes and len(result.stdout) <= limit
          and type(result.stderr) is bytes and result.stderr == b"")
    return result


def _canonical(observer, name):
    resolved = _reply(observer, "realpath", name, limit=1024).stdout
    aliases = (name, name.replace("/data/user/0/", "/data/data/", 1))
    _need(any(resolved == (path + "\n").encode("utf-8") for path in aliases))


def _directory(observer, name):
    _reply(observer, "test", "!", "-L", name)
    _reply(observer, "test", "-d", name)
    _canonical(observer, name)


def _file_metadata(observer, name, content):
    _reply(observer, "test", "!", "-L", name)
    _reply(observer, "test", "-f", name)
    _canonical(observer, name)
    args = ("stat", "-c", "%s:%h:%i", name)
    before = _reply(observer, *args, limit=64).stdout
    match = re.fullmatch(rb"([0-9]{1,20}):1:([0-9]{1,20})\n", before)
    _need(match is not None)
    size, inode = map(int, match.groups())
    _need(size == len(content) and 0 < inode < 2**64)
    digest = sha256(content).hexdigest()
    hashed = _reply(observer, "sha256sum", name, limit=1024).stdout
    _need(re.fullmatch(digest.encode("ascii") + rb"[ \t]+" + re.escape(name.encode("utf-8")) + rb"\n", hashed))
    _need(_reply(observer, *args, limit=64).stdout == before)
    return {"kind": "regular", "size": size, "hash": digest}, inode


def _sample_copy_path_files(observer, root, stage):
    app = "/data/user/0/" + APP
    _directory(observer, app)
    parent = app
    for component in (root.removeprefix(app + "/") + "vault/notes").split("/"):
        parent += "/" + component
        _directory(observer, parent)

    vault = root + "vault/"
    if stage == "downloaded":
        _directory(observer, vault + _ALTERNATE_PARENT)
        first, first_inode = _file_metadata(observer, vault + ORIGINAL_PATH, ORIGINAL_CONTENT)
        alternate, alternate_inode = _file_metadata(observer, vault + ALTERNATE_HEAD_PATH, ALTERNATE_CONTENT)
        _need(first_inode != alternate_inode)
        return {ORIGINAL_PATH: first, ALTERNATE_HEAD_PATH: alternate}, (first_inode, alternate_inode)

    # A missing, non-link parent under the verified notes directory also
    # establishes absence of the two fixed descendants without traversing it.
    parent = vault + _ALTERNATE_PARENT
    _reply(observer, "test", "!", "-L", parent)
    _need(_reply(observer, "test", "-e", parent, statuses=(0, 1)).returncode == 1)
    recreated, inode = _file_metadata(observer, vault + ORIGINAL_PATH, ALTERNATE_CONTENT)
    paths = {ORIGINAL_PATH: recreated}
    for name in (_ALTERNATE_PARENT, ALTERNATE_HEAD_PATH, ALTERNATE_HEAD_PATH + "/nested-copy.md"):
        paths[name] = {"kind": "absent"}
    return paths, (inode,)


def _read_local_intents(observer):
    """Read only the two exact files in the owned driver's no_backup directory."""
    result = []
    for filename in _INTENTS:
        path = "no_backup/" + filename
        current = "/data/user/0/" + DRIVER + "/no_backup"
        alias = "/data/data/" + DRIVER + "/no_backup"
        command = (
            f'test ! -L no_backup && test -d no_backup && '
            f'case "$(realpath no_backup)" in {current}|{alias}) ;; *) exit 1;; esac && '
            f'test ! -L {path} && test -f {path} && '
            f'test "$(stat -c "%s:%h" {path})" = "{_INTENT_SIZE}:1" && head -c {_INTENT_SIZE + 1} {path}'
        )
        raw = _reply(observer, "run-as", DRIVER, "sh", "-c", command, limit=_INTENT_SIZE).stdout
        _need(len(raw) == _INTENT_SIZE)
        result.append(raw)
    return tuple(result)


def verify_copy_path_local_edits(recreated, seed):
    """Match private UI intent IDs to the stopped Native results and pending outbox."""
    intents = recreated["driver_intents"]
    outbox = recreated["local_edits"]["outbox"]
    operations = recreated["local_edits"]["operations"]
    _need(type(intents) is tuple and len(intents) == len(outbox) == len(operations) == 2)
    for index, (kind, path, destination, verb, content) in enumerate((
        ("delete", ORIGINAL_PATH, "", "delete", ORIGINAL_CONTENT),
        ("rename", ALTERNATE_HEAD_PATH, ORIGINAL_PATH, "put", ALTERNATE_CONTENT),
    )):
        raw = intents[index]
        expected = sha256(content).hexdigest()
        _need(type(raw) is bytes and len(raw) == _INTENT_SIZE and raw[36:] == b"\n" + expected.encode("ascii") + b"\n")
        match = re.fullmatch(_UUID.pattern.encode("ascii"), raw[:36])
        _need(match is not None)
        operation_id = raw[:36].decode("ascii")
        file_id = seed[index]["file_id"]
        revision = recreated["rows"]["files"][file_id]["revision"]
        record = outbox[index]
        _need(type(record["revision"]) is int and record == {
            "operation_id": operation_id, "file_id": file_id, "revision": revision,
            "path": ORIGINAL_PATH, "hash": expected if verb == "put" else "",
            "operation": verb, "state": "pending",
        })
        fingerprint, entry = operations[operation_id]
        # Workspace uses the UTF-8 serde_json tuple of the two exact paths,
        # expected hash and local origin when the bytes do not change.
        payload = json.dumps((kind, path, destination, expected, "local"), ensure_ascii=False, separators=(",", ":"))
        _need(fingerprint == sha256(payload.encode("utf-8")).hexdigest())
        _need(type(entry) is dict and type(entry.get("revision")) is int
              and type(entry.get("deleted")) is bool and entry.get("is_folder") is False
              and entry == {"file_id": file_id, "path": ORIGINAL_PATH, "hash": expected,
                            "revision": revision, "deleted": kind == "delete", "is_folder": False,
                            "expected": expected})


def collect_copy_path_snapshot(observer, working, *, stage, association_id):
    """Bracket a DB-only stopped capture with the fixed copy-path metadata."""
    _need(type(stage) is str and stage in ("downloaded", "recreated")
          and type(association_id) is str and _UUID.fullmatch(association_id)
          and type(observer) is StoppedReleaseObserver and observer.allowed == _DATABASE_FILES)
    identity = dict(admit_identity(observer.identity, os.environ["GITHUB_RUN_ID"], os.environ["GITHUB_RUN_ATTEMPT"]))
    root = admit_root(observer.discover_data_root())
    observer.require_stopped()
    _need(_reply(observer, "id", "-u", limit=16).stdout == b"0\n")
    before = _sample_copy_path_files(observer, root, stage)
    _need(observer.allowed == _DATABASE_FILES and observer.identity == identity)
    observer.copy_stopped(root, "snapshot")
    after = _sample_copy_path_files(observer, root, stage)
    observer.require_stopped()
    _need(_reply(observer, "id", "-u", limit=16).stdout == b"0\n")
    _need(before == after and observer.identity == identity)
    intents = ()
    if stage == "recreated":
        intents = _read_local_intents(observer)
        observer.require_stopped()
        _need(_reply(observer, "id", "-u", limit=16).stdout == b"0\n" and observer.identity == identity)
    value = project_copy_path_database(
        observer.output / "snapshot", working, identity=identity, association_id=association_id, stage=stage,
    )
    return {**value, "rows": {**value["rows"], "paths": before[0]}, "android_root": root,
            "stage": stage, "driver_intents": intents}
