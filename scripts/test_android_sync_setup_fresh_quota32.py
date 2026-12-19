"""Fresh Setup source checks in RAM; no real files, HTTPS, PG or Android."""
from contextlib import ExitStack, contextmanager
from copy import copy
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

import android_release_sync_quota_fixture as quota
import android_sync_conflict_path_tree as path_tree
import android_sync_fixture as fixture
import android_sync_setup as setup
import test_android_sync_conflict_path_tree as journal_tests


class SecretError(Exception):
    def __str__(self):
        raise AssertionError('private exception must not be stringified')


class RamPath:
    def __init__(self, ram, name):
        self.ram, self.name = ram, name

    def __truediv__(self, name):
        key = self.name + '/' + name
        return self.ram.paths.setdefault(key, RamPath(self.ram, key))

    def resolve(self):
        self.ram.events.append(('resolve', self.name))
        return self

    def exists(self):
        self.ram.events.append(('exists', self.name))
        return self.name in self.ram.files or self.name in self.ram.dirs

    def is_symlink(self):
        self.ram.events.append(('link', self.name))
        return self.name in self.ram.links

    def stat(self, *, follow_symlinks):
        assert follow_symlinks is False and self is self.ram.owner
        return self.ram.owner_info

    def is_dir(self):
        self.ram.events.append(('is_dir', self.name))
        return self.name in self.ram.dirs

    def mkdir(self, *, mode, exist_ok):
        self.ram.events.append(('mkdir', self.name, mode, exist_ok))
        if self.name in self.ram.dirs and not exist_ok:
            raise FileExistsError('private path')
        self.ram.dirs.add(self.name)

    def iterdir(self):
        self.ram.events.append(('iterdir', self.name))
        return iter(self / name[len(self.name)+1:] for name in self.ram.files
            if name.startswith(self.name + '/'))


class Ram:
    def __init__(self, fixture='signed-release-quota32', *, owner_name='owner'):
        self.events, self.paths, self.links, self.hooks = [], {}, set(), {}
        self.dirs = {owner_name}
        self.owner = RamPath(self, owner_name)
        self.config = dict(accounts=[dict(username='android-owned-a-'+'a'*12, password='p'*48),
            dict(username='android-owned-b-'+'b'*12, password='q'*48)])
        self.endpoint = 'https://owned-test.trycloudflare.com'
        self.files = {owner_name+'/owner-state.json': dict(source=setup.original.SERVICE_SHA,
            result='ready', fixture=fixture, endpoint=self.endpoint),
            owner_name+'/device-private.json': dict(endpoint=self.endpoint, accounts=self.config['accounts'])}
        self.counter, self.requests = 10, []
        self.listed = []

    def event(self, kind, *args):
        self.events.append((kind, *args))
        if kind in self.hooks:
            self.hooks[kind](*args)

    def read(self, path):
        self.event('read', path.name)
        return self.files[path.name]

    def write(self, path, value, *, exclusive):
        self.event('write', path.name)
        assert exclusive is True
        if path.name in self.files:
            raise FileExistsError('private')
        self.files[path.name] = value

    def history(self, owner, **kwargs):
        self.event('history')
        assert owner is self.owner
        assert kwargs['state'] is self.files['owner/owner-state.json']
        assert kwargs['config'] is self.config

    def identifier(self):
        self.counter += 1
        return uuid.UUID(int=self.counter)

    def observe(self, owner, vault):
        self.event('observe')
        return dict(rows=dict(revisions=[]))

    def freeze(self, owner, vault):
        self.event('freeze')

    def connection(self, hostname, **kwargs):
        ram = self
        self.event('http_open')
        class Connection:
            def request(self, method, path, *, body, headers):
                self.method, self.path = method, path
                self.body = None if body is None else json.loads(body)
                ram.requests.append((method, path))
                ram.event('http_request', method, path)

            def getresponse(self):
                ram.event('http_response')
                if self.path == '/sync/v1/auth/sessions':
                    value = dict(access_token='a'*43, refresh_token='b'*64, expires_in=900,
                        device_id='c'*32, must_change_credentials=False)
                elif self.method == 'GET':
                    items = ram.listed
                    if items == 'match':
                        name = ram.files[ram.owner.name+'/sync-setup/vault-intent.json']['body']['name']
                        items = [dict(id='d'*32, name=name)]
                    value = dict(items=items)
                else:
                    value = dict(vault_id='d'*32, name=self.body['name'])
                class Response:
                    status = 200
                    def read(self, limit):
                        ram.event('http_read')
                        assert limit == 65537
                        return json.dumps(value).encode()
                return Response()

            def close(self):
                ram.event('http_close')
        return Connection()


@contextmanager
def controlled(ram):
    with ExitStack() as stack:
        for owner, name, value in (
                (setup.original, 'owned_root', lambda: ram.owner),
                (setup.original, 'fixed_service', lambda owner: ram.config),
                (setup.original, 'read_json', ram.read),
                (setup.original, 'atomic_json', ram.write),
                (quota, 'require_prepare_proof', ram.history),
                (setup, 'observe_provider', ram.observe),
                (setup, 'freeze_target', ram.freeze),
                (setup.uuid, 'uuid4', ram.identifier),
                (setup.time, 'time', lambda: 100),
                (setup.ssl, 'create_default_context', lambda: object()),
                (setup.http.client, 'HTTPSConnection', ram.connection)):
            stack.enter_context(patch.object(owner, name, value))
        yield


