"""Validate synthetic inputs for the Android copy-path conflict fixture."""

from hashlib import sha256
import re


ORIGINAL_PATH = "notes/original.md"
ALTERNATE_HEAD_PATH = "notes/Résumé.md/part.md"
ORIGINAL_CONTENT = b"old content"
ALTERNATE_CONTENT = b"recreated content"

_ID = re.compile(r"[A-Za-z0-9-]{16,80}")
_VAULT_ID = re.compile(r"[0-9a-f]{32}")
_BINDING_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
_ABSENT_PATHS = (
    ALTERNATE_HEAD_PATH.rsplit("/", 1)[0],
    ALTERNATE_HEAD_PATH,
    ALTERNATE_HEAD_PATH + "/nested-copy.md",
)
_REVISION_FIELDS = frozenset((
    "vault_id", "device_id", "operation_id", "file_id", "sequence",
    "base_revision", "path", "operation", "hash", "size",
))


def validate_path_tree_revisions(vault_id, original, alternate, deleted):
    """Check the initial three revisions of the fixed empty-vault fixture.

    Raises ValueError for an invalid sequence of synthetic receipts.
    """
    if type(vault_id) is not str or not _VAULT_ID.fullmatch(vault_id):
        raise ValueError("Invalid copy-path fixture vault")

    expected = (
        (original, ORIGINAL_PATH, "put", 0, ORIGINAL_CONTENT),
        (alternate, ALTERNATE_HEAD_PATH, "put", 0, ALTERNATE_CONTENT),
        (deleted, ORIGINAL_PATH, "delete", 1, b""),
    )
    for sequence, (receipt, path, operation, base, content) in enumerate(expected, 1):
        if type(receipt) is not dict or not _REVISION_FIELDS.issubset(receipt):
            raise ValueError("Incomplete copy-path fixture revision")

        for field in ("device_id", "operation_id", "file_id"):
            if type(receipt[field]) is not str or not _ID.fullmatch(receipt[field]):
                raise ValueError("Invalid copy-path fixture revision ID")
        for field, value in (("sequence", sequence), ("base_revision", base), ("size", len(content))):
            if type(receipt[field]) is not int or receipt[field] != value:
                raise ValueError("Invalid copy-path fixture revision position or size")

        digest = sha256(content).hexdigest() if operation == "put" else None
        for field, value in (("vault_id", vault_id), ("path", path), ("operation", operation), ("hash", digest)):
            if type(receipt[field]) is not type(value) or receipt[field] != value:
                raise ValueError("Invalid copy-path fixture revision content or scope")

    if original["file_id"] == alternate["file_id"] or original["file_id"] != deleted["file_id"]:
        raise ValueError("Invalid copy-path fixture file lineage")
    if len({original["operation_id"], alternate["operation_id"], deleted["operation_id"]}) != 3:
        raise ValueError("Duplicate copy-path fixture operation")


def _check_observed_row(row, expected, name):
    if type(row) is not dict or row.keys() != expected.keys() or any(
        type(row[key]) is not type(value) or row[key] != value
        for key, value in expected.items()
    ):
        raise ValueError(f"Unexpected synthetic copy-path {name}")


def validate_path_tree_preconditions(
    vault_id, binding_id, original, alternate, deleted, observation,
):
    """Check fixed synthetic facts immediately before the rejected copy attempt."""
    validate_path_tree_revisions(vault_id, original, alternate, deleted)
    if type(binding_id) is not str or not _BINDING_ID.fullmatch(binding_id):
        raise ValueError("Invalid synthetic copy-path binding")
    if type(observation) is not dict or observation.keys() != {
        "sync_bindings", "sync_heads", "files", "sync_conflicts", "sync_inbox", "paths",
    }:
        raise ValueError("Incomplete synthetic copy-path observation")

    sequence = deleted["sequence"]
    original_id = original["file_id"]
    occupant_id = alternate["file_id"]
    digest = alternate["hash"]
    _check_observed_row(observation["sync_bindings"], {
        "id": binding_id, "remote_vault": vault_id, "state": "active", "cursor": sequence,
    }, "binding")

    heads = observation["sync_heads"]
    if type(heads) is not dict or heads.keys() != {original_id, occupant_id}:
        raise ValueError("Unexpected synthetic copy-path head IDs")
    _check_observed_row(heads[original_id], {
        "binding": binding_id, "file_id": original_id, "revision": sequence,
        "path": ORIGINAL_PATH, "hash": "",
    }, "deleted head")
    _check_observed_row(heads[occupant_id], {
        "binding": binding_id, "file_id": occupant_id, "revision": alternate["sequence"],
        "path": ALTERNATE_HEAD_PATH, "hash": digest,
    }, "alternate head")

    occupant = observation["files"]
    # Workspace revisions count local edits independently of remote sequences.
    if type(occupant) is not dict or type(occupant.get("revision")) is not int or occupant["revision"] < 1:
        raise ValueError("Invalid synthetic copy-path occupant revision")
    _check_observed_row(occupant, {
        "id": occupant_id, "path": ORIGINAL_PATH, "hash": digest,
        "revision": occupant["revision"], "deleted": 0,
    }, "live occupant")

    _check_observed_row(observation["sync_conflicts"], {
        "binding": binding_id, "sequence": sequence, "file_id": original_id,
        "local_path": ORIGINAL_PATH, "local_hash": digest, "state": "open",
    }, "open conflict")
    _check_observed_row(observation["sync_inbox"], {
        "binding": binding_id, "sequence": sequence,
        "operation_id": deleted["operation_id"], "state": "conflict",
    }, "delete inbox entry")

    paths = observation["paths"]
    if type(paths) is not dict or paths.keys() != {ORIGINAL_PATH, *_ABSENT_PATHS}:
        raise ValueError("Incomplete synthetic copy-path file observations")
    _check_observed_row(paths[ORIGINAL_PATH], {
        "kind": "regular", "hash": digest, "size": alternate["size"],
    }, "original path")
    for path in _ABSENT_PATHS:
        _check_observed_row(paths[path], {"kind": "absent"}, "absent path")
