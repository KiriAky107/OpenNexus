"""Validate synthetic inputs for the Android copy-path conflict fixture."""

from contextlib import contextmanager
from dataclasses import dataclass, replace
from hashlib import sha256
import json
from math import isfinite
import os
import re
import stat
from threading import get_ident
from uuid import uuid4

from android_auth_fixture import owned_root
from android_sync_peer import revision_matches
from android_sync_setup import Setup, _copy_path_changes_route, encoded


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
_MAX_JOURNAL_RECORD_BYTES = 4096
_MAX_STEP_DIRECTORY_ENTRIES = 32
_CHANGES_FILE = r"changes-[0-9a-f]{32}\.json"
_RESPONSE_FILE = r"revision-response-[0-9a-f]{32}\.json"
_RECOVERY_INDEX = "revision-recovery-source.json"
_UPLOAD_RECORD_NAMES = frozenset(
    f"upload-{phase}-{kind}.json"
    for phase in ("start", "chunk", "complete") for kind in ("intent", "response")
)
_PRIVATE_JOURNAL_DIRECTORY = "sync-copy-path-peer"
_JOURNAL_IO_ERROR = "Invalid owned copy-path fixture journal"
_REVISION_FIELDS = frozenset((
    "vault_id", "device_id", "operation_id", "file_id", "sequence",
    "base_revision", "path", "operation", "hash", "size",
))


@dataclass(frozen=True, slots=True)
class CopyPathAction:
    sequence: int
    path: str
    operation: str
    base_revision: int
    content: bytes
    file_id: str | None = None


_ACTIONS = (
    CopyPathAction(1, ORIGINAL_PATH, "put", 0, ORIGINAL_CONTENT),
    CopyPathAction(2, ALTERNATE_HEAD_PATH, "put", 0, ALTERNATE_CONTENT),
    CopyPathAction(3, ORIGINAL_PATH, "delete", 1, b""),
)


def next_path_tree_action(vault_id, device_id, receipts=()):
    """Describe the next fixed action after validating the observed receipt prefix."""
    if type(device_id) is not str or not _ID.fullmatch(device_id):
        raise ValueError("Invalid copy-path fixture device")
    if type(receipts) is not tuple or len(receipts) >= len(_ACTIONS):
        raise ValueError("No pending copy-path fixture action")
    _validate_revision_prefix(vault_id, receipts)
    if any(receipt["device_id"] != device_id for receipt in receipts):
        raise ValueError("Unexpected copy-path fixture publisher")

    action = _ACTIONS[len(receipts)]
    if action.operation == "delete":
        return replace(action, file_id=receipts[0]["file_id"])
    return action


def _validate_path_tree_intent(vault_id, device_id, receipts, intent):
    action = next_path_tree_action(vault_id, device_id, receipts)
    if type(intent) is not dict or intent.keys() != {"body", "device_id", "sha256"}:
        raise ValueError("Incomplete copy-path fixture intent")
    if type(intent["device_id"]) is not str or intent["device_id"] != device_id:
        raise ValueError("Unexpected copy-path fixture intent publisher")

    body = intent["body"]
    expected = {
        "path": action.path, "operation": action.operation, "base_revision": action.base_revision,
        "content_hash": sha256(action.content).hexdigest() if action.operation == "put" else None,
        "size": len(action.content),
    }
    if type(body) is not dict or body.keys() != {*expected, "operation_id", "file_id"}:
        raise ValueError("Incomplete copy-path fixture intent body")
    for field in ("operation_id", "file_id"):
        if type(body[field]) is not str or not _ID.fullmatch(body[field]):
            raise ValueError("Invalid copy-path fixture intent ID")
    if any(type(body[field]) is not type(value) or body[field] != value
           for field, value in expected.items()):
        raise ValueError("Unexpected copy-path fixture intent action")
    if action.file_id is not None and body["file_id"] != action.file_id:
        raise ValueError("Unexpected copy-path fixture delete ID")
    if type(intent["sha256"]) is not str or intent["sha256"] != sha256(encoded(body)).hexdigest():
        raise ValueError("Invalid copy-path fixture intent digest")

    return action


def validate_path_tree_receipt(vault_id, device_id, receipts, intent, receipt, *, response=None):
    """Check one Peer journal receipt against the fixed action and original intent.

    A direct POST response, when retained, must confirm the same revision.
    The caller owns the source of a receipt recovered through changes.
    """
    _validate_path_tree_intent(vault_id, device_id, receipts, intent)
    _validate_revision_prefix(vault_id, (*receipts, receipt))
    if not revision_matches(receipt, intent["body"], device_id, vault_id):
        raise ValueError("Copy-path fixture receipt does not match its intent")
    if response is not None:
        if (type(response) is not dict or response.keys() != {"status", "body"}
                or type(response["status"]) is not int or response["status"] != 200):
            raise ValueError("Unconfirmed copy-path fixture response")
        response_receipt = response["body"]
        if type(response_receipt) is not dict or not _REVISION_FIELDS.issubset(response_receipt):
            raise ValueError("Incomplete copy-path fixture response receipt")
        if not _matches_revision_fields(response_receipt, receipt):
            raise ValueError("Copy-path fixture response does not match its receipt")


def _matches_revision_fields(observed, expected):
    return type(observed) is dict and _REVISION_FIELDS.issubset(observed) and all(
        type(observed[key]) is type(expected[key]) and observed[key] == expected[key]
        for key in _REVISION_FIELDS
    )


def validate_path_tree_recovered_receipt(vault_id, device_id, receipts, intent, receipt, frames):
    """Match a recovered receipt to retained Peer changes from the owned fixture.

    The caller supplies the original frame bytes in lookup order. This check
    validates their complete fixture prefix and does not establish provenance.
    """
    validate_path_tree_receipt(vault_id, device_id, receipts, intent, receipt)
    if type(frames) is not tuple or not 1 <= len(frames) <= 2:
        raise ValueError("Incomplete copy-path fixture changes lookup")

    expected = (*receipts, receipt)
    boundary = len(expected)
    cursor = 0
    failure = "Invalid copy-path fixture changes frame"
    for raw in frames:
        frame = _decode_journal_record(raw)
        path = _copy_path_changes_route(vault_id, cursor, boundary if cursor else None)
        if (frame.keys() != {"method", "path", "response", "server_offered_progress_may_advance",
                            "client_apply_acknowledged"}
                or frame["method"] != "GET" or frame["path"] != path
                or frame["server_offered_progress_may_advance"] is not True
                or frame["client_apply_acknowledged"] is not False):
            raise ValueError(failure)
        response = frame["response"]
        if (type(response) is not dict or response.keys() != {"status", "body"}
                or type(response["status"]) is not int or response["status"] != 200):
            raise ValueError(failure)
        items, next_cursor = _copy_path_changes_items(response["body"], cursor, boundary)
        if not all(_matches_revision_fields(row, original)
                   for row, original in zip(items, expected[cursor:next_cursor])):
            raise ValueError("Changes do not match the original copy-path fixture receipts")
        cursor = next_cursor

    if cursor != boundary:
        raise ValueError("Incomplete copy-path fixture changes lookup")


