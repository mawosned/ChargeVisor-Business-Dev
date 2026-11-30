import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {gzipSync} from 'node:zlib';
import {createDiagnosticInbox} from './ocpp-diagnostics.mjs';
const tenantId='11111111-1111-1111-1111-111111111111',pointId='22222222-2222-2222-2222-222222222222';
const station={identity:'synthetic-lumina',tenant_id:tenantId,station_id:'33333333-3333-3333-3333-333333333333'};
const origin='https://diagnostics.example.test',superadmin={role:'superadmin'},admin={role:'admin'};
const data=gzipSync('synthetic test diagnostic data; no real customer data');
function request(method,body,headers={}){
  const r=Readable.from(body==null?[]:[Buffer.isBuffer(body)?Buffer.from(body):Buffer.from(JSON.stringify(body))]);
  r.method=method;r.headers=headers;return r;
}
function response(){
  return {headersSent:false,destroyed:false,writeHead(code,headers){this.code=code;this.headers=headers;this.headersSent=true;},
    end(body,done){this.body=Buffer.isBuffer(body)?Buffer.from(body):body;done?.();},json(){return JSON.parse(this.body);}};
}
async function handle(inbox,method,actor,{body,query='',headers={}}={}){
  const res=response();await inbox.handle(request(method,body,{origin,'content-type':'application/json',...headers}),res,actor,new URLSearchParams(query));return res;
}
async function upload(inbox,path,body,method='PUT',headers={}){
  const res=response();await inbox.upload(request(method,body,headers),res,path);return res;
}
function setup({url=origin,valid=true,fileExpected=true}={}){
  let location,calls=0,time=Date.now(),status=null;
  const pool={async query(sql,params){if(sql.includes('DiagnosticsStatusNotification')){assert.deepEqual(params.slice(0,2),[tenantId,station.identity]);assert.ok(Date.parse(params[2])<=time);return {rows:status?[{status}]:[]};}assert.deepEqual(params,[pointId,tenantId]);assert.match(sql,/NOT s.is_simulator/);return {rows:valid?[station]:[]};}};
  const bridge={async requestDiagnostics(s,l){assert.deepEqual(s,station);location=l;calls++;return {code:200,fileExpected};}};
  const inbox=createDiagnosticInbox({pool,bridge,origin:url,clock:()=>time});
  return {inbox,get location(){return location;},get calls(){return calls;},advance(ms){time+=ms;},setStatus(value){status=value;}};
}
test('scoped HTTPS diagnostic request, single-use upload, tenant-bound authenticated download and expiry',async t=>{
  const ctx=setup();t.after(()=>ctx.inbox.close());
  const body={tenantId,pointId};
  assert.equal((await handle(ctx.inbox,'POST',admin,{body})).code,403);
  assert.equal((await handle(ctx.inbox,'POST',superadmin,{body,headers:{origin:'https://evil.example'}})).code,403);
  assert.equal((await handle(ctx.inbox,'POST',superadmin,{body,headers:{'x-cv-preview-user':pointId}})).code,403);
  assert.equal(ctx.calls,0);
  const started=await handle(ctx.inbox,'POST',superadmin,{body:{...body,location:'https://evil.example'}});
  assert.equal(started.code,200);
  const job=started.json();
  assert.equal(job.state,'awaiting_upload');assert.equal(ctx.calls,1);
  assert.match(ctx.location,/^https:\/\/diagnostics\.example\.test\/api\/ocpp\/diagnostic-upload\/[a-f0-9]{64}\/$/);
  assert.ok(!started.body.includes(ctx.location));
  assert.equal((await handle(ctx.inbox,'POST',superadmin,{body})).json().id,job.id);
  assert.equal(ctx.calls,1);
  const path=new URL(ctx.location).pathname;
  const query=new URLSearchParams({tenantId,id:job.id}).toString();
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query:query+'&download=1'})).code,409);
  assert.equal((await upload(ctx.inbox,path.replace(/[a-f0-9]{64}/,'0'.repeat(64)),data)).code,404);
  assert.equal((await upload(ctx.inbox,path,data,'GET')).code,404);
  assert.equal((await upload(ctx.inbox,path,data,'PUT',{'content-length':String(8*1024*1024+1)})).code,413);
  assert.equal((await upload(ctx.inbox,path,Buffer.from('bad archive'))).code,415);
  assert.equal((await upload(ctx.inbox,path+'synthetic.tar.gz',data,'POST')).code,201);
  assert.equal((await upload(ctx.inbox,path,data)).code,404);
  assert.equal((await handle(ctx.inbox,'GET',admin,{query:query+'&download=1'})).code,403);
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query:query.replace(tenantId,pointId)+'&download=1'})).code,404);
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query})).json().state,'received');
  const downloaded=await handle(ctx.inbox,'GET',superadmin,{query:query+'&download=1'});
  assert.equal(downloaded.code,200);assert.deepEqual(downloaded.body,data);
  assert.equal(downloaded.headers['Cache-Control'],'no-store');
  assert.match(downloaded.headers['Content-Disposition'],/attachment/);
  ctx.advance(15*60*1000+1);
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query})).code,404);
});
test('HTTPS required; missing station or empty OCPP fileName fail closed',async t=>{
  for(const [options,code] of [[{url:'http://diagnostics.example.test'},403],[{valid:false},404]]){
    const ctx=setup(options);t.after(()=>ctx.inbox.close());
    assert.equal((await handle(ctx.inbox,'POST',superadmin,{body:{tenantId,pointId}})).code,code);
    assert.equal(ctx.calls,0);
  }
  const ctx=setup({fileExpected:false});t.after(()=>ctx.inbox.close());
  const res=await handle(ctx.inbox,'POST',superadmin,{body:{tenantId,pointId}});
  assert.equal(res.json().state,'failed');
  assert.equal((await upload(ctx.inbox,new URL(ctx.location).pathname,data)).code,404);
});

test('actual OCPP status is visible; Uploaded alone is never archive receipt; UploadFailed revokes upload token',async t=>{
  const ctx=setup();t.after(()=>ctx.inbox.close());
  const started=await handle(ctx.inbox,'POST',superadmin,{body:{tenantId,pointId}});
  const job=started.json(),query=new URLSearchParams({tenantId,id:job.id}).toString();
  ctx.setStatus('Uploading');
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query})).json().state,'uploading');
  ctx.setStatus('Uploaded');
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query})).json().state,'reported_uploaded');
  assert.equal((await handle(ctx.inbox,'GET',superadmin,{query:query+'&download=1'})).code,409);
  ctx.setStatus('UploadFailed');
  const failed=(await handle(ctx.inbox,'GET',superadmin,{query})).json();
  assert.equal(failed.state,'failed');assert.match(failed.error,/UploadFailed/);
  assert.equal(failed.chargerStatus,'UploadFailed');
  assert.equal((await upload(ctx.inbox,new URL(ctx.location).pathname,data)).code,404);
});
test('receiver errors are shown without exposing tokens or paths',async t=>{
  const ctx=setup();t.after(()=>ctx.inbox.close());
  const job=(await handle(ctx.inbox,'POST',superadmin,{body:{tenantId,pointId}})).json();
  assert.equal((await upload(ctx.inbox,new URL(ctx.location).pathname,Buffer.from('bad archive'))).code,415);
  const query=new URLSearchParams({tenantId,id:job.id}).toString();
  const status=(await handle(ctx.inbox,'GET',superadmin,{query})).json();
  assert.match(status.receiverError,/kein gzip/);assert.equal(status.state,'awaiting_upload');
  assert.ok(!JSON.stringify(status).includes(ctx.location));
});
