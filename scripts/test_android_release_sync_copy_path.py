"""Exercise the signed copy-path host order without a device or provider."""
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import android_release_sync_copy_path as scene
from test_android_release_sync_copy_path_snapshot import local_evidence
import test_android_sync_conflict_path_tree as fixture


class SignedCopyPathOrderTests(unittest.TestCase):
    association_id = "5a39b62c-fc30-4a16-a292-0457fe57d818"
    login_id = "b36abc65-70be-46ba-8f17-24f9b702177d"
    boot_id = "20227834-4638-4bed-8130-518c867f6954"
    root = "/data/user/0/cc.kronecker.opennexus/files/"

    def setUp(self):
        self.source = fixture.CopyPathConflictFixture()
        self.seed, downloaded, recreated = self.source.before_delete_observations()
        self.events = []
        self.owner = Path("unused-owned-copy-path")
        self.tools = self.owner / "private-tools"
        self.endpoint = "https://fixture.invalid"
        self.login_device = "4" * 32
        self.identity = {"boot_id": self.boot_id}
        self.frozen = {
            "operation_id": self.association_id, "preview_fingerprint": "f"*64, "remote_vault": self.source.vault,
        }
        association = {
            **self.frozen, "request_hash": "e"*64, "state": "bound", "attempt_revision": 1,
            "auth_operation_id": self.login_id,
        }
        self.associated = {
            "all_clean_drafts": [],
            "native": {
                "binding": {**downloaded["sync_bindings"], "cursor": 0, "endpoint": self.endpoint, "account": "owned"},
                "association": association, "heads": [], "inbox": [],
            },
        }
        observed_association = {
            key: association[key] for key in ("operation_id", "request_hash", "state", "attempt_revision")
        }
        self.frames = {
            stage: dict(stage=stage, android_root=self.root, identity=dict(self.identity),
                        association=dict(observed_association), rows=rows)
            for stage, rows in (("downloaded", downloaded), ("recreated", recreated))
        }
        self.frames["recreated"].update(local_evidence(self.seed, recreated))
        self.runtime = object.__new__(scene.ReleaseSyncRead)
        self.runtime.owner = self.owner
        self.runtime.tools = self.tools
        self.runtime.args = SimpleNamespace(serial="emulator-5562")
        self.runtime.device = Mock()
        self.runtime.observer = SimpleNamespace(identity=self.identity)
        self.runtime.identity = self.identity
        self.runtime.prepare = Mock(side_effect=lambda: self.events.append("prepare"))
        self.runtime.phase = Mock(side_effect=lambda phase, label: self.events.append(phase))
        self.runtime.stage_sync_input = Mock(side_effect=lambda _: self.events.append("stage-vault"))
        self.runtime.original_association = Mock(return_value=self.frozen)
        self.runtime.snapshot = Mock(return_value={
            "selection": {"operation_id": self.login_id},
            "intents": [{
                "operation_id": self.login_id, "kind": "login", "phase": "active",
                "device_id": self.login_device, "endpoint": self.endpoint, "account": "owned",
            }],
        })
        self.writer = SimpleNamespace(
            _setup=SimpleNamespace(owner=self.owner),
            publish_seed=Mock(side_effect=self.publish_seed),
            publish_delete=Mock(side_effect=lambda: self.events.append("delete")),
        )
        self.provider = {"vault": {"id": self.source.vault, "sequence": 2}, "rows": {"revisions": list(self.seed)}}
        self.observers = {}

    @contextmanager
    def peer(self):
        self.events.append("prepare-peer")
        yield {"vault": {"vault_id": self.source.vault}, "device_id": self.source.device}, self.writer
        self.events.append("seal")

    def publish_seed(self):
        self.events.append("publish-seed")
        return self.seed

    def observer(self, device, serial, output, files):
        self.assertIs(device, self.runtime.device)
        self.assertEqual(serial, self.runtime.args.serial)
        observer = SimpleNamespace(output=output, discover_data_root=Mock(return_value=self.root), copy_stopped=Mock())
        self.observers[output.name] = observer
        return observer

    def capture(self, observer, working, *, stage, association_id):
        self.events.append(stage)
        self.assertIs(observer, self.observers["copy-path-original-" + stage])
        self.assertEqual(working, self.tools / ("copy-path-working-" + stage))
        self.assertEqual(association_id, self.association_id)
        self.assertEqual(observer.allowed, {db + suffix for db in scene.DATABASES for suffix in ("", "-wal", "-shm")})
        self.assertIs(observer.identity, self.identity)
        return self.frames[stage]

    def observe_provider(self, owner, vault):
        self.events.append("observe-provider")
        self.assertEqual((owner, vault), (self.owner, self.source.vault))
        return self.provider

    @contextmanager
    def controlled(self):
        with patch.object(scene, "owned_root", return_value=self.owner), \
                patch.object(scene, "_owned_path_tree_scene", self.peer), \
                patch.object(scene, "StoppedReleaseObserver", side_effect=self.observer), \
                patch.object(scene, "project_download", return_value=self.associated), \
                patch.object(scene, "collect_copy_path_snapshot", side_effect=self.capture), \
                patch.object(scene, "observe_provider", side_effect=self.observe_provider):
            yield

    def test_remote_delete_follows_both_captures_and_the_local_phase(self):
        with self.controlled(), scene._signed_copy_path_fixture(self.runtime) as exposed:
            self.assertIsNone(exposed)
            self.events.append("local-edits")
            self.writer.publish_delete.assert_not_called()
        self.assertEqual(self.events, [
            "prepare", "login-a", "prepare-peer", "stage-vault", "associate", "publish-seed",
            "cycle-incoming", "downloaded", "local-edits", "recreated", "observe-provider", "delete", "seal",
        ])
        self.observers["copy-path-original-associated"].copy_stopped.assert_called_once_with(self.root, "snapshot")

    def test_wrong_original_download_never_enters_the_local_phase(self):
        self.frames["downloaded"]["rows"]["files"].pop(self.seed[0]["file_id"])
        with self.controlled(), self.assertRaises(ValueError):
            with scene._signed_copy_path_fixture(self.runtime):
                self.fail("Foreign files cannot enter the local-edit phase")
        self.writer.publish_delete.assert_not_called()

    def test_changed_association_boot_or_root_prevents_remote_delete(self):
        pristine = deepcopy(self.frames["recreated"])
        for key, invalid in (("identity", {"boot_id": "changed"}), ("android_root", self.root + "other/"),
                             ("association", {"operation_id": self.login_id})):
            self.frames["recreated"] = dict(pristine, **{key: invalid})
            with self.subTest(key=key), self.controlled(), self.assertRaises(RuntimeError):
                with scene._signed_copy_path_fixture(self.runtime):
                    pass
            self.writer.publish_delete.assert_not_called()
        self.assertNotIn("observe-provider", self.events)

    def test_unchanged_local_paths_or_advanced_provider_prevent_delete(self):
        recreated = self.frames["recreated"]["rows"]
        self.frames["recreated"]["rows"] = self.frames["downloaded"]["rows"]
        with self.controlled(), self.assertRaises(ValueError):
            with scene._signed_copy_path_fixture(self.runtime):
                pass
        self.frames["recreated"]["rows"] = recreated
        self.provider["vault"]["sequence"] = 3
        with self.controlled(), self.assertRaises(RuntimeError):
            with scene._signed_copy_path_fixture(self.runtime):
                pass
        self.writer.publish_delete.assert_not_called()

    def test_local_failure_never_captures_recreated_or_publishes_delete(self):
        with self.controlled(), self.assertRaisesRegex(RuntimeError, "local phase failed"):
            with scene._signed_copy_path_fixture(self.runtime):
                raise RuntimeError("local phase failed")
        self.assertNotIn("recreated", self.events)
        self.writer.publish_delete.assert_not_called()

    def test_unmatched_driver_intent_never_reads_provider_or_sends_delete(self):
        self.frames["recreated"]["driver_intents"] = (b"wrong", b"wrong")
        with self.controlled(), self.assertRaises(ValueError):
            with scene._signed_copy_path_fixture(self.runtime):
                pass
        self.assertNotIn("observe-provider", self.events)
        self.writer.publish_delete.assert_not_called()


if __name__ == "__main__":
    unittest.main()