def _copy_path_changes_items(body, cursor, boundary):
    failure = "Invalid copy-path fixture changes frame"
    if type(body) is not dict or body.keys() != {"items", "cursor", "boundary", "has_more"}:
        raise ValueError(failure)
    items = body["items"]
    if type(items) is not list or not 1 <= len(items) <= boundary - cursor:
        raise ValueError(failure)
    next_cursor = cursor + len(items)
    if (type(body["boundary"]) is not int or body["boundary"] != boundary
            or type(body["cursor"]) is not int or body["cursor"] != next_cursor
            or body["has_more"] is not (next_cursor < boundary)):
        raise ValueError(failure)
    return items, next_cursor


def _require_journal_steps(steps):
    if type(steps) is not tuple or len(steps) != len(_ACTIONS):
        raise ValueError("Incomplete copy-path fixture journal")
    for step in steps:
        if type(step) is not dict or step.keys() not in (
            {"intent", "receipt"}, {"intent", "receipt", "response"},
        ):
            raise ValueError("Incomplete copy-path fixture journal step")
        if "response" in step and step["response"] is None:
            raise ValueError("Invalid retained copy-path fixture response")


def validate_path_tree_journal(vault_id, device_id, steps):
    """Check the complete ordered journal for the fixed copy-path fixture.

    Each step contains the original intent and receipt, with a direct response
    when retained. The caller supplies those observations from the owned run.
    """
    _require_journal_steps(steps)
    receipts = ()
    for step in steps:
        receipt = step["receipt"]
        validate_path_tree_receipt(
            vault_id, device_id, receipts, step["intent"], receipt, response=step.get("response"),
        )
        receipts += (receipt,)


def _decode_journal_record(raw):
    error = "Invalid copy-path fixture journal JSON"
    if type(raw) is not bytes or not 0 < len(raw) <= _MAX_JOURNAL_RECORD_BYTES:
        raise ValueError(error)

    def pairs(items):
        value = dict(items)
        if len(value) != len(items):
            raise ValueError(error)
        return value

    def reject_constant(_):
        raise ValueError(error)

    def finite_float(text):
        value = float(text)
        if not isfinite(value):
            raise ValueError(error)
        return value

    try:
        record = json.loads(
            raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=reject_constant,
            parse_float=finite_float,
        )
    except (ValueError, RecursionError):
        raise ValueError(error) from None
    if type(record) is not dict:
        raise ValueError(error)
    return record


def validate_path_tree_journal_bytes(vault_id, device_id, steps):
    """Validate bounded UTF-8 records supplied by the journal owner.

    Each step supplies intent and receipt bytes and can include a retained
    response. The caller owns the provenance and the read of original bytes.
    """
    _require_journal_steps(steps)
    decoded = tuple(
        {role: _decode_journal_record(raw) for role, raw in step.items()}
        for step in steps
    )
    validate_path_tree_journal(vault_id, device_id, decoded)


def validate_path_tree_journal_evidence(vault_id, device_id, steps):
    """Check all three steps against their retained transport records.

    Each step supplies intent and receipt bytes and exactly one of response
    bytes or a tuple of changes frame bytes. The caller owns their provenance.
    """
    if type(steps) is not tuple or len(steps) != len(_ACTIONS):
        raise ValueError("Incomplete copy-path fixture journal evidence")

    receipts = ()
    for step in steps:
        if type(step) is not dict or step.keys() not in (
            {"intent", "receipt", "response"}, {"intent", "receipt", "changes_frames"},
        ):
            raise ValueError("Copy-path fixture step requires one retained result source")

        intent = _decode_journal_record(step["intent"])
        receipt = _decode_journal_record(step["receipt"])
        if "response" in step:
            validate_path_tree_receipt(
                vault_id, device_id, receipts, intent, receipt,
                response=_decode_journal_record(step["response"]),
            )
        else:
            validate_path_tree_recovered_receipt(
                vault_id, device_id, receipts, intent, receipt, step["changes_frames"],
            )
        receipts += (receipt,)


def _journal_artifact_bytes(artifact, filename_pattern, used):
    failure = "Invalid copy-path fixture artifact reference"
    if type(artifact) is not dict or artifact.keys() != {"file", "sha256", "raw"}:
        raise ValueError(failure)
    name, digest, raw = artifact["file"], artifact["sha256"], artifact["raw"]
    if (type(name) is not str or len(name) > 96 or not re.fullmatch(filename_pattern, name)
            or name in used or type(digest) is not str
            or type(raw) is not bytes or not 0 < len(raw) <= _MAX_JOURNAL_RECORD_BYTES
            or sha256(raw).hexdigest() != digest):
        raise ValueError(failure)
    used.add(name)
    return raw


def validate_path_tree_journal_artifacts(vault_id, device_id, steps):
    """Check owner-supplied Peer artifact names and byte digests before journal validation.

    Names are relative to one Peer root. A recovered step needs its own
    positive changes references. A prior unsuccessful lookup cannot supply them.
    """
    _validate_path_tree_journal_artifacts(vault_id, device_id, steps, indexed=False)


def validate_path_tree_indexed_journal_artifacts(vault_id, device_id, steps):
    """Validate the owned artifact journal with a positive index for each recovery.

    Recovered steps also supply a recovery_index artifact. Its claims must match
    the same step's intent, receipt and ordered changes files. The caller owns
    the read and provenance of the bytes.
    """
    _validate_path_tree_journal_artifacts(vault_id, device_id, steps, indexed=True)