class FreshQuotaSetup(unittest.TestCase):
    def unavailable(self, function):
        with self.assertRaisesRegex(RuntimeError, '^OWNED_SYNC_FRESH_QUOTA32_SETUP_UNAVAILABLE$'):
            function()

    def test_invalid_mode_refuses_before_private_source_io(self):
        for value in (None, 0, 1, 'true', object()):
            ram = Ram()
            with controlled(ram):
                self.unavailable(lambda: setup.Setup(ram.owner, fresh_quota32=value))
                self.assertEqual(ram.events, [])

    def test_original_quota_history_precedes_exclusive_directory_and_no_zero_requery(self):
        ram = Ram()
        with controlled(ram), patch.object(quota, 'verify_prepared',
                side_effect=AssertionError('no zero requery')):
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            self.assertEqual(actor._fresh_state, 'NEW')
            self.assertEqual(ram.requests, [])
            history = ram.events.index(('history',))
            mkdir = ram.events.index(('mkdir', 'owner/sync-setup', 0o700, False))
            self.assertLess(history, mkdir)
            self.assertEqual(sum(e[0] == 'history' for e in ram.events), 1)

    def test_wrong_fixture_existing_root_and_private_history_failure_never_setup_or_retry(self):
        for mode in ('fixture', 'existing', 'history'):
            ram = Ram('sync' if mode == 'fixture' else 'signed-release-quota32')
            if mode == 'existing':
                ram.dirs.add('owner/sync-setup')
            if mode == 'history':
                ram.hooks['history'] = lambda: (_ for _ in ()).throw(SecretError())
            with controlled(ram):
                self.unavailable(lambda: setup.Setup(ram.owner, fresh_quota32=True))
                self.assertEqual(ram.requests, [])
                self.assertFalse(any(e[0] in ('write', 'observe', 'freeze') for e in ram.events))
                if mode != 'existing':
                    self.assertFalse(any(e[0] == 'mkdir' for e in ram.events))

    def test_fresh_concrete_setup_runs_original_sequence_once_and_preserves_result_schema(self):
        ram = Ram()
        with controlled(ram):
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            result = actor.run()
            self.assertEqual(ram.requests, [('POST', '/sync/v1/auth/sessions'),
                ('GET', '/sync/v1/vaults'), ('POST', '/sync/v1/vaults')])
            self.assertEqual(actor._fresh_state, 'DONE')
            self.assertEqual(actor._fresh_seen, {'session', 'vault'})
            self.assertEqual(set(result), {'source', 'kind', 'vault', 'device_id', 'real_API_setup',
                'desktop_or_Android_verified', 'provider', 'credentials_or_session_in_artifacts'})
            self.assertIs(result['desktop_or_Android_verified'], False)
            self.assertIs(result['credentials_or_session_in_artifacts'], False)
            events = list(ram.events)
            self.unavailable(actor.run)
            self.assertEqual(ram.events, events)

    def test_direct_operations_outside_own_run_are_revoked_before_io(self):
        for name, args in (('session', ()), ('vault', ({},)), ('intent', ('login', {})),
                ('request', ('GET', '/sync/v1/vaults'))):
            ram = Ram()
            with controlled(ram):
                actor = setup.Setup(ram.owner, fresh_quota32=True)
                before = list(ram.events)
                self.unavailable(lambda: getattr(actor, name)(*args))
                self.unavailable(actor.run)
                self.assertEqual(ram.events, before)
                self.assertEqual(actor._fresh_state, 'FAILED')

    def test_nonempty_or_linked_root_refuses_before_login_and_preserves_original(self):
        for mode in ('file', 'link'):
            ram = Ram()
            with controlled(ram):
                actor = setup.Setup(ram.owner, fresh_quota32=True)
                private = object()
                if mode == 'file':
                    ram.files['owner/sync-setup/unknown.private'] = private
                else:
                    ram.links.add('owner/sync-setup')
                self.unavailable(actor.run)
                self.assertEqual(ram.requests, [])
                self.assertFalse(any(e[0] == 'write' for e in ram.events))
                if mode == 'file':
                    self.assertIs(ram.files['owner/sync-setup/unknown.private'], private)

    def test_existing_intent_response_or_receipt_is_not_read_or_reconciled_in_fresh_mode(self):
        for name in ('login-intent.json', 'login-response.private.json', 'vault-intent.json',
                'vault-response.private.json', 'vault-receipt.json'):
            ram = Ram()
            with controlled(ram):
                actor = setup.Setup(ram.owner, fresh_quota32=True)
                actor._fresh_state = 'RUNNING'  # Controlled entry-point gate, not runtime evidence.
                key = 'owner/sync-setup/' + name
                private = object()
                ram.files[key] = private
                before = len(ram.events)
                self.unavailable(actor.session if name.startswith('login') else lambda: actor.vault({}))
                self.assertFalse(any(e[0] == 'read' and e[1] == key for e in ram.events[before:]))
                self.assertEqual(ram.requests, [])
                self.assertIs(ram.files[key], private)

    def test_existing_remote_name_is_failure_without_reconcile_or_create(self):
        ram = Ram()
        ram.listed = 'match'
        with controlled(ram):
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            self.unavailable(actor.run)
            self.assertEqual(ram.requests, [('POST', '/sync/v1/auth/sessions'),
                ('GET', '/sync/v1/vaults')])
            self.assertNotIn('owner/sync-setup/vault-receipt.json', ram.files)
            self.assertFalse(any(e[0] in ('observe', 'freeze') for e in ram.events))

    def test_partial_response_writer_is_private_failure_without_readback_or_repost(self):
        ram = Ram()
        key = 'owner/sync-setup/login-response.private.json'
        private = object()
        def fail(name):
            if name == key:
                ram.files[key] = private
                raise SecretError()
        ram.hooks['write'] = fail
        with controlled(ram):
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            self.unavailable(actor.run)
            self.assertEqual(ram.requests, [('POST', '/sync/v1/auth/sessions')])
            self.assertIs(ram.files[key], private)
            self.assertFalse(any(e == ('read', key) for e in ram.events))
            events = list(ram.events)
            self.unavailable(actor.run)
            self.assertEqual(ram.events, events)

    def test_swallowed_reentry_after_actual_send_allows_only_original_http_close(self):
        ram = Ram()
        with controlled(ram):
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            def reenter(*args):
                try:
                    actor.run()
                except RuntimeError:
                    pass
            ram.hooks['http_request'] = reenter
            self.unavailable(actor.run)
            sent = next(i for i, e in enumerate(ram.events) if e[0] == 'http_request')
            self.assertEqual(ram.events[sent+1:], [('http_close',)])
            self.assertEqual(len(ram.requests), 1)

    def test_concrete_step_failures_do_not_continue_provider_freeze_or_retry(self):
        for stage in ('http_request', 'http_response', 'http_read', 'observe', 'freeze'):
            ram = Ram()
            ram.hooks[stage] = lambda *args: (_ for _ in ()).throw(SecretError())
            with controlled(ram):
                actor = setup.Setup(ram.owner, fresh_quota32=True)
                self.unavailable(actor.run)
                first = next(i for i, e in enumerate(ram.events) if e[0] == stage)
                self.assertTrue(all(e[0] == 'http_close' for e in ram.events[first+1:]))
                before = list(ram.events)
                self.unavailable(actor.run)
                self.assertEqual(ram.events, before)

    def test_default_recovery_keeps_original_cached_session_vault_and_repeated_run(self):
        ram = Ram('sync')
        with controlled(ram):
            actor = setup.Setup(ram.owner)
            first, second = actor.run(), actor.run()
            self.assertEqual(first, second)
            self.assertEqual(len(ram.requests), 3)
            self.assertIn(('mkdir', 'owner/sync-setup', 0o700, True), ram.events)
            self.assertFalse(any(e[0] in ('history', 'iterdir') for e in ram.events))
            self.assertEqual(sum(e[0] == 'observe' for e in ram.events), 2)
            self.assertEqual(sum(e[0] == 'freeze' for e in ram.events), 2)

    def test_real_fs_sql_process_device_and_uncontrolled_clock_are_not_used(self):
        ram = Ram()
        with controlled(ram), ExitStack() as stack:
            def forbidden(*args, **kwargs):
                raise AssertionError('unexpected real side effect')
            for owner, name in ((Path, 'open'), (Path, 'read_bytes'), (Path, 'write_bytes'),
                    (Path, 'mkdir'), (sqlite3, 'connect'), (subprocess, 'run'),
                    (subprocess, 'Popen'), (os, 'open'), (os, 'system'),
                    (time, 'monotonic'), (time, 'sleep')):
                stack.enter_context(patch.object(owner, name, forbidden))
            actor = setup.Setup(ram.owner, fresh_quota32=True)
            actor.run()
            self.assertEqual(len(ram.requests), 3)


