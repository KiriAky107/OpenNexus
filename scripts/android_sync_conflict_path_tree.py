"""Validate synthetic revision inputs for the Android copy-path conflict fixture."""

from hashlib import sha256
import re


ORIGINAL_PATH = "notes/original.md"
ALTERNATE_HEAD_PATH = "notes/Résumé.md/part.md"
ORIGINAL_CONTENT = b"old content"
ALTERNATE_CONTENT = b"recreated content"

_ID = re.compile(r"[A-Za-z0-9-]{16,80}")
_VAULT_ID = re.compile(r"[0-9a-f]{32}")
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