def _validate_path_tree_journal_artifacts(vault_id, device_id, steps, *, indexed):
    if type(steps) is not tuple or len(steps) != len(_ACTIONS):
        raise ValueError("Incomplete copy-path fixture artifact journal")

    direct_roles = {"label", "intent", "receipt", "response"}
    recovered_roles = {"label", "intent", "receipt", "changes_frames"}
    if indexed:
        recovered_roles.add("recovery_index")

    evidence = []
    known_labels = set()
    used = set()
    for step in steps:
        if type(step) is not dict or step.keys() not in (direct_roles, recovered_roles):
            raise ValueError("Incomplete copy-path fixture step artifacts")
        label = step["label"]
        if (type(label) is not str or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", label)
                or label in known_labels):
            raise ValueError("Invalid copy-path fixture step label")
        known_labels.add(label)
        folder = re.escape(label) + "/"
        bound = {
            "intent": _journal_artifact_bytes(step["intent"], folder + r"revision-intent\.json", used),
            "receipt": _journal_artifact_bytes(step["receipt"], folder + r"revision-receipt\.json", used),
        }
        if "response" in step:
            bound["response"] = _journal_artifact_bytes(
                step["response"], folder + _RESPONSE_FILE, used,
            )
        else:
            frames = step["changes_frames"]
            if type(frames) is not tuple or not 1 <= len(frames) <= 2:
                raise ValueError("Incomplete copy-path fixture changes references")
            bound["changes_frames"] = tuple(
                _journal_artifact_bytes(frame, _CHANGES_FILE, used)
                for frame in frames
            )
            if indexed:
                raw_index = _journal_artifact_bytes(
                    step["recovery_index"], folder + re.escape(_RECOVERY_INDEX), used,
                )
                index = _decode_journal_record(raw_index)
                intent = _decode_journal_record(bound["intent"])
                receipt = _decode_journal_record(bound["receipt"])
                references = [{"file": frame["file"], "sha256": frame["sha256"]} for frame in frames]
                expected = _recovery_index(intent, receipt, references)
                if type(index.get("sequence")) is not int or index != expected:
                    raise ValueError("Copy-path fixture recovery index does not match retained evidence")
        evidence.append(bound)

    validate_path_tree_journal_evidence(vault_id, device_id, tuple(evidence))


def _recovery_index(intent, receipt, references):
    return {
        "operation_id": receipt.get("operation_id"),
        "body_sha256": intent.get("sha256"),
        "vault_id": receipt.get("vault_id"),
        "device_id": receipt.get("device_id"),
        "sequence": receipt.get("sequence"),
        "actual_lookup_frames": references,
    }


def validate_path_tree_peer_journal(peer_root_fd, vault_id, device_id):
    """Validate the complete journal beneath a borrowed, quiescent Peer directory.

    The caller establishes the original root descriptor and the owned vault
    and publisher. This function only reads the fixed copy-path journals.
    """
    _validate_path_tree_peer_journal(peer_root_fd, vault_id, device_id)


def _validate_path_tree_peer_journal(peer_root_fd, vault_id, device_id, *, uploads=None):
    _require_path_tree_journal_io()
    if type(peer_root_fd) is not int or peer_root_fd < 3:
        raise ValueError(_JOURNAL_IO_ERROR)
    next_path_tree_action(vault_id, device_id)
    try:
        owner = os.fstat(peer_root_fd)
        if (not stat.S_ISDIR(owner.st_mode) or owner.st_uid != os.geteuid()
                or owner.st_mode & 0o077):
            raise ValueError(_JOURNAL_IO_ERROR)
        steps = []
        for action in _ACTIONS:
            label = f"copy-path-{action.sequence}"
            step_uploads = None
            if uploads is not None:
                step_uploads = uploads.get(label, {})
                expected = _UPLOAD_RECORD_NAMES if action.operation == "put" else set()
                if step_uploads.keys() != expected:
                    raise ValueError(_JOURNAL_IO_ERROR)
            steps.append(_read_path_tree_step(peer_root_fd, owner, label, uploads=step_uploads))
        validate_path_tree_indexed_journal_artifacts(vault_id, device_id, tuple(steps))
        if _journal_stat_key(os.fstat(peer_root_fd)) != _journal_stat_key(owner):
            raise ValueError(_JOURNAL_IO_ERROR)
    except OSError:
        raise ValueError(_JOURNAL_IO_ERROR) from None


def _require_path_tree_journal_io():
    flags = ("O_CLOEXEC", "O_NOFOLLOW", "O_DIRECTORY", "O_NONBLOCK")
    if (os.name != "posix" or not all(getattr(os, flag, 0) for flag in flags)
            or os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd
            or os.stat not in os.supports_follow_symlinks or os.scandir not in os.supports_fd):
        raise ValueError("Descriptor-relative copy-path journal reads are unavailable")


def _private_directory_key(info, uid):
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700
            or info.st_uid != uid or info.st_ino <= 0 or info.st_nlink < 1):
        raise ValueError(_JOURNAL_IO_ERROR)
    return info.st_dev, info.st_ino, info.st_uid, info.st_mode


@contextmanager
def _provision_path_tree_journal_root(owner_fd):
    with _create_path_tree_directory(owner_fd, _PRIVATE_JOURNAL_DIRECTORY) as fd:
        yield fd


@contextmanager
def _create_path_tree_directory(owner_fd, name):
    """Hold a fresh private directory beneath a caller-owned descriptor.

    The caller holds the parent open and exclusive to the run throughout
    provisioning. This scope owns only the new descriptor. The caller
    establishes the vault, publisher and cessation of writes. An existing
    directory or evidence left by a partial run is preserved.
    """
    _require_path_tree_journal_io()
    if type(owner_fd) is not int or owner_fd < 3 or os.mkdir not in os.supports_dir_fd:
        raise ValueError(_JOURNAL_IO_ERROR)

    uid = os.geteuid()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        parent_key = _private_directory_key(os.fstat(owner_fd), uid)
        os.mkdir(name, 0o700, dir_fd=owner_fd)
        key = _private_directory_key(os.stat(name, dir_fd=owner_fd, follow_symlinks=False), uid)
        if key[0] != parent_key[0] or key[:2] == parent_key[:2]:
            raise ValueError(_JOURNAL_IO_ERROR)
        fd = os.open(name, flags, dir_fd=owner_fd)
        try:
            if (_private_directory_key(os.fstat(fd), uid) != key
                    or _private_directory_key(os.fstat(owner_fd), uid) != parent_key
                    or _private_directory_key(
                        os.stat(name, dir_fd=owner_fd, follow_symlinks=False), uid,
                    ) != key):
                raise ValueError(_JOURNAL_IO_ERROR)
            yield fd
            if (_private_directory_key(os.fstat(fd), uid) != key
                    or _private_directory_key(os.fstat(owner_fd), uid) != parent_key
                    or _private_directory_key(
                        os.stat(name, dir_fd=owner_fd, follow_symlinks=False), uid,
                    ) != key):
                raise ValueError(_JOURNAL_IO_ERROR)
        finally:
            os.close(fd)
    except OSError:
        raise ValueError(_JOURNAL_IO_ERROR) from None


