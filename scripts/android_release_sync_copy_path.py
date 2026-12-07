"""Private signed Android copy-path fixture through the original peer delete."""
from contextlib import contextmanager

from android_auth_fixture import owned_root
from android_auth_runtime import active_intent
from android_release_observation import DATABASES, StoppedReleaseObserver
from android_release_sync import validate_association
from android_release_sync_copy_path_snapshot import collect_copy_path_snapshot, verify_copy_path_local_edits
from android_release_sync_read import ReleaseSyncRead
from android_release_sync_read_snapshot import project_download
from android_release_sync_snapshot import PEER
from android_runtime_probe import require
from android_sync_conflict_path_tree import (
    _matches_revision_fields, _owned_path_tree_scene, validate_path_tree_before_delete, validate_path_tree_downloaded,
)
from android_sync_fixture import observe_provider

_ERROR = "RELEASE_SYNC_COPY_PATH_SCENE_SCOPE"


def _observer(scene, stage):
    observer = StoppedReleaseObserver(
        scene.device, scene.args.serial, scene.tools / ("copy-path-original-" + stage), list(PEER),
    )
    observer.allowed = {db + suffix for db in DATABASES for suffix in ("", "-wal", "-shm")}
    observer.identity = scene.observer.identity
    require(observer.identity == scene.identity and observer.identity is not None, _ERROR)
    return observer


def _observe_association(scene):
    observer = _observer(scene, "associated")
    root = observer.discover_data_root()
    observer.copy_stopped(root, "snapshot")
    projection = project_download(
        observer.output / "snapshot", scene.tools / "copy-path-working-associated",
    )
    require(not projection["all_clean_drafts"] and not projection["native"]["heads"]
            and not projection["native"]["inbox"], _ERROR)
    return root, projection["native"]


def _capture(scene, stage, association_id):
    return collect_copy_path_snapshot(
        _observer(scene, stage), scene.tools / ("copy-path-working-" + stage),
        stage=stage, association_id=association_id,
    )


@contextmanager
def _signed_copy_path_fixture(scene):
    """Hold the signed source and the peer while the caller performs local GUI edits.

    The caller owns a dedicated stopped capture root per stage and its removal
    policy. The context opens no public scene or runtime command entry.
    """
    require(type(scene) is ReleaseSyncRead and scene.owner == owned_root()
            and scene.driver_entry == "ReleaseSyncRuntimeProbe", _ERROR)
    scene.prepare()
    scene.phase("login-a", "copy-path-login")
    auth = scene.snapshot("copy-path-login")
    require(len(auth["intents"]) == 1, _ERROR)
    login = active_intent(auth, "login", auth["intents"][0]["device_id"])

    with _owned_path_tree_scene() as (prepared, writer):
        require(writer._setup.owner == scene.owner, _ERROR)
        vault = prepared["vault"]
        scene.stage_sync_input(vault)
        scene.phase("associate", "copy-path-association")
        frozen = scene.original_association()
        root, associated = _observe_association(scene)
        validate_association(frozen, associated, prepared, login)
        binding = associated["binding"]
        association = {
            key: associated["association"][key]
            for key in ("operation_id", "request_hash", "state", "attempt_revision")
        }
        require(type(binding["cursor"]) is int and binding["cursor"] == 0, _ERROR)
        original_identity = dict(scene.identity)

        seed = writer.publish_seed()
        scene.phase("cycle-incoming", "copy-path-download")
        downloaded = _capture(scene, "downloaded", frozen["operation_id"])
        require(downloaded["stage"] == "downloaded" and downloaded["android_root"] == root
                and downloaded["identity"] == original_identity
                and downloaded["association"] == association, _ERROR)
        validate_path_tree_downloaded(vault["vault_id"], binding["id"], seed, downloaded["rows"])
        yield

        recreated = _capture(scene, "recreated", frozen["operation_id"])
        require(recreated["stage"] == "recreated" and recreated["android_root"] == root
                and recreated["identity"] == original_identity == scene.identity
                and recreated["association"] == downloaded["association"], _ERROR)
        validate_path_tree_before_delete(
            vault["vault_id"], binding["id"], seed, downloaded["rows"], recreated["rows"],
        )
        verify_copy_path_local_edits(recreated, seed)
        provider = observe_provider(scene.owner, vault["vault_id"])
        revisions = provider["rows"]["revisions"]
        require(provider["vault"]["id"] == vault["vault_id"]
                and type(provider["vault"]["sequence"]) is int and provider["vault"]["sequence"] == 2
                and len(revisions) == 2
                and all(_matches_revision_fields(dict(actual, vault_id=vault["vault_id"]), original)
                        for actual, original in zip(revisions, seed)), _ERROR)
        writer.publish_delete()
