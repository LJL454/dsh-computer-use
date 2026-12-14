import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { claimInstance, releaseInstance } from '../internal/instance-registry.mjs';
import { createHostAuthority, isHostAttestation } from '../internal/host-authority.mjs';
import { createSchemaVisibility } from '../internal/schema-visibility.mjs';
import { satisfies } from '../internal/preflight.mjs';

test('desktop range stays bounded and matches optional peers', () => {
  const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const range = p.engines.dsh;
  assert.equal(p.dsh.compatibility.dsh, range);
  for (const name of ['dsh-tools', 'dsh-scope']) assert.equal(p.peerDependencies['@deepseek-ai/' + name], range);
  for (const v of ['0.2.1-rc.2', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0', '0.3.1']) assert.equal(satisfies(v, range), true);
  for (const v of ['0.2.1-rc.1', '0.3.0-beta.1', '0.4.0-rc.1', '1.0.0']) assert.equal(satisfies(v, range), false);
});

function strictContext(properties) {
  return new Proxy(properties, { get(target, key) {
    if (typeof key === 'string' && !(key in target)) throw Error('service not injected: ' + key);
    return target[key];
  } });
}
test('Cordis root is shared across contexts, isolated by host, and released on unload', () => {
  const root = {};
  const claim = host => claimInstance({ctx: strictContext({[Symbol.for('cordis.root')]: host}), packageName: 'cu'});
  const first = claim(root);
  assert.equal(first.ok, true);
  assert.equal(claim(root).ok, false);
  assert.equal(claim({}).ok, true);
  assert.equal(releaseInstance(first.registry, first.record), true);
  assert.equal(claim(root).ok, true);
});

function peer(id) {
  const controller = new AbortController();
  return { id, principal: {kind:'owner'}, interactions:'answer', signal:controller.signal, abort:()=>controller.abort() };
}
function fixture() {
  const desktop = peer('desktop'), browser = peer('old'), operator = peer('operator');
  const req = {headers:{host:'localhost', cookie:'dsh-desktop-session=fixture'}};
  const host = {browserPeer:browser, admit({headers}) {
    if (headers.origin === 'https://invalid.example') return {rejection:403};
    if (headers.cookie === 'old') return {peer:browser};
    if (headers.cookie === 'api' || headers.authorization) return {peer:operator};
    return headers.cookie === 'dsh-desktop-session=fixture' ? {peer:desktop} : {rejection:401};
  }};
  return {desktop,browser,operator,req,host,auth:createHostAuthority({connection:()=>host})};
}
test('desktop attestation and single-use review expire with the admitted Peer', () => {
  const {auth,desktop,req} = fixture();
  const proof = auth.admit(req, desktop);
  assert.ok(isHostAttestation(proof));
  assert.equal(proof.via,'host-desktop-peer');
  assert.ok(!JSON.stringify(proof).includes('fixture'));
  const binding = {sessionId:'a', action:'demo'};
  const {nonce} = auth.challenge(req, binding);
  assert.ok(auth.verifyReceipt(auth.decide(req,nonce,binding),binding));
  assert.throws(()=>auth.decide(req,nonce,binding), {code:'APPROVAL_REVIEW_REQUIRED'});
  desktop.abort();
  assert.throws(()=>auth.provenance(req), {code:'HOST_OWNER_REQUIRED'});
  assert.throws(()=>auth.admit(req,desktop), {code:'HOST_OWNER_REQUIRED'});
});
test('API owner/answer, wrong Peer, mixed credentials, missing admission and foreign Origin fail closed', () => {
  const {auth,desktop,operator,req} = fixture();
  for (const [request, admitted] of [
    [{headers:{cookie:'api'}}, operator], [req, operator], [req, undefined],
    [{headers:{cookie:'dsh-desktop-session=fake', authorization:'api'}},operator],
    [{headers:{...req.headers, cookie:req.headers.cookie+'; other=api'}},operator],
    [{headers:{...req.headers,origin:'https://invalid.example'}},desktop],
    [{headers:{},body:{peer:desktop}},desktop],
  ]) assert.throws(()=>auth.admit(request, admitted), {code:'HOST_OWNER_REQUIRED'});
  desktop.interactions='none';
  assert.throws(()=>auth.admit(req,desktop), {code:'HOST_OWNER_REQUIRED'});
  desktop.interactions='answer';
  desktop.principal.kind='guest';
  assert.throws(()=>auth.admit(req,desktop), {code:'HOST_OWNER_REQUIRED'});
});
test('legacy admission stays bound to the original browser owner', () => {
  const {auth,host} = fixture(), req={headers:{cookie:'old'}};
  assert.equal(auth.admit(req).via, 'host-browser-peer');
  host.browserPeer=peer('new');
  assert.throws(()=>auth.provenance(req), {code:'HOST_OWNER_REQUIRED'});
});
test('PTC only lists run_code, but the session mask controls its registered bindings', () => {
  let enabled=false, hidden=[];
  const scope={};
  const tools = {
    get(name) { return name==='run_code' ? {} : undefined; },
    registered(name,key) { return key===scope && name==='computer_windows' && !hidden.includes(name) ? {} : undefined; },
    restrict({deny}) { hidden=deny; return ()=>{hidden=[];}; },
  };
  const agent = {session:{id:'a'},ctx:strictContext({get: key=>key==='tools' ? tools : undefined})};
  const vis=createSchemaVisibility({enabled:true,isEnabled:()=>enabled,scopeOf:()=>scope});
  vis.remember(agent);
  assert.deepEqual(hidden,['computer_windows']);
  enabled=true; vis.activate('a');
  assert.deepEqual(hidden,[]);
  enabled=false; vis.deactivate('a');
  assert.deepEqual(hidden,['computer_windows']);
  vis.forget(agent);
  assert.deepEqual(hidden,[]);
});