def _check_copy_path_setup_owner(setup, owner_fd, scope):
    if (setup._fresh_state != "DONE" or setup._copy_path_scope is not scope
            or setup._copy_path_origin() is not setup or setup._copy_path_run != scope[0]):
        raise ValueError(_JOURNAL_IO_ERROR)
    observed = os.fstat(owner_fd)
    pinned = _private_directory_key(observed, os.geteuid())
    named = _private_directory_key(setup.owner.stat(follow_symlinks=False), observed.st_uid)
    if pinned != named or pinned[:2] != setup._copy_path_owner:
        raise ValueError(_JOURNAL_IO_ERROR)


@contextmanager
def _copy_path_run_journal(setup, owner_fd, *, verify_uploads=False):
    """Bind the exact successful fresh Setup to its run's private journal.

    The scope exposes a synchronous writer for the three fixed actions.
    A successful exit revokes that writer before validating the journal
    with the publisher and vault captured by Setup.
    """
    _require_path_tree_journal_io()
    if (type(setup) is not Setup or not setup._fresh_copy_path
            or setup._copy_path_scope is None or type(owner_fd) is not int or owner_fd < 3):
        raise ValueError(_JOURNAL_IO_ERROR)
    scope = setup._copy_path_scope
    try:
        _check_copy_path_setup_owner(setup, owner_fd, scope)
        with _provision_path_tree_journal_root(owner_fd) as journal_fd:
            _check_copy_path_setup_owner(setup, owner_fd, scope)
            writer = _CopyPathJournalWriter(setup, owner_fd, scope, journal_fd)
            try:
                yield writer
                writer._seal()
            finally:
                writer._closed = True
            _check_copy_path_setup_owner(setup, owner_fd, scope)
            if verify_uploads:
                _validate_path_tree_peer_journal(
                    journal_fd, scope[1], scope[2], uploads=writer._upload_records,
                )
            else:
                validate_path_tree_peer_journal(journal_fd, scope[1], scope[2])
            _check_copy_path_setup_owner(setup, owner_fd, scope)
    except OSError:
        raise ValueError(_JOURNAL_IO_ERROR) from None


def publish_path_tree_fixture(setup, owner_fd):
    """Publish the three fixed actions consecutively for provider-only checks."""
    with _copy_path_run_journal(setup, owner_fd, verify_uploads=True) as writer:
        writer.publish_seed()
        writer.publish_delete()


@contextmanager
def _owned_path_tree_scene():
    """Prepare the peer for an isolated hosted scene using the held run directory.

    The scene associates with the prepared vault before publishing the seed.
    It then pulls both puts and stages the local path change before publishing
    the delete. The journal must validate before the scene can finish.
    """
    _require_path_tree_journal_io()
    if os.mkdir not in os.supports_dir_fd:
        raise ValueError(_JOURNAL_IO_ERROR)
    owner = owned_root()
    uid = os.geteuid()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        key = _private_directory_key(owner.stat(follow_symlinks=False), uid)
        fd = os.open(owner, flags)
        try:
            if (fd < 3 or _private_directory_key(os.fstat(fd), uid) != key
                    or _private_directory_key(owner.stat(follow_symlinks=False), uid) != key):
                raise ValueError(_JOURNAL_IO_ERROR)
            setup = Setup(owner, fresh_copy_path=True)
            if (setup._copy_path_owner != key[:2]
                    or _private_directory_key(owner.stat(follow_symlinks=False), uid) != key):
                raise ValueError(_JOURNAL_IO_ERROR)
            prepared = setup.run()
            with _copy_path_run_journal(setup, fd, verify_uploads=True) as writer:
                yield prepared, writer
        finally:
            os.close(fd)
    except OSError:
        raise ValueError(_JOURNAL_IO_ERROR) from None


