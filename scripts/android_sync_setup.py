"""Private real-API setup for the exclusive hosted Sync fixture.

This is an independent setup actor, never desktop/Android product evidence.
Opaque sessions and original responses remain in the private owner directory.
Login and vault-create each send at most once; unknown create reconciles by the
original unique name through the real vault-list API, never a fabricated ID API.
"""
import argparse
import hashlib
import http.client
import json
from pathlib import Path
import re
import ssl
import stat
import time
import uuid
from urllib.parse import urlsplit
from weakref import ref
import android_auth_fixture as original
from android_sync_fixture import control_root, freeze_target, observe_provider


def encoded(value):return json.dumps(value,ensure_ascii=False,separators=(',',':')).encode('utf-8')


_FRESH_ERROR = 'OWNED_SYNC_FRESH_QUOTA32_SETUP_UNAVAILABLE'
_COPY_PATH_ERROR = 'OWNED_SYNC_FRESH_COPY_PATH_SETUP_UNAVAILABLE'


def _copy_path_changes_route(vault_id, cursor, boundary):
    path = f'/sync/v1/vaults/{vault_id}/changes?cursor={cursor}&limit=500'
    if boundary is not None:
        path += f'&boundary={boundary}'
    return path


class Setup:
    def __init__(self,owner,*,fresh_quota32=False,fresh_copy_path=False):
        self._fresh_copy_path=fresh_copy_path is True
        self._fresh_state='NEW'
        self._fresh_seen=set()
        self._copy_path_scope=None
        self._copy_path_session=None
        if (type(fresh_quota32) is not bool or type(fresh_copy_path) is not bool
                or fresh_quota32 and fresh_copy_path):
            self._fresh_fail()
        self._fresh=fresh_quota32 or fresh_copy_path
        try:self._initialize(owner)
        except BaseException:
            if self._fresh:self._fresh_fail()
            raise

    def _fresh_fail(self):
        self._fresh_state='FAILED'
        self._copy_path_scope=None
        self._copy_path_session=None
        raise RuntimeError(_COPY_PATH_ERROR if self._fresh_copy_path else _FRESH_ERROR) from None

    def _fresh_need(self,value):
        if not value:self._fresh_fail()

    def _fresh_enter(self,kind):
        if not self._fresh:return
        self._fresh_need(self._fresh_state=='RUNNING')
        if kind in ('session','vault'):
            self._fresh_need(kind not in self._fresh_seen)
            self._fresh_seen.add(kind)

    def _fresh_absent(self,path):
        self._fresh_need(not self._step(path.exists) and not self._step(path.is_symlink))

    def _step(self,function,*args,**kwargs):
        if self._fresh:self._fresh_need(self._fresh_state=='RUNNING')
        value=function(*args,**kwargs)
        if self._fresh:self._fresh_need(self._fresh_state=='RUNNING')
        return value

    def _copy_path_owner_identity(self):
        info=self.owner.stat(follow_symlinks=False)
        self._fresh_need(stat.S_ISDIR(info.st_mode) and info.st_ino>0 and info.st_nlink>0)
        return info.st_dev,info.st_ino

    def _initialize(self,owner):
        original.require(owner.resolve()==original.owned_root(),'OWNED_SYNC_SETUP_ROOT_INVALID')
        if self._fresh_copy_path:
            self.owner=owner
            self._copy_path_owner=self._copy_path_owner_identity()
        config=original.fixed_service(owner)
        state=original.read_json(owner/'owner-state.json')
        device=original.read_json(owner/'device-private.json')
        endpoint=state.get('endpoint','')
        original.require(state.get('source')==original.SERVICE_SHA and state.get('result')=='ready'
            and state.get('fixture') in ('sync','sync-expiration','sync-quota','signed-release-quota32') and re.fullmatch(r'https://[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com',endpoint)
            and device=={'endpoint':endpoint,'accounts':config['accounts']},'OWNED_SYNC_SETUP_SCOPE_INVALID')
        if self._fresh:
            expected='sync' if self._fresh_copy_path else 'signed-release-quota32'
            self._fresh_need(state.get('fixture')==expected)
        if self._fresh_copy_path:
            run=state.get('owner')
            self._fresh_need(type(run) is str
                and re.fullmatch(r'[1-9][0-9]{0,17}-[1-9][0-9]{0,5}-[a-f0-9]{24}',run)
                and owner.name=='owned-auth-'+run.rsplit('-',1)[0]
                and owner.resolve()==owner and not owner.is_symlink())
            self._copy_path_run=run
            self._copy_path_origin=ref(self)
        if state.get('fixture') == 'signed-release-quota32':
            from android_release_sync_quota_fixture import require_prepare_proof
            require_prepare_proof(owner, state=state, config=config)
        self.owner,self.endpoint=owner,endpoint
        if self._fresh_copy_path:
            self._fresh_need(self._copy_path_owner_identity()==self._copy_path_owner)
        self.account=config['accounts'][0]
        original.require(re.fullmatch(r'android-owned-a-[0-9a-f]{12}',self.account['username'])
            and 40<=len(self.account['password'])<=100,'OWNED_SYNC_SETUP_SCOPE_INVALID')
        self.root=owner/'sync-setup'
        original.require(not self.root.is_symlink(),'OWNED_SYNC_SETUP_ROOT_INVALID')
        self.root.mkdir(mode=0o700,exist_ok=not self._fresh)

    def request(self,method,path,body=None,token=None):
        """No redirects, generic endpoints, raw provider errors or POST retries."""
        self._fresh_enter('request')
        allowed=(method,path) in {('POST','/sync/v1/auth/sessions'),('POST','/sync/v1/vaults'),('GET','/sync/v1/vaults')}
        original.require(allowed,'OWNED_SYNC_SETUP_ROUTE_INVALID')
        endpoint=urlsplit(self.endpoint)
        payload=None if body is None else encoded(body)
        original.require(payload is None or len(payload)<=4096,'OWNED_SYNC_SETUP_BODY_INVALID')
        headers={'Accept':'application/json'}
        if payload is not None:headers['Content-Type']='application/json'
        if token is not None:
            original.require(isinstance(token,str) and re.fullmatch(r'[A-Za-z0-9_-]{32,256}',token),'OWNED_SYNC_SETUP_SESSION_INVALID')
            headers['Authorization']='Bearer '+token
        connection=self._step(http.client.HTTPSConnection,endpoint.hostname,timeout=25,context=ssl.create_default_context())
        try:
            self._step(connection.request,method,path,body=payload,headers=headers)
            response=self._step(connection.getresponse);raw=self._step(response.read,65537)
            original.require(len(raw)<=65536,'OWNED_SYNC_SETUP_RESPONSE_INVALID')
            value=json.loads(raw)
            original.require(isinstance(value,dict),'OWNED_SYNC_SETUP_RESPONSE_INVALID')
            return {'status':response.status,'received_at':int(time.time()),'body':value}
        finally:connection.close()

    def intent(self,kind,body):
        self._fresh_enter('intent')
        original.require(kind in ('login','vault'),'OWNED_SYNC_SETUP_ROUTE_INVALID')
        path=self.root/(kind+'-intent.json')
        if self._fresh:self._fresh_absent(path)
        if not self._fresh and path.exists():
            value=original.read_json(path)
            original.require(value['kind']==kind and value['body_sha256']==hashlib.sha256(encoded(body)).hexdigest(),
                'OWNED_SYNC_SETUP_ORIGINAL_CHANGED')
            return value,False
        value={'kind':kind,'operation_id':str(uuid.uuid4()),'body_sha256':hashlib.sha256(encoded(body)).hexdigest(),
            'body':body,'server_operation_id_available':False}
        self._step(original.atomic_json,path,value,exclusive=True)
        return value,True

    def session(self):
        self._fresh_enter('session')
        intent_path=self.root/'login-intent.json'
        if self._fresh:
            for name in ('login-intent.json','login-response.private.json'):
                self._fresh_absent(self.root/name)
        if not self._fresh and intent_path.exists():
            intent=original.read_json(intent_path)
            body=intent['body']
            original.require(body.get('username')==self.account['username'] and body.get('password')==self.account['password']
                and re.fullmatch(r'Owned setup [0-9a-f]{32}',body.get('device_name','')),'OWNED_SYNC_SETUP_ORIGINAL_CHANGED')
        else:
            body={'username':self.account['username'],'password':self.account['password'],
                'device_name':'Owned setup '+uuid.uuid4().hex}
        intent,fresh=self.intent('login',body)
        response_path=self.root/'login-response.private.json'
        if self._fresh:self._fresh_absent(response_path)
        response=None
        if self._fresh or not response_path.exists():
            original.require(fresh,'OWNED_SYNC_SETUP_LOGIN_UNKNOWN')
            response=self._step(self.request,'POST','/sync/v1/auth/sessions',body)
            self._step(original.atomic_json,response_path,response,exclusive=True)
        stored=self._step(original.read_json,response_path)
        if self._fresh_copy_path:
            self._fresh_need(response is not None and stored==response and type(response['status']) is int
                and type(response['body']['expires_in']) is int)
        else:
            response=stored
        original.require(response['status']==200,'OWNED_SYNC_SETUP_HTTP_REJECTED')
        value=response['body']
        original.require(set(value)=={'access_token','refresh_token','expires_in','device_id','must_change_credentials'}
            and all(isinstance(value[key],str) and re.fullmatch(r'[A-Za-z0-9_-]{32,256}',value[key]) for key in ('access_token','refresh_token'))
            and re.fullmatch(r'[0-9a-f]{32}',value['device_id']) and value['expires_in']==900
            and value['must_change_credentials'] is False and type(response['received_at']) is int
            and response['received_at']+value['expires_in']>time.time(),'OWNED_SYNC_SETUP_SESSION_INVALID')
        if self._fresh_copy_path:
            self._copy_path_session=(self.endpoint,value['device_id'],value['access_token'],
                response['received_at']+value['expires_in'])
        return value

    def _copy_path_changes(self,scope,*,cursor=0,boundary=None):
        """Read one fixed changes page using only the verified original session."""
        original.require(type(cursor) is int and (
            cursor==0 and boundary is None or type(boundary) is int and 0<cursor<boundary<=3
        ),_COPY_PATH_ERROR)
        self._check_copy_path_session(scope, self._copy_path_session)
        route = _copy_path_changes_route(scope[1], cursor, boundary)
        return self._copy_path_exchange(scope, route)

    def _copy_path_send_revision(self, scope, payload):
        self._check_copy_path_session(scope, self._copy_path_session)
        original.require(type(payload) is bytes and 0 < len(payload) <= 4096, _COPY_PATH_ERROR)
        return self._copy_path_exchange(scope, f'/sync/v1/vaults/{scope[1]}/revisions', payload)

    def _copy_path_upload(self, scope, phase, payload, *, upload_id=None):
        self._check_copy_path_session(scope, self._copy_path_session)
        original.require(type(payload) is bytes and 0 < len(payload) <= 4096, _COPY_PATH_ERROR)
        path = f'/sync/v1/vaults/{scope[1]}/uploads'
        if phase == 'start':
            original.require(upload_id is None, _COPY_PATH_ERROR)
            return self._copy_path_exchange(scope, path, payload)
        original.require(type(upload_id) is str and re.fullmatch(r'[0-9a-f]{32}', upload_id),
            _COPY_PATH_ERROR)
        if phase == 'chunk':
            return self._copy_path_exchange(scope, f'{path}/{upload_id}?offset=0', payload,
                binary=True)
        original.require(phase == 'complete', _COPY_PATH_ERROR)
        return self._copy_path_exchange(scope, f'{path}/{upload_id}/complete', payload)

    def _check_copy_path_session(self, scope, active):
        original.require(type(self) is Setup and self._fresh_copy_path and self._fresh_state=='DONE'
            and scope is not None and self._copy_path_scope is scope and self._copy_path_origin() is self
            and active is not None and self._copy_path_session is active
            and active[:2]==(self.endpoint,scope[2]) and time.time()<active[3],_COPY_PATH_ERROR)

    def _copy_path_exchange(self, scope, path, payload=None, *, binary=False):
        active = self._copy_path_session
        sending = payload is not None

        def check_scope():
            self._check_copy_path_session(scope, active)

        check_scope()
        endpoint, _, token, _ = active
        headers = {'Accept':'application/json', 'Authorization':'Bearer '+token}
        if sending:
            headers['Content-Type'] = 'application/octet-stream' if binary else 'application/json'
        method = 'PUT' if binary else ('POST' if sending else 'GET')
        try:
            connection = http.client.HTTPSConnection(urlsplit(endpoint).hostname, timeout=25,
                context=ssl.create_default_context())
            try:
                check_scope()
                try:
                    connection.request(method, path, body=payload, headers=headers)
                    check_scope()
                    response = connection.getresponse()
                    check_scope()
                    status = response.status
                    if sending and type(status) is int and 500 <= status <= 599:
                        raw = None
                    else:
                        original.require(type(status) is int and status == 200, _COPY_PATH_ERROR)
                        raw = response.read(4097)
                        check_scope()
                        original.require(type(raw) is bytes and 0 < len(raw) <= 4096, _COPY_PATH_ERROR)
                except (OSError, http.client.HTTPException):
                    if not sending:
                        raise
                    raw = None
            finally:
                connection.close()
        except (OSError, http.client.HTTPException):
            raise RuntimeError(_COPY_PATH_ERROR) from None
        check_scope()
        return raw

    def vault(self,session):
        self._fresh_enter('vault')
        path=self.root/'vault-intent.json'
        if self._fresh:
            for name in ('vault-intent.json','vault-receipt.json','vault-response.private.json'):
                self._fresh_absent(self.root/name)
        body=original.read_json(path)['body'] if not self._fresh and path.exists() else {'name':'Owned Android Sync '+uuid.uuid4().hex}
        original.require(set(body)=={'name'} and re.fullmatch(r'Owned Android Sync [0-9a-f]{32}',body['name']),
            'OWNED_SYNC_SETUP_ORIGINAL_CHANGED')
        intent,fresh=self.intent('vault',body)
        receipt_path=self.root/'vault-receipt.json'
        if not self._fresh and receipt_path.exists():
            receipt=original.read_json(receipt_path)
            original.require(receipt['operation_id']==intent['operation_id'] and receipt['name']==body['name']
                and re.fullmatch(r'[0-9a-f]{32}',receipt['vault_id']),'OWNED_SYNC_SETUP_ORIGINAL_CHANGED')
            return receipt
        response_path=self.root/'vault-response.private.json'
        if not self._fresh and response_path.exists():
            response=original.read_json(response_path)
            original.require(response['status']==200,'OWNED_SYNC_SETUP_HTTP_REJECTED')
            value=response['body'];delivery='original_response_received'
        else:
            response=self._step(self.request,'GET','/sync/v1/vaults',token=session['access_token'])
            original.require(response['status']==200,'OWNED_SYNC_SETUP_HTTP_REJECTED')
            listed=response['body']
            original.require(set(listed)=={'items'} and isinstance(listed['items'],list) and len(listed['items'])<=512,
                'OWNED_SYNC_SETUP_RESPONSE_INVALID')
            matches=[item for item in listed['items'] if item.get('name')==body['name']]
            original.require(len(matches)<=1,'OWNED_SYNC_SETUP_VAULT_AMBIGUOUS')
            if matches:
                if self._fresh:self._fresh_fail()
                value={'vault_id':matches[0]['id'],'name':matches[0]['name']};delivery='reconciled_by_original_name_GET'
            else:
                original.require(fresh,'OWNED_SYNC_SETUP_VAULT_UNKNOWN')
                response=self._step(self.request,'POST','/sync/v1/vaults',body,session['access_token'])
                self._step(original.atomic_json,response_path,response,exclusive=True)
                original.require(response['status']==200,'OWNED_SYNC_SETUP_HTTP_REJECTED')
                value=response['body'];delivery='original_response_received'
        original.require(set(value)=={'vault_id','name'} and re.fullmatch(r'[0-9a-f]{32}',value['vault_id'])
            and value['name']==body['name'],'OWNED_SYNC_SETUP_RESPONSE_INVALID')
        receipt={'operation_id':intent['operation_id'],'vault_id':value['vault_id'],'name':value['name'],
            'delivery':delivery,'server_operation_id_available':False}
        self._step(original.atomic_json,receipt_path,receipt,exclusive=True)
        return receipt

    def run(self):
        """Fresh mode is a concrete one-shot Setup call, not runtime admission.

        The source-owning factory must own this exact instance and original
        GUI/history lineage. A returned dict or this option cannot attest it.
        Directory replacement/private-fd and host-child lifetime gates remain
        separate; no immutable-file or Android/Native acceptance is implied.
        """
        if not self._fresh:return self._run()
        self._fresh_need(self._fresh_state=='NEW')
        self._fresh_state='RUNNING'
        try:
            self._fresh_need(self._step(self.root.is_dir) is True)
            self._fresh_need(self._step(self.root.is_symlink) is False)
            self._fresh_need(self._step(lambda:next(self.root.iterdir(),None)) is None)
            if self._fresh_copy_path:
                self._fresh_need(self._step(self._copy_path_owner_identity)==self._copy_path_owner)
                state=self._step(original.read_json,self.owner/'owner-state.json')
                self._fresh_need(all(state.get(key)==value for key, value in {
                    'source':original.SERVICE_SHA, 'result':'ready', 'fixture':'sync',
                    'endpoint':self.endpoint, 'owner':self._copy_path_run}.items()))
                control=self._step(control_root,self.owner)
                self._fresh_absent(control/'target.json')
                current=self._step(original.read_json,control/'control.json')
                self._fresh_need(current=={'revision':0,'operation_id':None,'mode':'normal'}
                    and type(current['revision']) is int)
            value=self._run()
            self._fresh_need(self._fresh_state=='RUNNING')
            self._fresh_state='DONE'
            return value
        except BaseException:self._fresh_fail()

    def _run(self):
        session=self._step(self.session);vault=self._step(self.vault,session)
        observation=self._step(observe_provider,self.owner,vault['vault_id'])
        if self._fresh_copy_path:
            observed=observation['vault']
            rows=observation['rows']
            self._fresh_need(vault['delivery']=='original_response_received'
                and observed['id']==vault['vault_id'] and observed['name']==vault['name']
                and all(type(observed[key]) is int and observed[key]==0 for key in ('sequence','used'))
                and all(type(rows[key]) is list and not rows[key]
                        for key in ('revisions','files','objects','uploads','device_progress')))
            target=self._step(freeze_target,self.owner,vault['vault_id'],fresh=True)
            self._fresh_need(type(target) is dict and target.keys()=={'schema','vault_id'}
                and type(target['schema']) is int and target['schema']==1 and target['vault_id']==vault['vault_id'])
            self._fresh_need(self._step(self._copy_path_owner_identity)==self._copy_path_owner)
            self._copy_path_scope=(self._copy_path_run,vault['vault_id'],session['device_id'],vault['operation_id'])
        else:
            self._step(freeze_target,self.owner,vault['vault_id'])
        return {'source':original.SERVICE_SHA,'kind':'independent_setup_actor_only','vault':vault,
            'device_id':session['device_id'],'real_API_setup':True,'desktop_or_Android_verified':False,
            'provider':observation,'credentials_or_session_in_artifacts':False}


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.parse_args()
    owner=original.owned_root();print(json.dumps(Setup(owner).run()))


if __name__=='__main__':
    try:main()
    except Exception as error:
        print('OWNED_SYNC_SETUP_FAILED_'+type(error).__name__,file=__import__('sys').stderr)
        raise SystemExit(1)