class FreshCopyPathSetup(unittest.TestCase):
    def ram(self):
        ram = Ram('sync', owner_name='owned-auth-12-1')
        ram.files[ram.owner.name+'/owner-state.json']['owner'] = '12-1-'+'a'*24
        control = ram.owner.name+'/sync-control'
        ram.dirs.add(control)
        ram.files[control+'/control.json'] = dict(revision=0, operation_id=None, mode='normal')
        ram.observation_changes = {}
        ram.owner_info=SimpleNamespace(st_dev=1, st_ino=1, st_uid=1000,
            st_mode=stat.S_IFDIR|0o700, st_nlink=2)
        return ram

    @contextmanager
    def source(self, ram):
        @contextmanager
        def lock(root):
            ram.event('lock', root.name)
            yield

        def observe(owner, vault_id):
            self.assertIs(owner, ram.owner)
            receipt = ram.files[owner.name+'/sync-setup/vault-receipt.json']
            ram.event('observe')
            result = dict(vault=dict(id=vault_id, name=receipt['name'], sequence=0, used=0),
                rows={name: [] for name in ('revisions','files','objects','uploads','device_progress')})
            for section, values in ram.observation_changes.items():
                result[section].update(values)
            return result

        with controlled(ram), patch.object(setup, 'freeze_target', fixture.freeze_target), \
                patch.object(setup, 'observe_provider', observe), \
                patch.object(setup.original, 'control_lock', lock):
            yield

    def unavailable(self):
        return self.assertRaisesRegex(RuntimeError, '^OWNED_SYNC_FRESH_COPY_PATH_SETUP_UNAVAILABLE$')

    def test_binds_same_run_ids_only_after_empty_provider_and_exclusive_freeze(self):
        ram = self.ram()
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            self.assertIsNone(actor._copy_path_scope)
            report = actor.run()
            self.assertEqual(actor._copy_path_scope,
                ('12-1-'+'a'*24, 'd'*32, 'c'*32, report['vault']['operation_id']))
            report['vault']['vault_id'] = 'f'*32
            self.assertEqual(actor._copy_path_scope[1], 'd'*32)
            target = ram.owner.name+'/sync-control/target.json'
            self.assertEqual(ram.files[target], {'schema':1,'vault_id':'d'*32})
            self.assertLess(ram.events.index(('observe',)), ram.events.index(('write',target)))
            self.assertEqual(ram.requests, [('POST','/sync/v1/auth/sessions'),('GET','/sync/v1/vaults'),
                ('POST','/sync/v1/vaults')])
            self.assertNotIn(('history',), ram.events)
            before = list(ram.events)
            with self.unavailable():
                actor.run()
            self.assertEqual(ram.events, before)
            self.assertIsNone(actor._copy_path_scope)

    def test_rejects_foreign_run_fixture_and_cached_state_before_requests(self):
        for invalid in ('run','fixture','setup','target','link'):
            ram = self.ram()
            owner_state = ram.files[ram.owner.name+'/owner-state.json']
            target = ram.owner.name+'/sync-control/target.json'
            if invalid == 'run':
                owner_state['owner'] = '12-2-'+'a'*24
            elif invalid == 'fixture':
                owner_state['fixture'] = 'signed-release-quota32'
            elif invalid == 'setup':
                ram.dirs.add(ram.owner.name+'/sync-setup')
            elif invalid == 'target':
                ram.files[target] = {'schema':1,'vault_id':'d'*32}
            else:
                ram.links.add(target)
            with self.subTest(invalid=invalid), self.source(ram), self.unavailable():
                setup.Setup(ram.owner, fresh_copy_path=True).run()
            self.assertEqual(ram.requests, [])
            self.assertNotIn(('read',target), ram.events)

    def test_refuses_changed_ready_owner_or_armed_control_before_requests(self):
        for key in ('owner','control'):
            ram = self.ram()
            with self.subTest(key=key), self.source(ram):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                if key=='owner':
                    ram.files[ram.owner.name+'/owner-state.json']['owner'] = '12-1-'+'b'*24
                else:
                    ram.files[ram.owner.name+'/sync-control/control.json']['revision'] = 1
                with self.unavailable():
                    actor.run()
            self.assertEqual(ram.requests, [])
            self.assertIsNone(actor._copy_path_scope)

    def test_refuses_cached_names_instead_of_synthesizing_vault_receipt(self):
        ram = self.ram()
        ram.listed = 'match'
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            with self.unavailable():
                actor.run()
        self.assertEqual(ram.requests, [('POST','/sync/v1/auth/sessions'),('GET','/sync/v1/vaults')])
        self.assertIsNone(actor._copy_path_scope)
        self.assertFalse(any(name.endswith('vault-receipt.json') for name in ram.files))

    def test_refuses_changed_saved_session_before_the_vault_request(self):
        ram = self.ram()
        path = ram.owner.name+'/sync-setup/login-response.private.json'
        read = ram.read

        def replaced(record):
            value = read(record)
            if record.name == path:
                return dict(value,body=dict(value['body'],device_id='e'*32))
            return value

        ram.read = replaced
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            with self.unavailable():
                actor.run()
        self.assertEqual(ram.requests, [('POST','/sync/v1/auth/sessions')])
        self.assertIsNone(actor._copy_path_scope)

    def test_refuses_nonempty_or_different_provider_before_freezing_target(self):
        for section, changes in (
            ('vault', {'id':'f'*32}), ('vault', {'sequence':True}),
            ('vault', {'used':1}), ('rows', {'device_progress':[{}]}),
        ):
            ram = self.ram()
            ram.observation_changes = {section:changes}
            with self.subTest(changes=changes), self.source(ram):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                with self.unavailable():
                    actor.run()
            self.assertIsNone(actor._copy_path_scope)
            self.assertFalse(any(event[0]=='lock' for event in ram.events))

    def test_refuses_target_appearing_after_start_without_reconciling_it(self):
        ram = self.ram()
        target = ram.owner.name+'/sync-control/target.json'
        ram.hooks['observe'] = lambda: ram.files.update({target:{'schema':1,'vault_id':'d'*32}})
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            with self.unavailable():
                actor.run()
        self.assertIsNone(actor._copy_path_scope)
        self.assertNotIn(('read',target), ram.events)
        self.assertNotIn(('write',target), ram.events)


    def test_changes_reads_fixed_vault_with_original_access_session_and_raw_bytes(self):
        ram = self.ram()
        response = Mock(status=200)
        raw = b' { "items": [] } '
        response.read.return_value = raw
        connection = Mock()
        connection.getresponse.return_value = response
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            report = actor.run()
            report['vault']['vault_id'] = 'f'*32
            scope = actor._copy_path_scope
            before = list(ram.events)
            with patch.object(setup.http.client, 'HTTPSConnection', return_value=connection) as https:
                actual = actor._copy_path_changes(scope, cursor=1, boundary=2)
            self.assertEqual(ram.events, before)
            self.assertIs(actual, raw)
            self.assertNotIn('access_token', report)
            self.assertNotIn('refresh_token', report)
        self.assertEqual(https.call_args.args, ('owned-test.trycloudflare.com',))
        path = f"/sync/v1/vaults/{'d'*32}/changes?cursor=1&limit=500&boundary=2"
        connection.request.assert_called_once_with('GET',path,body=None,
            headers={'Accept':'application/json','Authorization':'Bearer '+'a'*43})
        response.read.assert_called_once_with(4097)
        connection.close.assert_called_once_with()

    def test_changes_refuses_wrong_scope_locations_and_expired_original_without_io(self):
        ram = self.ram()
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            scope = actor._copy_path_scope
            with patch.object(setup.http.client, 'HTTPSConnection') as https:
                for source, value, cursor, boundary in (
                    (actor, None, 0, None), (actor, tuple(list(scope)), 0, None),
                    (copy(actor), scope, 0, None), (actor, scope, False, None),
                    (actor, scope, 0, 3), (actor, scope, 2, 4),
                ):
                    with self.unavailable():
                        source._copy_path_changes(value, cursor=cursor, boundary=boundary)
                with patch.object(setup.time, 'time', return_value=1000), self.unavailable():
                    actor._copy_path_changes(scope)
                https.assert_not_called()

    def test_changes_closes_transport_after_status_limit_or_scope_revocation(self):
        for failure in ('status','limit','revoked'):
            ram = self.ram()
            response = Mock(status=307 if failure=='status' else 200)
            response.read.return_value = b'x'*4097
            connection = Mock()
            connection.getresponse.return_value = response
            with self.subTest(failure=failure), self.source(ram):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                scope = actor._copy_path_scope
                if failure=='revoked':
                    def revoked():
                        with self.unavailable():
                            actor.run()
                        return response
                    connection.getresponse.side_effect = revoked
                with patch.object(setup.http.client, 'HTTPSConnection', return_value=connection), self.unavailable():
                    actor._copy_path_changes(scope)
                if failure=='revoked':
                    self.assertIsNone(actor._copy_path_session)
                self.assertEqual(response.read.call_count, int(failure=='limit'))
                connection.close.assert_called_once_with()

    def direct_journal(self):
        samples = journal_tests.CopyPathConflictFixture()
        samples.vault, samples.device = 'd'*32, 'c'*32
        return tuple((setup.encoded(samples.intent(receipt)),
            setup.encoded({'status':200,'body':receipt}), setup.encoded(receipt))
            for receipt in samples.receipts())

    def test_original_setup_drives_final_validation_on_its_held_root(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            report = actor.run()
            report['device_id'] = 'f'*32
            report['vault']['vault_id'] = 'f'*32
            before = list(ram.events)
            with patch.object(path_tree, 'os', model.os):
                validate = path_tree.validate_path_tree_peer_journal

                def check_sealed(*args):
                    with self.assertRaises(ValueError):
                        writer.record_intent(steps[0][0])
                    return validate(*args)

                with patch.object(path_tree, 'validate_path_tree_peer_journal', side_effect=check_sealed) as verify:
                    with path_tree._copy_path_run_journal(actor, 10) as writer:
                        for intent, response, receipt in steps:
                            writer.record_intent(intent)
                            writer.record_response(response, receipt)
                        verify.assert_not_called()
                    verify.assert_called_once()
            self.assertEqual(before, ram.events)
        self.assertEqual(model.descriptors, {10:''})
        for index, (intent, response, receipt) in enumerate(steps, 1):
            folder = f'sync-copy-path-peer/copy-path-{index}'
            self.assertEqual(model.files[f'{folder}/revision-intent.json'], intent)
            self.assertEqual(model.files[f'{folder}/revision-receipt.json'], receipt)
            self.assertEqual([data for name, data in model.files.items()
                if name.startswith(f'{folder}/revision-response-')], [response])

    def test_journal_refuses_foreign_root_incomplete_setup_and_report_before_creation(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        model.add('foreign')
        model.descriptors[11] = 'foreign'
        with self.source(ram), patch.object(path_tree, 'os', model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10):
                self.fail('incomplete setup')
            report = actor.run()
            for source, fd in ((report,10),(actor,11),(copy(actor),10)):
                with self.assertRaises(ValueError), path_tree._copy_path_run_journal(source, fd):
                    self.fail('foreign source')
        model.os.mkdir.assert_not_called()
        self.assertEqual(model.descriptors, {10:'',11:'foreign'})

    def test_journal_keeps_original_partial_files_without_validating_after_writer_failure(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        with self.source(ram), patch.object(path_tree, 'os', model.os), \
                patch.object(path_tree, 'validate_path_tree_peer_journal') as validate:
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with self.assertRaises(SecretError), path_tree._copy_path_run_journal(actor, 10) as writer:
                writer.record_intent(self.direct_journal()[0][0])
                original = 'sync-copy-path-peer/copy-path-1/revision-intent.json'
                raise SecretError('private source error')
        validate.assert_not_called()
        self.assertIn(original, model.infos)
        self.assertEqual(model.descriptors, {10:''})

    def test_journal_rejects_wrong_action_and_changed_intent_without_result_write(self):
        for changed in (False, True):
            ram = self.ram()
            model = journal_tests.JournalDirectoryModel(())
            steps = self.direct_journal()
            with self.subTest(changed=changed), self.source(ram), patch.object(path_tree, 'os', model.os):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                    if not changed:
                        writer.record_intent(steps[1][0])
                    else:
                        writer.record_intent(steps[0][0])
                        filename = 'sync-copy-path-peer/copy-path-1/revision-intent.json'
                        model.files[filename] = b' '+model.files[filename][1:]
                        writer.record_response(*steps[0][1:])
            self.assertEqual(model.descriptors, {10:''})
            self.assertFalse(any('revision-response-' in name for name in model.files))

    def test_journal_persistence_failure_prevents_later_writes_and_validation(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        intent, response, receipt = self.direct_journal()[0]
        with self.source(ram), patch.object(path_tree, 'os', model.os), \
                patch.object(path_tree, 'validate_path_tree_peer_journal') as verify:
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                model.os.fsync.side_effect = OSError
                with self.assertRaises(OSError):
                    writer.record_intent(intent)
                with self.assertRaises(ValueError):
                    writer.record_response(response, receipt)
            verify.assert_not_called()
        self.assertEqual(list(model.files.values()), [intent])
        self.assertEqual(model.descriptors, {10:''})

    def recovery_frames(self):
        fixture = journal_tests.CopyPathConflictFixture()
        fixture.vault, fixture.device = 'd'*32, 'c'*32
        first, second, _ = fixture.receipts()
        return (
            setup.encoded(fixture.changes_frame([first], boundary=2)),
            setup.encoded(fixture.changes_frame([second], cursor=1, boundary=2)),
        )

    def test_recovered_result_writes_original_frames_and_index_in_lookup_order(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()
        frames = self.recovery_frames()
        with self.source(ram), patch.object(path_tree, 'os', model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            requests = list(ram.requests)
            with path_tree._copy_path_run_journal(actor, 10) as writer:
                writer.record_intent(steps[0][0])
                writer.record_response(*steps[0][1:])
                writer.record_intent(steps[1][0])
                writer.record_recovered(steps[1][2], frames)
                writer.record_intent(steps[2][0])
                writer.record_response(*steps[2][1:])
            self.assertEqual(ram.requests, requests)
        folder = 'sync-copy-path-peer/copy-path-2'
        index = json.loads(model.files[folder+'/revision-recovery-source.json'])
        intent, receipt = (json.loads(steps[1][i]) for i in (0,2))
        self.assertEqual(index['body_sha256'], intent['sha256'])
        self.assertEqual(index['operation_id'], receipt['operation_id'])
        self.assertEqual(index['sequence'], 2)
        self.assertEqual(model.files[folder+'/revision-receipt.json'], steps[1][2])
        for raw, reference in zip(frames, index['actual_lookup_frames'], strict=True):
            self.assertEqual(model.files['sync-copy-path-peer/'+reference['file']], raw)
            self.assertEqual(reference['sha256'], path_tree.sha256(raw).hexdigest())
        self.assertFalse(any(name.startswith(folder+'/revision-response-') for name in model.files))
        self.assertEqual(model.descriptors, {10:''})

    def test_missing_reversed_or_wrong_lookup_cannot_complete_an_original_intent(self):
        frames = self.recovery_frames()
        mismatched = json.loads(frames[1])
        mismatched['response']['body']['items'][0]['operation_id'] = 'e'*32
        for lookup in (frames[:1], frames[::-1], (frames[0],setup.encoded(mismatched))):
            ram = self.ram()
            model = journal_tests.JournalDirectoryModel(())
            steps = self.direct_journal()
            with self.subTest(lookup_pages=len(lookup)), self.source(ram), patch.object(path_tree, 'os', model.os):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                    writer.record_intent(steps[0][0])
                    writer.record_response(*steps[0][1:])
                    writer.record_intent(steps[1][0])
                    writer.record_recovered(steps[1][2], lookup)
            self.assertFalse(any('changes-' in name or 'recovery-source' in name for name in model.files))
            self.assertEqual(len(ram.requests), 3)

    def test_recovery_preserves_frames_and_receipt_if_exclusive_index_write_fails(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()

        def fail_index(name, flags, mode=None, *, dir_fd):
            if name=='revision-recovery-source.json' and flags & model.os.O_CREAT:
                raise OSError('index write failed')
            return model.open(name, flags, mode, dir_fd=dir_fd)

        model.os.open.side_effect = fail_index
        with self.source(ram), patch.object(path_tree, 'os', model.os), \
                patch.object(path_tree, 'validate_path_tree_peer_journal') as verify:
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                writer.record_intent(steps[0][0])
                writer.record_response(*steps[0][1:])
                writer.record_intent(steps[1][0])
                with self.assertRaises(OSError):
                    writer.record_recovered(steps[1][2], self.recovery_frames())
                with self.assertRaises(ValueError):
                    writer.record_response(*steps[1][1:])
            verify.assert_not_called()
        folder = 'sync-copy-path-peer/copy-path-2'
        self.assertEqual(model.files[folder+'/revision-receipt.json'], steps[1][2])
        self.assertNotIn(folder+'/revision-recovery-source.json', model.files)
        self.assertCountEqual([raw for name,raw in model.files.items() if '/changes-' in name],
            self.recovery_frames())
        self.assertEqual(model.descriptors, {10:''})

    def write_delete_prefix(self, writer, steps):
        for intent, response, receipt in steps[:2]:
            writer.record_intent(intent)
            writer.record_response(response, receipt)
        writer.record_intent(steps[2][0])

    def test_delete_sends_only_journaled_body_and_confirms_from_original_response(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()
        connection = Mock()
        connection.getresponse.return_value = Mock(status=200)
        raw = steps[2][2] + b' '
        connection.getresponse.return_value.read.return_value = raw
        folder = 'sync-copy-path-peer/copy-path-3'
        with self.source(ram), patch.object(path_tree, 'os', model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()

            def request(*args, **kwargs):
                self.assertEqual(model.files[folder+'/revision-intent.json'], steps[2][0])
                self.assertNotIn(folder+'/revision-receipt.json', model.files)

            connection.request.side_effect = request
            with patch.object(setup.http.client, 'HTTPSConnection', return_value=connection):
                with path_tree._copy_path_run_journal(actor, 10) as writer:
                    self.write_delete_prefix(writer, steps)
                    self.assertIs(writer.send_delete(), True)
        body = setup.encoded(json.loads(steps[2][0])['body'])
        connection.request.assert_called_once_with(
            'POST', f"/sync/v1/vaults/{'d'*32}/revisions", body=body,
            headers={'Accept':'application/json','Authorization':'Bearer '+'a'*43,
                'Content-Type':'application/json'},
        )
        connection.close.assert_called_once_with()
        self.assertEqual(model.files[folder+'/revision-receipt.json'], raw)

    def test_unknown_delete_can_only_reconcile_once_with_actual_changes_pages(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()
        rows = [json.loads(step[2]) for step in steps]
        pages = (
            setup.encoded({'items':rows[:1],'cursor':1,'boundary':3,'has_more':True}) + b' ',
            setup.encoded({'items':rows[1:],'cursor':3,'boundary':3,'has_more':False}) + b' ',
        )
        post = Mock()
        post.getresponse.side_effect = setup.http.client.RemoteDisconnected
        reads = [Mock(), Mock()]
        for request, raw in zip(reads, pages, strict=True):
            request.getresponse.return_value = Mock(status=200)
            request.getresponse.return_value.read.return_value = raw
        with self.source(ram), patch.object(path_tree, 'os', model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with patch.object(setup.http.client,'HTTPSConnection',side_effect=(post,*reads)) as https:
                with path_tree._copy_path_run_journal(actor, 10) as writer:
                    self.write_delete_prefix(writer, steps)
                    self.assertIs(writer.send_delete(), False)
                    writer.reconcile_revision()
                self.assertEqual(https.call_count, 3)
            self.assertEqual(len(ram.requests), 3)
        post.request.assert_called_once()
        for connection, expected in zip(reads, (
                'cursor=0&limit=500','cursor=1&limit=500&boundary=3'), strict=True):
            connection.request.assert_called_once()
            self.assertEqual(connection.request.call_args.args,
                ('GET',f"/sync/v1/vaults/{'d'*32}/changes?"+expected))
            connection.close.assert_called_once_with()
        restored = [raw for path,raw in model.files.items() if '/changes-' in path]
        self.assertEqual(len(restored), 2)
        for frame, raw in zip(restored, pages, strict=True):
            self.assertTrue(frame.endswith(raw+b'}}'))

    def test_unconfirmed_upload_and_unattempted_delete_cannot_use_network(self):
        steps = self.direct_journal()
        for operation in ('put', 'get'):
            ram = self.ram()
            model = journal_tests.JournalDirectoryModel(())
            with self.subTest(operation=operation), self.source(ram), patch.object(path_tree, 'os', model.os):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                with patch.object(setup.http.client, 'HTTPSConnection') as https:
                    with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                        if operation=='put':
                            writer.record_intent(steps[0][0])
                            writer.send_delete()
                        else:
                            self.write_delete_prefix(writer, steps)
                            writer.reconcile_revision()
                    https.assert_not_called()

    def test_unknown_delete_refuses_a_second_post_or_caller_supplied_result(self):
        steps = self.direct_journal()
        for repeat in ('send','receipt','recovery'):
            ram = self.ram()
            model = journal_tests.JournalDirectoryModel(())
            post = Mock()
            post.getresponse.return_value = Mock(status=503)
            with self.subTest(repeat=repeat), self.source(ram), patch.object(path_tree, 'os', model.os):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                with patch.object(setup.http.client,'HTTPSConnection',return_value=post) as https:
                    with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, 10) as writer:
                        self.write_delete_prefix(writer, steps)
                        self.assertIs(writer.send_delete(),False)
                        if repeat=='send':
                            writer.send_delete()
                        elif repeat=='receipt':
                            writer.record_response(*steps[2][1:])
                        else:
                            writer.record_recovered(steps[2][2], self.recovery_frames())
                    https.assert_called_once()
            self.assertNotIn('sync-copy-path-peer/copy-path-3/revision-receipt.json', model.files)

    def modeled_copy_path_response(self, body, *, status=200):
        connection = Mock()
        response = connection.getresponse.return_value
        response.status = status
        response.read.return_value = body
        return connection

    def test_fixed_puts_send_intended_bytes_and_require_each_original_upload_receipt(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        steps = self.direct_journal()
        calls = []
        vault = f"/sync/v1/vaults/{'d'*32}"
        for position, content in enumerate((path_tree.ORIGINAL_CONTENT, path_tree.ALTERNATE_CONTENT)):
            upload_id = f"{position+1:032x}"
            intent = json.loads(steps[position][0])['body']
            content_hash = path_tree.sha256(content).hexdigest()
            metadata = setup.encoded({'content_hash':content_hash,'size':len(content)})
            start = setup.encoded({'complete':False,'upload_id':upload_id,'offset':0}) + b' '
            chunk = setup.encoded({'offset':len(content)}) + b' '
            complete = setup.encoded({'complete':True,'content_hash':content_hash}) + b' '
            folder = f'sync-copy-path-peer/copy-path-{position+1}'
            for phase, method, route, payload, raw in (
                ('start','POST',f'{vault}/uploads',metadata,start),
                ('chunk','PUT',f'{vault}/uploads/{upload_id}?offset=0',content,chunk),
                ('complete','POST',f'{vault}/uploads/{upload_id}/complete',metadata,complete),
                (None,'POST',f'{vault}/revisions',setup.encoded(intent),steps[position][2]),
            ):
                connection = self.modeled_copy_path_response(raw)

                def check_request(*_, phase=phase, folder=folder, payload=payload, raw=complete, **__):
                    if phase is None:
                        self.assertEqual(model.files[folder+'/upload-complete-response.json'],raw)
                    else:
                        evidence = json.loads(model.files[folder+f'/upload-{phase}-intent.json'])
                        self.assertEqual(evidence['body_sha256'],path_tree.sha256(payload).hexdigest())
                        self.assertEqual(evidence['body_bytes'],len(payload))

                connection.request.side_effect = check_request
                calls.append((connection,method,route,payload))
        delete = self.modeled_copy_path_response(steps[2][2])
        delete_body = setup.encoded(json.loads(steps[2][0])['body'])
        calls.append((delete,'POST',f'{vault}/revisions',delete_body))
        with self.source(ram), patch.object(path_tree,'os',model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with patch.object(setup.http.client,'HTTPSConnection',
                    side_effect=[connection for connection,*_ in calls]) as https:
                with path_tree._copy_path_run_journal(actor,10) as writer:
                    for step in steps[:2]:
                        writer.record_intent(step[0])
                        self.assertIs(writer.send_put(),True)
                    writer.record_intent(steps[2][0])
                    self.assertIs(writer.send_delete(),True)
                self.assertEqual(https.call_count,9)
        for connection,method,route,payload in calls:
            connection.request.assert_called_once_with(method,route,body=payload,
                headers={'Accept':'application/json','Authorization':'Bearer '+'a'*43,
                    'Content-Type':'application/octet-stream' if method=='PUT' else 'application/json'})
            connection.close.assert_called_once_with()
        self.assertEqual(model.descriptors,{10:''})

    def test_put_stops_on_dedup_bad_offset_wrong_digest_or_unknown_upload(self):
        steps = self.direct_journal()
        content = path_tree.ORIGINAL_CONTENT
        upload_id = 'e'*32
        start = setup.encoded({'complete':False,'upload_id':upload_id,'offset':0})
        chunk = setup.encoded({'offset':len(content)})
        for failure, phase, original in (
            ('dedup',0,setup.encoded({'complete':True,'upload_id':None,'offset':len(content)})),
            ('offset',1,setup.encoded({'offset':True})),
            ('digest',2,setup.encoded({'complete':True,'content_hash':'f'*64})),
            ('unknown',2,None),
        ):
            ram = self.ram()
            model = journal_tests.JournalDirectoryModel(())
            responses = [self.modeled_copy_path_response(value) for value in (start,chunk)[:phase]]
            responses.append(self.modeled_copy_path_response(original,status=503 if original is None else 200))
            with self.subTest(failure=failure), self.source(ram), patch.object(path_tree,'os',model.os):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                with patch.object(setup.http.client,'HTTPSConnection',side_effect=responses) as https:
                    with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor,10) as writer:
                        writer.record_intent(steps[0][0])
                        with self.assertRaises(ValueError):
                            writer.send_put()
                        with self.assertRaises(ValueError):
                            writer.send_put()
                        with self.assertRaises(ValueError):
                            writer.reconcile_revision()
                    self.assertEqual(https.call_count,phase+1)
            folder = 'sync-copy-path-peer/copy-path-1'
            self.assertNotIn(folder+'/revision-receipt.json',model.files)
            final_name = folder+f"/upload-{('start','chunk','complete')[phase]}-response.json"
            self.assertEqual(model.files.get(final_name),original)
            self.assertEqual(model.descriptors,{10:''})

    def modeled_fixture_peer(self, model, *, unknown=False, tampered=False):
        requests, receipts = [], []
        vault, device = 'd'*32, 'c'*32

        def create_connection(*_, **__):
            connection = Mock()
            response = connection.getresponse.return_value
            response.status = 200

            def request(method, path, *, body, headers):
                requests.append((method,path))
                if method=='GET':
                    result = {'items':receipts,'cursor':len(receipts),
                        'boundary':len(receipts),'has_more':False}
                elif method=='PUT':
                    result = {'offset':len(body)}
                elif path.endswith('/revisions'):
                    intent = json.loads(body)
                    position = len(receipts)+1
                    label=f'sync-copy-path-peer/copy-path-{position}'
                    raw = model.files[label+'/revision-intent.json']
                    self.assertEqual(json.loads(raw)['body'],intent)
                    result = dict(intent, vault_id=vault, device_id=device, sequence=position)
                    result['hash'] = result.pop('content_hash')
                    receipts.append(result)
                    if unknown and position==2:
                        connection.getresponse.side_effect = setup.http.client.RemoteDisconnected
                    if tampered and position==3:
                        name = 'sync-copy-path-peer/copy-path-1/upload-complete-response.json'
                        prior = model.files[name]
                        self.assertTrue(prior.endswith(b' '))
                        model.files[name] = prior[:-1]+b'\t'
                elif path.endswith('/complete'):
                    result = {'complete':True,'content_hash':json.loads(body)['content_hash']}
                else:
                    result = {'complete':False,'upload_id':f'{len(receipts)+1:032x}','offset':0}
                response.read.return_value = setup.encoded(result)+b' '

            connection.request.side_effect = request
            return connection

        return create_connection, requests, receipts

    def test_fixture_entry_generates_ids_and_reconciles_unknown_put_without_repost(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        peer, requests, receipts = self.modeled_fixture_peer(model, unknown=True)
        with self.source(ram), patch.object(path_tree,'os',model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with patch.object(setup.http.client,'HTTPSConnection',side_effect=peer):
                self.assertIsNone(path_tree.publish_path_tree_fixture(actor,10))
        self.assertEqual(len(requests),10)
        self.assertEqual(sum(path.endswith('/revisions') for _,path in requests),3)
        self.assertEqual(sum(method=='GET' for method,_ in requests),1)
        self.assertEqual([receipt['path'] for receipt in receipts],
            [path_tree.ORIGINAL_PATH,path_tree.ALTERNATE_HEAD_PATH,path_tree.ORIGINAL_PATH])
        self.assertEqual(receipts[0]['file_id'],receipts[2]['file_id'])
        self.assertNotEqual(receipts[0]['file_id'],receipts[1]['file_id'])
        self.assertEqual(len({uuid.UUID(receipt['operation_id']) for receipt in receipts}),3)
        self.assertIn('sync-copy-path-peer/copy-path-2/revision-recovery-source.json',model.files)
        self.assertEqual(model.descriptors,{10:''})

    def test_fixture_final_read_refuses_changes_to_original_upload_bytes(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        peer, requests, receipts = self.modeled_fixture_peer(model, tampered=True)
        with self.source(ram), patch.object(path_tree,'os',model.os):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            actor.run()
            with patch.object(setup.http.client,'HTTPSConnection',side_effect=peer), \
                    self.assertRaises(ValueError):
                path_tree.publish_path_tree_fixture(actor,10)
        self.assertEqual(len(requests),9)
        self.assertEqual(len(receipts),3)
        self.assertEqual(model.descriptors,{10:''})

    @contextmanager
    def modeled_scene(self, ram, model):
        def open_directory(name, flags, *args, **kwargs):
            if name is ram.owner:
                self.assertEqual(flags, model.os.O_DIRECTORY | model.os.O_CLOEXEC | model.os.O_NOFOLLOW)
                ram.event('open-owner')
                return 10
            return model.open(name, flags, *args, **kwargs)

        with self.source(ram), patch.object(path_tree, 'owned_root', return_value=ram.owner), \
                patch.object(path_tree, 'os', model.os):
            model.os.open.side_effect = open_directory
            yield

    def test_owned_scene_keeps_seed_and_delete_separated_on_one_setup_and_root(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        peer, requests, receipts = self.modeled_fixture_peer(model)
        with self.modeled_scene(ram,model), path_tree._owned_path_tree_scene() as (prepared, writer):
            self.assertEqual(prepared['vault']['vault_id'], 'd'*32)
            self.assertEqual(requests, [])
            with patch.object(setup.http.client,'HTTPSConnection',side_effect=peer):
                first, second = writer.publish_seed()
                self.assertEqual([v['sequence'] for v in receipts], [1, 2])
                self.assertNotIn('sync-copy-path-peer/copy-path-3', model.infos)
                # A consumer can use its original receipts between the two stages.
                self.assertEqual(first['file_id'], receipts[0]['file_id'])
                second['file_id'] = 'changed downstream'
                final = writer.publish_delete()
                self.assertEqual(final['file_id'], first['file_id'])
        self.assertEqual([v['operation'] for v in receipts], ['put','put','delete'])
        self.assertLess(ram.events.index(('open-owner',)), ram.events.index(('http_open',)))
        self.assertEqual(len(ram.requests), 3)
        self.assertEqual(model.descriptors,{})
        self.assertEqual(sum(call.args==(10,) for call in model.os.close.call_args_list),1)

    def test_owned_scene_refuses_early_delete_and_closes_its_writer(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        with self.modeled_scene(ram,model):
            with self.assertRaises(ValueError), path_tree._owned_path_tree_scene() as (_, writer):
                writer.publish_delete()
            with self.assertRaises(ValueError):
                writer.publish_seed()
        self.assertEqual(len(ram.requests),3)
        self.assertEqual(model.descriptors,{})
        self.assertEqual(model.files,{})

    def test_owned_scene_rejects_a_different_opened_root_before_setup(self):
        ram = self.ram()
        model = journal_tests.JournalDirectoryModel(())
        model.infos[''].st_ino += 1
        with self.modeled_scene(ram,model), self.assertRaises(ValueError):
            with path_tree._owned_path_tree_scene():
                self.fail('different directory must never enter the scene')
        self.assertEqual(ram.requests,[])
        self.assertNotIn(ram.owner.name+'/sync-setup',ram.dirs)
        self.assertEqual(model.descriptors,{})

    def test_changed_run_directory_is_rejected_before_setup_requests(self):
        ram = self.ram()
        with self.source(ram):
            actor = setup.Setup(ram.owner, fresh_copy_path=True)
            ram.owner_info.st_ino = 2
            with self.unavailable():
                actor.run()
        self.assertEqual(ram.requests, [])
        self.assertIsNone(actor._copy_path_scope)


    @contextmanager
    def native_writer_owner(self):
        samples = journal_tests.CopyPathConflictFixture()
        response_id = uuid.UUID(int=9)
        with samples.native_journal(()) as owner_fd:
            ram = self.ram()
            ram.owner_info = os.fstat(owner_fd)
            with self.source(ram), patch.object(path_tree, 'uuid4', return_value=response_id):
                actor = setup.Setup(ram.owner, fresh_copy_path=True)
                actor.run()
                response_name = f'revision-response-{response_id.hex}.json'
                try:
                    yield actor, owner_fd, response_name
                finally:
                    self.remove_native_writer_records(owner_fd, response_name)

    def remove_native_writer_records(self, owner_fd, response_name):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        root_name = 'sync-copy-path-peer'
        try:
            root_fd = os.open(root_name, flags, dir_fd=owner_fd)
        except FileNotFoundError:
            return
        try:
            for index in range(1, 4):
                name = f'copy-path-{index}'
                try:
                    folder = os.open(name, flags, dir_fd=root_fd)
                except FileNotFoundError:
                    continue
                try:
                    for record in ('revision-intent.json', response_name, 'revision-receipt.json'):
                        try:
                            os.unlink(record, dir_fd=folder)
                        except FileNotFoundError:
                            pass
                finally:
                    os.close(folder)
                os.rmdir(name, dir_fd=root_fd)
        finally:
            os.close(root_fd)
        os.rmdir(root_name, dir_fd=owner_fd)

    def read_native_writer_record(self, folder, name, raw):
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
        fd = os.open(name, flags, dir_fd=folder)
        try:
            info = os.fstat(fd)
            self.assertTrue(stat.S_ISREG(info.st_mode))
            self.assertEqual(stat.S_IMODE(info.st_mode), 0o600)
            self.assertEqual(info.st_nlink, 1)
            self.assertEqual(os.read(fd, 4097), raw)
        finally:
            os.close(fd)

    @unittest.skipUnless(sys.platform == 'linux', 'requires native Linux directory descriptors')
    def test_native_writer_preserves_three_original_records_and_revokes_writes(self):
        steps = self.direct_journal()
        with self.native_writer_owner() as (actor, owner_fd, response_name):
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            with path_tree._copy_path_run_journal(actor, owner_fd) as writer:
                for index, (intent, response, receipt) in enumerate(steps, 1):
                    writer.record_intent(intent)
                    writer.record_response(response, receipt)
                    folder = os.open(f'copy-path-{index}', flags, dir_fd=writer._journal_fd)
                    try:
                        self.read_native_writer_record(folder, 'revision-intent.json', intent)
                        self.read_native_writer_record(folder, response_name, response)
                        self.read_native_writer_record(folder, 'revision-receipt.json', receipt)
                    finally:
                        os.close(folder)
            with self.assertRaises(ValueError):
                writer.record_intent(steps[0][0])
            with self.assertRaises(OSError):
                os.fstat(writer._journal_fd)
            self.assertTrue(stat.S_ISDIR(os.fstat(owner_fd).st_mode))

    @unittest.skipUnless(sys.platform == 'linux', 'requires native Linux directory descriptors')
    def test_native_writer_does_not_replace_a_preexisting_response(self):
        intent, response, receipt = self.direct_journal()[0]
        with self.native_writer_owner() as (actor, owner_fd, response_name):
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            with patch.object(path_tree, 'validate_path_tree_peer_journal') as verify:
                with self.assertRaises(ValueError), path_tree._copy_path_run_journal(actor, owner_fd) as writer:
                    writer.record_intent(intent)
                    folder = os.open('copy-path-1', flags, dir_fd=writer._journal_fd)
                    try:
                        existing = b'{"status":503}'
                        fd = os.open(response_name,
                            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
                        with os.fdopen(fd, 'wb') as stream:
                            stream.write(existing)
                        with self.assertRaises(FileExistsError):
                            writer.record_response(response, receipt)
                        self.read_native_writer_record(folder, response_name, existing)
                        with self.assertRaises(FileNotFoundError):
                            os.stat('revision-receipt.json', dir_fd=folder, follow_symlinks=False)
                    finally:
                        os.close(folder)
                verify.assert_not_called()
            self.assertTrue(stat.S_ISDIR(os.fstat(owner_fd).st_mode))


if __name__ == '__main__':
    unittest.main()