class _CopyPathJournalWriter:
    """Store bounded original direct or recovered results for one prepared fixture."""

    def __init__(self, setup, owner_fd, scope, journal_fd):
        self._setup, self._owner_fd, self._scope = setup, owner_fd, scope
        self._journal_fd = journal_fd
        self._thread = get_ident()
        self._receipts = ()
        self._upload_records = {}
        self._intent = None
        self._step_key = None
        self._send_attempted = self._send_unknown = False
        self._busy = self._failed = self._closed = False

    @contextmanager
    def _writing(self):
        if self._closed or self._failed or get_ident() != self._thread:
            raise ValueError(_JOURNAL_IO_ERROR)
        if self._busy:
            self._failed = True
            raise ValueError(_JOURNAL_IO_ERROR)
        self._busy = True
        try:
            _check_copy_path_setup_owner(self._setup, self._owner_fd, self._scope)
            yield
            if self._failed:
                raise ValueError(_JOURNAL_IO_ERROR)
            _check_copy_path_setup_owner(self._setup, self._owner_fd, self._scope)
        except BaseException:
            self._failed = True
            raise
        finally:
            self._busy = False

    def next_action(self):
        vault_id, device_id = self._scope[1:3]
        return next_path_tree_action(vault_id, device_id, self._receipts)

    def publish_seed(self):
        """Publish the two files so the scene can pull and move them locally."""
        with self._writing():
            if self._receipts:
                raise ValueError(_JOURNAL_IO_ERROR)
        self._publish_next()
        self._publish_next()
        return tuple(receipt.copy() for receipt in self._receipts)

    def publish_delete(self):
        """Publish the original file's delete after the scene stages the local change."""
        with self._writing():
            if len(self._receipts) != 2:
                raise ValueError(_JOURNAL_IO_ERROR)
        self._publish_next()
        return self._receipts[-1].copy()

    def _publish_next(self):
        action = self.next_action()
        body = {
            "operation_id": str(uuid4()),
            "file_id": action.file_id if action.file_id is not None else str(uuid4()),
            "base_revision": action.base_revision, "path": action.path,
            "operation": action.operation, "size": len(action.content),
            "content_hash": sha256(action.content).hexdigest() if action.operation == "put" else None,
        }
        raw = encoded(body)
        self.record_intent(encoded({
            "body": body, "device_id": self._scope[2], "sha256": sha256(raw).hexdigest(),
        }))
        confirmed = self.send_put() if action.operation == "put" else self.send_delete()
        if not confirmed:
            self.reconcile_revision()

    def record_intent(self, raw):
        with self._writing():
            if self._intent is not None:
                raise ValueError(_JOURNAL_IO_ERROR)
            vault_id, device_id = self._scope[1:3]
            intent = _decode_journal_record(raw)
            action = _validate_path_tree_intent(vault_id, device_id, self._receipts, intent)
            body = intent["body"]
            if any(receipt["operation_id"] == body["operation_id"] for receipt in self._receipts):
                raise ValueError(_JOURNAL_IO_ERROR)
            if action.operation == "put" and any(
                receipt["file_id"] == body["file_id"] for receipt in self._receipts
            ):
                raise ValueError(_JOURNAL_IO_ERROR)
            label = f"copy-path-{action.sequence}"
            with _create_path_tree_directory(self._journal_fd, label) as folder:
                self._step_key = _private_directory_key(os.fstat(folder), os.geteuid())
                _write_path_tree_record(folder, "revision-intent.json", raw)
            os.fsync(self._journal_fd)
            self._intent = raw, intent

    @contextmanager
    def _result_folder(self):
        if self._intent is None:
            raise ValueError(_JOURNAL_IO_ERROR)
        label = f"copy-path-{len(self._receipts) + 1}"
        uid = os.geteuid()
        location = os.stat(label, dir_fd=self._journal_fd, follow_symlinks=False)
        if _private_directory_key(location, uid) != self._step_key:
            raise ValueError(_JOURNAL_IO_ERROR)
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY | os.O_CLOEXEC
        folder = os.open(label, flags, dir_fd=self._journal_fd)
        try:
            held = os.fstat(folder)
            if _private_directory_key(held, uid) != self._step_key:
                raise ValueError(_JOURNAL_IO_ERROR)
            saved = _read_journal_artifact(folder, "revision-intent.json", held)
            if saved["raw"] != self._intent[0]:
                raise ValueError(_JOURNAL_IO_ERROR)
            yield folder
        finally:
            os.close(folder)

    def _complete(self, receipt):
        self._receipts += (receipt,)
        self._intent = None
        self._step_key = None
        self._send_attempted = self._send_unknown = False

    def send_delete(self):
        """Attempt the journaled delete once, returning False for an unknown result."""
        return self._send_revision("delete")

    def send_put(self):
        """Upload the fixed content before sending the journaled put once."""
        return self._send_revision("put")

    def _send_revision(self, operation):
        with self._writing():
            if (self._intent is None or self._send_attempted
                    or self._intent[1]["body"]["operation"] != operation):
                raise ValueError(_JOURNAL_IO_ERROR)
            if operation == "put":
                with self._result_folder() as folder:
                    self._upload_fixed_content(folder)
            with self._result_folder():
                _check_copy_path_setup_owner(self._setup, self._owner_fd, self._scope)
                if self._failed:
                    raise ValueError(_JOURNAL_IO_ERROR)
                self._send_attempted = True
                raw = self._setup._copy_path_send_revision(
                    self._scope, encoded(self._intent[1]["body"]),
                )
            if raw is None:
                self._send_unknown = True
                return False
            self._record_response(b'{"status":200,"body":' + raw + b'}', raw)
            return True

    def _upload_fixed_content(self, folder):
        body = self._intent[1]["body"]
        action = _ACTIONS[len(self._receipts)]
        digest, size = body["content_hash"], body["size"]
        start = self._upload_request(folder, "start", encoded({"content_hash": digest, "size": size}))
        upload_id = start.get("upload_id")
        if (start.keys() != {"complete", "upload_id", "offset"} or start["complete"] is not False
                or type(start["offset"]) is not int or start["offset"] != 0
                or type(upload_id) is not str or not _VAULT_ID.fullmatch(upload_id)):
            raise ValueError(_JOURNAL_IO_ERROR)
        chunk = self._upload_request(folder, "chunk", action.content, upload_id=upload_id)
        if chunk.keys() != {"offset"} or type(chunk["offset"]) is not int or chunk["offset"] != size:
            raise ValueError(_JOURNAL_IO_ERROR)
        complete = self._upload_request(folder, "complete",
            encoded({"content_hash": digest, "size": size}), upload_id=upload_id)
        if complete.keys() != {"complete", "content_hash"} or (
                complete["complete"] is not True or complete["content_hash"] != digest):
            raise ValueError(_JOURNAL_IO_ERROR)

    def _upload_request(self, folder, phase, payload, *, upload_id=None):
        if self._failed:
            raise ValueError(_JOURNAL_IO_ERROR)
        evidence = encoded({
            "operation_id": self._intent[1]["body"]["operation_id"],
            "upload_id": upload_id,
            "body_sha256": sha256(payload).hexdigest(),
            "body_bytes": len(payload),
        })
        label = f"copy-path-{len(self._receipts) + 1}"
        originals = self._upload_records.setdefault(label, {})
        intent_name = f"upload-{phase}-intent.json"
        _write_path_tree_record(folder, intent_name, evidence)
        originals[intent_name] = evidence
        _check_copy_path_setup_owner(self._setup, self._owner_fd, self._scope)
        if self._failed:
            raise ValueError(_JOURNAL_IO_ERROR)
        raw = self._setup._copy_path_upload(self._scope, phase, payload, upload_id=upload_id)
        result = _decode_journal_record(raw)
        response_name = f"upload-{phase}-response.json"
        _write_path_tree_record(folder, response_name, raw)
        originals[response_name] = raw
        return result

    def reconcile_revision(self):
        """Confirm an unknown original revision through at most two changes pages."""
        with self._writing():
            if not self._send_unknown:
                raise ValueError(_JOURNAL_IO_ERROR)
            self._send_unknown = False
            with self._result_folder():
                frames, receipt = self._lookup_original_revision()
            self._record_recovered(encoded(receipt), frames)

    def _lookup_original_revision(self):
        vault_id = self._scope[1]
        boundary = len(self._receipts) + 1
        cursor = 0
        frames, rows = [], []
        for _ in range(2):
            page_boundary = boundary if cursor else None
            _check_copy_path_setup_owner(self._setup, self._owner_fd, self._scope)
            raw = self._setup._copy_path_changes(self._scope, cursor=cursor, boundary=page_boundary)
            items, cursor = _copy_path_changes_items(_decode_journal_record(raw), cursor, boundary)
            frame = encoded({
                "method": "GET", "path": _copy_path_changes_route(vault_id, len(rows), page_boundary),
                "server_offered_progress_may_advance": True, "client_apply_acknowledged": False,
            })
            frames.append(frame[:-1] + b',"response":{"status":200,"body":' + raw + b'}}')
            rows.extend(items)
            if not all(_matches_revision_fields(row, receipt)
                       for row, receipt in zip(rows, self._receipts)):
                raise ValueError(_JOURNAL_IO_ERROR)
            if cursor == boundary:
                return tuple(frames), rows[-1]
        raise ValueError(_JOURNAL_IO_ERROR)

    def record_response(self, raw_response, raw_receipt):
        with self._writing():
            if self._send_attempted:
                raise ValueError(_JOURNAL_IO_ERROR)
            self._record_response(raw_response, raw_receipt)

    def _record_response(self, raw_response, raw_receipt):
        if self._intent is None:
            raise ValueError(_JOURNAL_IO_ERROR)
        vault_id, device_id = self._scope[1:3]
        response = _decode_journal_record(raw_response)
        receipt = _decode_journal_record(raw_receipt)
        validate_path_tree_receipt(
            vault_id, device_id, self._receipts, self._intent[1], receipt, response=response,
        )
        with self._result_folder() as folder:
            _write_path_tree_record(folder, f"revision-response-{uuid4().hex}.json", raw_response)
            _write_path_tree_record(folder, "revision-receipt.json", raw_receipt)
        self._complete(receipt)

    def record_recovered(self, raw_receipt, frames):
        """Retain a complete positive changes lookup supplied by the publisher."""
        with self._writing():
            if self._send_attempted:
                raise ValueError(_JOURNAL_IO_ERROR)
            self._record_recovered(raw_receipt, frames)

    def _record_recovered(self, raw_receipt, frames):
        if self._intent is None:
            raise ValueError(_JOURNAL_IO_ERROR)
        vault_id, device_id = self._scope[1:3]
        intent = self._intent[1]
        receipt = _decode_journal_record(raw_receipt)
        validate_path_tree_recovered_receipt(
            vault_id, device_id, self._receipts, intent, receipt, frames,
        )
        references = [
            {"file": f"changes-{uuid4().hex}.json", "sha256": sha256(raw).hexdigest()}
            for raw in frames
        ]
        names = _referenced_changes_names(references)
        index = encoded(_recovery_index(intent, receipt, references))
        with self._result_folder() as folder:
            with os.scandir(folder) as entries:
                for count, entry in enumerate(entries, 1):
                    if (count > _MAX_STEP_DIRECTORY_ENTRIES
                            or re.fullmatch(_RESPONSE_FILE, entry.name)
                            or entry.name in (_RECOVERY_INDEX, "revision-receipt.json")):
                        raise ValueError(_JOURNAL_IO_ERROR)

            for name, raw in zip(names, frames):
                _write_path_tree_record(self._journal_fd, name, raw)
            _write_path_tree_record(folder, "revision-receipt.json", raw_receipt)
            _write_path_tree_record(folder, _RECOVERY_INDEX, index)
        self._complete(receipt)

    def _seal(self):
        if (self._closed or self._failed or self._busy or self._intent is not None
                or len(self._receipts) != len(_ACTIONS)):
            raise ValueError(_JOURNAL_IO_ERROR)
        self._closed = True


