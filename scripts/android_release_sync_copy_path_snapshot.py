"""Read copy-path fixture rows from a stopped, owned Android snapshot."""
from contextlib import closing
import os
from pathlib import Path
import re
import sqlite3

from android_release_observation import APP, DATABASES, MAX_FILE, admit_identity
from android_release_sync_quota_snapshot import (
    bounded_bytes, copy_originals, file_hash, open_copy, rows, safe_path, strict_json,
)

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
_COLUMNS = {
    "sync_bindings": ("id,remote_vault,state,cursor", 1),
    "sync_heads": ("binding,file_id,revision,path,hash", 2),
    "sync_inbox": ("binding,sequence,revision,operation_id,rename_id,state", 2),
    "sync_conflicts": ("binding", 0),
    "files": ("id,path,hash,revision,deleted", 2),
    "mobile_sync_binding_intents": ("operation_id,request_hash,state,attempt_revision,binding", 1),
}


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


def _read_rows(db, association_id):
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 16384)
    values = {table: rows(db, table, columns, count)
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
    return {
        "association": association,
        "rows": {
            "sync_bindings": binding,
            "sync_heads": {row["file_id"]: row for row in heads},
            "sync_inbox": sorted(inbox, key=lambda row: row["sequence"]),
            "sync_conflicts": [],
            "files": {row["id"]: row for row in files},
        },
    }


def project_copy_path_database(snapshot, working, *, identity, association_id):
    """Use only a new private host DB working copy and an original association.

    The caller supplies the owned stopped identity and removes its working
    directory after use. Content-path observations come from the same stop
    bracket and are added by the caller before sequence validation.
    """
    _need(type(association_id) is str and _UUID.fullmatch(association_id))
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
    with closing(open_copy(copy / _HOST, _COLUMNS)) as db:
        value = _read_rows(db, association_id)
    _check_layout(original)
    _need(bounded_bytes(manifest_path, 16384) == raw)
    for name, metadata in files.items():
        path = original / name
        if metadata is None:
            _need(not path.exists() and not path.is_symlink())
        else:
            _need(file_hash(path) == (metadata["bytes"], metadata["sha256"]))
    return {**value, "identity": dict(identity)}