def _write_path_tree_record(parent, name, raw):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(name, flags, 0o600, dir_fd=parent)
    try:
        original = os.fstat(fd)
        if (not stat.S_ISREG(original.st_mode) or stat.S_IMODE(original.st_mode) != 0o600
                or original.st_uid != os.geteuid() or original.st_nlink != 1 or original.st_size != 0):
            raise ValueError(_JOURNAL_IO_ERROR)
        if os.write(fd, raw) != len(raw):
            raise ValueError(_JOURNAL_IO_ERROR)
        os.fsync(fd)
        written = os.fstat(fd)
        named = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if ((written.st_dev, written.st_ino, written.st_mode, written.st_uid, written.st_nlink)
                != (original.st_dev, original.st_ino, original.st_mode, original.st_uid, original.st_nlink)
                or written.st_size != len(raw) or _journal_stat_key(written) != _journal_stat_key(named)):
            raise ValueError(_JOURNAL_IO_ERROR)
    finally:
        os.close(fd)
    os.fsync(parent)


def _journal_stat_key(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def _open_owned_journal_entry(parent, name, owner, *, directory=False):
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if (before.st_uid != owner.st_uid or before.st_dev != owner.st_dev
            or before.st_mode & 0o077):
        raise ValueError(_JOURNAL_IO_ERROR)
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW
    if directory:
        if not stat.S_ISDIR(before.st_mode):
            raise ValueError(_JOURNAL_IO_ERROR)
        flags |= os.O_DIRECTORY
    else:
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                or not 0 < before.st_size <= _MAX_JOURNAL_RECORD_BYTES):
            raise ValueError(_JOURNAL_IO_ERROR)
        flags |= os.O_NONBLOCK

    expected = _journal_stat_key(before)
    fd = os.open(name, flags, dir_fd=parent)
    try:
        if _journal_stat_key(os.fstat(fd)) != expected:
            raise ValueError(_JOURNAL_IO_ERROR)
        yield fd, before
        if (_journal_stat_key(os.fstat(fd)) != expected
                or _journal_stat_key(os.stat(name, dir_fd=parent, follow_symlinks=False)) != expected):
            raise ValueError(_JOURNAL_IO_ERROR)
    finally:
        os.close(fd)


def _read_journal_artifact(parent, name, owner, *, prefix=""):
    with _open_owned_journal_entry(parent, name, owner) as (fd, before):
        raw = os.read(fd, _MAX_JOURNAL_RECORD_BYTES + 1)
        if len(raw) != before.st_size:
            raise ValueError(_JOURNAL_IO_ERROR)
    return {"file": prefix + name, "sha256": sha256(raw).hexdigest(), "raw": raw}


def _read_path_tree_step(root, owner, label, *, uploads=None):
    with _open_owned_journal_entry(root, label, owner, directory=True) as (folder, _):
        responses = []
        upload_names = set()
        has_index = False
        with os.scandir(folder) as entries:
            for count, entry in enumerate(entries, 1):
                if count > _MAX_STEP_DIRECTORY_ENTRIES:
                    raise ValueError(_JOURNAL_IO_ERROR)
                if re.fullmatch(_RESPONSE_FILE, entry.name):
                    responses.append(entry.name)
                elif entry.name == _RECOVERY_INDEX:
                    has_index = True
                elif uploads is not None and entry.name.startswith("upload-"):
                    upload_names.add(entry.name)
        if len(responses) + has_index != 1:
            raise ValueError(_JOURNAL_IO_ERROR)
        if uploads is not None:
            if upload_names != uploads.keys():
                raise ValueError(_JOURNAL_IO_ERROR)
            for name in sorted(upload_names):
                if _read_journal_artifact(folder, name, owner)["raw"] != uploads[name]:
                    raise ValueError(_JOURNAL_IO_ERROR)

        prefix = label + "/"
        step = {
            "label": label,
            "intent": _read_journal_artifact(folder, "revision-intent.json", owner, prefix=prefix),
            "receipt": _read_journal_artifact(folder, "revision-receipt.json", owner, prefix=prefix),
        }
        if responses:
            step["response"] = _read_journal_artifact(folder, responses[0], owner, prefix=prefix)
        else:
            index = _read_journal_artifact(folder, _RECOVERY_INDEX, owner, prefix=prefix)
            references = _decode_journal_record(index["raw"]).get("actual_lookup_frames")
            names = _referenced_changes_names(references)
            step["recovery_index"] = index
            step["changes_frames"] = tuple(_read_journal_artifact(root, name, owner) for name in names)
    return step


def _referenced_changes_names(references):
    if type(references) is not list or not 1 <= len(references) <= 2:
        raise ValueError(_JOURNAL_IO_ERROR)
    names = []
    for reference in references:
        if type(reference) is not dict or reference.keys() != {"file", "sha256"}:
            raise ValueError(_JOURNAL_IO_ERROR)
        name, digest = reference["file"], reference["sha256"]
        if (type(name) is not str or not re.fullmatch(_CHANGES_FILE, name) or name in names
                or type(digest) is not str or not re.fullmatch(r"[0-9a-f]{64}", digest)):
            raise ValueError(_JOURNAL_IO_ERROR)
        names.append(name)
    return names


def validate_path_tree_revisions(vault_id, original, alternate, deleted):
    """Check the initial three revisions of the fixed empty-vault fixture."""
    _validate_revision_prefix(vault_id, (original, alternate, deleted))


def _validate_revision_prefix(vault_id, receipts):
    if type(vault_id) is not str or not _VAULT_ID.fullmatch(vault_id):
        raise ValueError("Invalid copy-path fixture vault")

    for receipt, action in zip(receipts, _ACTIONS):
        if type(receipt) is not dict or not _REVISION_FIELDS.issubset(receipt):
            raise ValueError("Incomplete copy-path fixture revision")

        for field in ("device_id", "operation_id", "file_id"):
            if type(receipt[field]) is not str or not _ID.fullmatch(receipt[field]):
                raise ValueError("Invalid copy-path fixture revision ID")
        for field, value in (
            ("sequence", action.sequence), ("base_revision", action.base_revision),
            ("size", len(action.content)),
        ):
            if type(receipt[field]) is not int or receipt[field] != value:
                raise ValueError("Invalid copy-path fixture revision position or size")

        digest = sha256(action.content).hexdigest() if action.operation == "put" else None
        for field, value in (
            ("vault_id", vault_id), ("path", action.path),
            ("operation", action.operation), ("hash", digest),
        ):
            if type(receipt[field]) is not type(value) or receipt[field] != value:
                raise ValueError("Invalid copy-path fixture revision content or scope")

    if len(receipts) >= 2 and receipts[0]["file_id"] == receipts[1]["file_id"]:
        raise ValueError("Invalid copy-path fixture file lineage")
    if len(receipts) == 3 and receipts[0]["file_id"] != receipts[2]["file_id"]:
        raise ValueError("Invalid copy-path fixture file lineage")
    if len({receipt["operation_id"] for receipt in receipts}) != len(receipts):
        raise ValueError("Duplicate copy-path fixture operation")


def _check_observed_row(row, expected, name):
    if type(row) is not dict or row.keys() != expected.keys() or any(
        type(row[key]) is not type(value) or row[key] != value
        for key, value in expected.items()
    ):
        raise ValueError(f"Unexpected synthetic copy-path {name}")


def _check_path_tree_inbox(row, binding, remote, state):
    # Native assigns its own apply and rename IDs; the server operation ID
    # remains in the persisted revision JSON.
    if type(row) is not dict or row.keys() != {
        "binding", "sequence", "revision", "operation_id", "rename_id", "state",
    }:
        raise ValueError("Incomplete copy-path inbox row")
    ids = (row["operation_id"], row["rename_id"], remote["operation_id"])
    if (any(type(value) is not str or not _BINDING_ID.fullmatch(value) for value in ids[:2])
            or len(set(ids)) != len(ids)
            or type(row["revision"]) is not str or not 1 <= len(row["revision"]) <= _MAX_JOURNAL_RECORD_BYTES):
        raise ValueError("Invalid copy-path inbox apply identity")
    _check_observed_row(
        {key: row[key] for key in ("binding", "sequence", "state")},
        {"binding": binding, "sequence": remote["sequence"], "state": state},
        "inbox position",
    )
    revision = _decode_journal_record(row["revision"].encode("utf-8"))
    _check_observed_row(
        revision, {key: remote[key] for key in _REVISION_FIELDS if key != "device_id"}, "inbox revision",
    )


def _validate_path_tree_applied(vault_id, binding_id, seed, snapshot):
    if type(snapshot) is not dict or snapshot.keys() != {
        "sync_bindings", "sync_heads", "sync_inbox", "sync_conflicts", "files", "paths",
    }:
        raise ValueError("Incomplete copy-path seed observation")
    _check_observed_row(snapshot["sync_bindings"], {
        "id": binding_id, "remote_vault": vault_id, "state": "active", "cursor": 2,
    }, "seed binding")
    if type(snapshot["sync_conflicts"]) is not list or snapshot["sync_conflicts"]:
        raise ValueError("Unexpected conflict before the copy-path delete")
    seed_ids = {row["file_id"] for row in seed}
    heads, files = snapshot["sync_heads"], snapshot["files"]
    if any(type(rows) is not dict or rows.keys() != seed_ids for rows in (heads, files)):
        raise ValueError("Unexpected copy-path seed file IDs")
    inbox = snapshot["sync_inbox"]
    if type(inbox) is not list or len(inbox) != 2:
        raise ValueError("Incomplete copy-path seed inbox")
    for receipt, entry in zip(seed, inbox):
        file_id = receipt["file_id"]
        _check_observed_row(heads[file_id], {
            "binding": binding_id, "file_id": file_id, "revision": receipt["sequence"],
            "path": receipt["path"], "hash": receipt["hash"],
        }, "seed head")
        _check_path_tree_inbox(entry, binding_id, receipt, "applied")
    if len({row[key] for row in inbox for key in ("operation_id", "rename_id")}) != 4:
        raise ValueError("Duplicate copy-path seed apply IDs")


def _validate_path_tree_paths(snapshot, expected):
    observed = snapshot["paths"]
    if type(observed) is not dict or observed.keys() != expected.keys():
        raise ValueError("Incomplete copy-path seed path observations")
    for path, metadata in expected.items():
        _check_observed_row(observed[path], metadata, "seed path")


def validate_path_tree_downloaded(vault_id, binding_id, seed, downloaded):
    """Check both original peer puts before allowing the local fixture edits."""
    if type(seed) is not tuple or len(seed) != 2:
        raise ValueError("Incomplete copy-path seed receipts")
    _validate_revision_prefix(vault_id, seed)
    if (type(binding_id) is not str or not _BINDING_ID.fullmatch(binding_id)
            or seed[0]["device_id"] != seed[1]["device_id"]):
        raise ValueError("Invalid copy-path seed binding or publisher")
    _validate_path_tree_applied(vault_id, binding_id, seed, downloaded)
    downloaded_paths = {}
    for receipt in seed:
        file_id = receipt["file_id"]
        prior = downloaded["files"][file_id]
        revision = prior.get("revision") if type(prior) is dict else None
        if type(revision) is not int or not 1 <= revision < 2**63 - 1:
            raise ValueError("Invalid copy-path seed file revision")
        _check_observed_row(prior, {
            "id": file_id, "path": receipt["path"], "hash": receipt["hash"], "revision": revision, "deleted": 0,
        }, "downloaded seed file")
        downloaded_paths[receipt["path"]] = {
            "kind": "regular", "hash": receipt["hash"], "size": receipt["size"],
        }
    _validate_path_tree_paths(downloaded, downloaded_paths)


def validate_path_tree_before_delete(vault_id, binding_id, seed, downloaded, recreated):
    """Compare the two-file apply with the later, unsynced local path replacement."""
    validate_path_tree_downloaded(vault_id, binding_id, seed, downloaded)
    _validate_path_tree_applied(vault_id, binding_id, seed, recreated)
    if downloaded["sync_inbox"] != recreated["sync_inbox"]:
        raise ValueError("Copy-path recreation replaced the original apply records")
    first, alternate = seed
    for receipt, moved_path, deleted in (
        (first, ".ainote/retired/" + first["file_id"], 1), (alternate, ORIGINAL_PATH, 0),
    ):
        file_id = receipt["file_id"]
        revision = downloaded["files"][file_id]["revision"]
        _check_observed_row(recreated["files"][file_id], {
            "id": file_id, "path": moved_path, "hash": receipt["hash"], "revision": revision + 1, "deleted": deleted,
        }, "recreated seed file")
    recreated_paths = {ORIGINAL_PATH: downloaded["paths"][ALTERNATE_HEAD_PATH]}
    recreated_paths.update((path, {"kind": "absent"}) for path in _ABSENT_PATHS)
    _validate_path_tree_paths(recreated, recreated_paths)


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
    _check_path_tree_inbox(observation["sync_inbox"], binding_id, deleted, "conflict")

    paths = observation["paths"]
    if type(paths) is not dict or paths.keys() != {ORIGINAL_PATH, *_ABSENT_PATHS}:
        raise ValueError("Incomplete synthetic copy-path file observations")
    _check_observed_row(paths[ORIGINAL_PATH], {
        "kind": "regular", "hash": digest, "size": alternate["size"],
    }, "original path")
    for path in _ABSENT_PATHS:
        _check_observed_row(paths[path], {"kind": "absent"}, "absent path")


_JOURNAL_COLUMNS = {
    "operations": ("operation_id", "fingerprint", "state"),
    "outbox": ("operation_id", "file_id", "revision", "path", "hash", "operation", "state"),
}
_MAX_JOURNAL_ROWS = 16


def _journal_by_operation(rows, name):
    if type(rows) is not list or len(rows) > _MAX_JOURNAL_ROWS:
        raise ValueError(f"Unbounded synthetic copy-path {name}")
    indexed = {}
    for row in rows:
        if type(row) is not dict or row.keys() != set(_JOURNAL_COLUMNS[name]):
            raise ValueError(f"Incomplete synthetic copy-path {name} row")
        for field, value in row.items():
            if field == "revision":
                if type(value) is not int or not 1 <= value <= 2**63 - 1:
                    raise ValueError("Invalid synthetic copy-path outbox revision")
            elif type(value) is not str or len(value) > 256:
                raise ValueError(f"Invalid synthetic copy-path {name} cell")
        operation_id = row["operation_id"]
        if not _ID.fullmatch(operation_id) or operation_id in indexed:
            raise ValueError(f"Invalid synthetic copy-path {name} operation ID")
        indexed[operation_id] = row
    return indexed


def validate_path_tree_rejection(
    vault_id, binding_id, original, alternate, deleted, before, after,
):
    """Compare synthetic observations bounding an attempted copy at the reserved path."""
    sections = {"preconditions", "sync_resolutions", "sync_review_receipts", "spool", *_JOURNAL_COLUMNS}
    records = []
    for snapshot in (before, after):
        if type(snapshot) is not dict or snapshot.keys() != sections:
            raise ValueError("Incomplete synthetic copy-path rejection observation")
        validate_path_tree_preconditions(
            vault_id, binding_id, original, alternate, deleted, snapshot["preconditions"],
        )

        scope = {"binding": binding_id, "sequence": deleted["sequence"], "rows": []}
        _check_observed_row(snapshot["sync_resolutions"], scope, "empty decisions")
        _check_observed_row(snapshot["sync_review_receipts"], scope, "empty review receipts")
        digest = alternate["hash"]
        _check_observed_row(snapshot["spool"], {
            "path": ".ainote/sync-spool/" + digest,
            "kind": "regular", "hash": digest, "size": alternate["size"],
        }, "original digest spool")
        records.append({
            name: _journal_by_operation(snapshot[name], name) for name in _JOURNAL_COLUMNS
        })

    if before["preconditions"] != after["preconditions"] or records[0] != records[1]:
        raise ValueError("Synthetic copy-path rejection changed the original observation")
