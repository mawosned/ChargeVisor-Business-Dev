// Disposable test of the live server, SQL reservations and the actual OCPP bridge.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import {WebSocket} from 'ws';
import {profileId} from '../backend/load-management-policy.mjs';

const origin = new URL(process.env.CV_PUBLIC_URL);
const db = new URL(process.env.CV_DATABASE_URL);
const local = new Set(['127.0.0.1', 'localhost', '[::1]']);
assert(local.has(origin.hostname) && local.has(db.hostname) && /^\/chargevisor_ci(?:_[a-z0-9_]+)?$/.test(db.pathname));
const pool = new Pool({connectionString: db.href});
const sockets = [];
let superadmin;

async function request(path, {cookie = superadmin, body, status = 200, headers = {}, method = body ? 'POST' : 'GET'} = {}) {
  const res = await fetch(new URL(path, origin), {
    method, headers: {Origin: origin.origin, ...(cookie ? {Cookie: cookie} : {}),
      ...(body ? {'Content-Type':'application/json'} : {}), ...headers},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(18000)
  });
  const data = await res.json();
  assert.equal(res.status, status, path + ' ' + (data.error || ''));
  return {data, cookie: res.headers.get('set-cookie')?.split(';')[0]};
}
const post = async (path, body, status = 201) => (await request(path, {body, status})).data;
const timestamp = () => new Date().toISOString();

async function connect(credentials, count) {
  const url = new URL('/ocpp/' + credentials.identity, origin);
  url.protocol = 'ws:';
  const socket = new WebSocket(url, 'ocpp1.6', {auth: credentials.identity + ':' + credentials.password});
  sockets.push(socket);
  const station = {socket, identity:credentials.identity, commands:[], cap:null, rejectZero:false, rejectComposite:false,
    number:count, rateUnits:'Current', maxStack:'2', compositeRate:'A'};
  const pending = new Map();
  socket.on('message', buffer => {
    const [type, id, action, payload] = JSON.parse(buffer);
    if (type !== 2) {
      pending.get(id)?.([type, action]);
      return;
    }
    station.commands.push({action, payload});
    let response = {status:'Accepted'};
    if (action === 'GetConfiguration') {
      const values = {
        SupportedFeatureProfiles:'Core,SmartCharging',
        ChargingScheduleAllowedChargingRateUnit:station.rateUnits,
        ChargeProfileMaxStackLevel:station.maxStack,
        ChargingScheduleMaxPeriods:'8',
        NumberOfConnectors:String(station.number)
      };
      response = {configurationKey:payload.key
        .filter(key => (key!=='NumberOfConnectors'||station.number!==null) && values[key]!==null)
        .map(key => ({key,readonly:true,value:values[key]}))};
    }
    if (action === 'SetChargingProfile' && payload.connectorId === 0) {
      const profile = payload.csChargingProfiles;
      assert.equal(profile.chargingProfilePurpose, 'ChargePointMaxProfile');
      assert.equal(profile.chargingProfileId, profileId);
      assert(profile.stackLevel <= Number(station.maxStack));
      const first = profile.chargingSchedule.chargingSchedulePeriod[0];
      if (station.rejectZero && first.limit === 0) response = {status:'Rejected'};
      else station.cap = profile.chargingSchedule;
    }
    if (action === 'GetCompositeSchedule') {
      const [first, fallback] = station.cap?.chargingSchedulePeriod || [{limit:32}];
      const actualStart = Date.parse(station.cap?.startSchedule) || Date.now();
      const timeLeft = fallback ? Math.max(0, Math.ceil((actualStart + fallback.startPeriod*1000-Date.now())/1000)) : null;
      const periods = [{startPeriod:0,limit:timeLeft===0 ? 0 : first.limit}];
      if (timeLeft > 0) periods.push({startPeriod:timeLeft,limit:0});
      response = station.rejectComposite || payload.chargingRateUnit!==station.compositeRate
        ? {status:'Rejected'} : {status:'Accepted',connectorId:0,scheduleStart:timestamp(),
          chargingSchedule:{chargingRateUnit:station.compositeRate,duration:payload.duration,chargingSchedulePeriod:periods}};
    }
    if (action === 'ClearChargingProfile' && payload.id === profileId) station.cap = null;
    socket.send(JSON.stringify([3,id,response]));
  });
  await once(socket, 'open', {signal:AbortSignal.timeout(5000)});
  station.call = async (action, payload) => {
    const id = randomUUID();
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('OCPP ' + action + ' timed out')), 5000);
      pending.set(id, result => {clearTimeout(timer);pending.delete(id);resolve(result);});
    });
    socket.send(JSON.stringify([2,id,action,payload]));
    const [type, response] = await promise;
    assert.equal(type,3,action);
    return response;
  };
  assert.equal((await station.call('BootNotification', {
    chargePointVendor:'CI', chargePointModel:'Station with local balancing', firmwareVersion:'1.0.0'
  })).status,'Accepted');
  return station;
}

async function waitFor(check, why, timeout = 28000) {
  const finish = Date.now() + timeout;
  while (Date.now() < finish) {
    const value = await check();
    if (value) return value;
    await delay(250);
  }
  assert.fail(why);
}
const statusOf = (station, connectorId, status) =>
  station.call('StatusNotification',{connectorId,status,errorCode:'NoError'});
const offered = station => station.cap?.chargingSchedulePeriod[0].limit;
const hasCaps = (a, b, minimumA, minimumB) =>
  offered(a) >= minimumA && offered(b) >= minimumB && offered(a)+offered(b) === 18;

try {
  superadmin = (await request('/api/auth/login', {cookie:'',body:{
    email:process.env.CV_BOOTSTRAP_EMAIL,password:process.env.CV_BOOTSTRAP_PASSWORD
  }})).cookie;
  const customer = name => post('/api/tenants',{name,contactName:'CI Contact',
    contactEmail:randomUUID()+'@example.test',contactPhone:'+49 123 4567'});
  const tenant = await customer('Load testing');
  const other = await customer('Other customer');
  const tenantId = tenant.id;
  const site = await post('/api/structure/sites',{name:'Garage',tenantId});
  const extra = await post('/api/structure/sites',{name:'Separate site',tenantId});
  const makeStation = (target,name,n) => post('/api/structure/stations', {
    siteId:target,tenantId,name,topology:'shared',pointSpecs:Array.from({length:n},(_,i)=>({name:'Bay '+(i+1)}))
  });
  const master = await makeStation(site.id,'Master A',4);
  const second = await makeStation(site.id,'Master B',1);
  const unmanaged = await makeStation(extra.id,'Unmanaged',1);
  const a = await connect(master.credentials[0],2);
  await statusOf(a,2,'Faulted');
  await statusOf(a,3,'Unavailable');
  let b = await connect(second.credentials[0],1);
  const outside = await connect(unmanaged.credentials[0],1);
  const path = '/api/load-management/'+site.id;
  const fetchPlans = async (cookie,tid=tenantId) =>
    (await request('/api/load-management?tenantId='+tid,{cookie})).data.plans;
  const current = async () => (await fetchPlans())[0];
  let revision = 0;
  const group = (name,station) => ({name,stationIds:[station.id],limitA:[24,24,24],minPointA:6,maxPointA:16});
  const save = {action:'save',siteLimitA:[20,18,20],groups:[group('Garage',master),group('Carport',second)]};
  const change = async (action, status=200) => {
    const result = (await request(path,{status,body:{tenantId,revision,...action}})).data;
    if(result.plans)revision=result.plans[0].revision;
    return result;
  };
  await request(path,{cookie:'',status:401,body:{tenantId,revision,...save}});
  await request(path,{status:403,headers:{Origin:'http://elsewhere.test'},body:{tenantId,revision,...save}});
  await request(path,{status:403,headers:{'X-CV-Preview-User':randomUUID(),'X-CV-Preview-Tenant':tenantId},
    body:{tenantId,revision,...save}});
  await change({...save,groups:[group('Garage',master)]},400);
  await change({...save,groups:[group('Garage',unmanaged)]},400);
  await change(save);
  assert.equal((await current()).status,'draft');
  assert.equal(a.commands.length,0);
  await change({action:'enable',confirmed:true},409);
  b.number = 2;
  const failed = await change({action:'check'});
  assert.match(failed.checks.find(check=>check.identity===b.identity).error,/2 Connectoren.*1/);
  assert.equal(failed.plans[0].checkedAt,null);
  b.number = 1;
  a.number = null;
  a.rejectComposite = true;
  const rejected = await change({action:'check'});
  const unconfirmed = rejected.checks.find(check=>check.identity===a.identity);
  assert.match(unconfirmed.error,/Gesamtprofil für Connector 0/);
  assert.match(unconfirmed.warnings[0],/keine Connector-Anzahl/);
  assert.equal(rejected.plans[0].checkedAt,null);
  a.rejectComposite = false;
  a.number = 2;
  a.rateUnits = 'Power';
  a.maxStack = null;
  a.compositeRate = 'W';
  const wattOnly = await change({action:'check'});
  const wattCheck = wattOnly.checks.find(check=>check.identity===a.identity);
  assert.match(wattCheck.error,/keine Unterstützung für Ladeprofile in Ampere/);
  assert.match(wattCheck.error,/maximale Profilstufe fehlt/);
  assert(wattCheck.details.some(item=>item.includes('in Watt lesbar')));
  assert.equal(wattOnly.plans[0].checkedAt,null);
  await change({action:'enable',confirmed:true},409);
  a.rateUnits = '["A","W"]';
  a.maxStack = '0';
  a.compositeRate = 'A';
  const checked = await change({action:'check'});
  assert(checked.checks.every(check => !check.error));
  const aCheck = checked.checks.find(check=>check.identity===a.identity);
  assert.match(aCheck.warnings[0],/2 Connectoren.*4/);
  assert(aCheck.details.some(item=>item.includes('„["A","W"]“')));
  assert(aCheck.details.some(item=>item.includes('Ladeprofil Stufe 0')));
  assert.equal(a.commands.some(command=>command.action==='SetChargingProfile'),false);
  const unchanged = await change(save);
  assert.equal(unchanged.plans[0].revision,checked.plans[0].revision);
  assert.equal(unchanged.plans[0].checkedAt,checked.plans[0].checkedAt);
  assert.deepEqual(unchanged.plans[0].checks,checked.checks);

  const email='admin-'+randomUUID()+'@example.test',password='Load-Test-'+randomUUID();
  const invite = await post('/api/invitations',{tenantId,name:'Load observer',email,role:'admin',pointIds:[]});
  await request('/api/auth/accept',{cookie:'',body:{token:new URL(invite.link).searchParams.get('invite'),password},status:201});
  const admin = (await request('/api/auth/login',{cookie:'',body:{email,password}})).cookie;
  const otherEmail='admin-'+randomUUID()+'@example.test';
  const otherInvite = await post('/api/invitations',{tenantId:other.id,name:'Other observer',email:otherEmail,role:'admin',pointIds:[]});
  await request('/api/auth/accept',{cookie:'',body:{token:new URL(otherInvite.link).searchParams.get('invite'),password},status:201});
  const otherAdmin = (await request('/api/auth/login',{cookie:'',body:{email:otherEmail,password}})).cookie;
  await request(path,{cookie:admin,status:403,body:{tenantId,revision,action:'enable',confirmed:true}});
  assert.deepEqual(await fetchPlans(otherAdmin),[]);
  assert.equal((await fetchPlans(admin))[0].connections,undefined);
  assert.equal((await fetchPlans(admin))[0].checks,undefined);
  await change({action:'enable',confirmed:true});
  await waitFor(async () => (await current()).status==='active','zero amp baselines were not verified');
  assert.equal(offered(a),0);
  assert.equal(offered(b),0);
  assert.equal(a.commands.find(command=>command.action==='SetChargingProfile').payload.csChargingProfiles.stackLevel,0);
  assert.equal(b.commands.find(command=>command.action==='SetChargingProfile').payload.csChargingProfiles.stackLevel,1);
  assert.equal(outside.commands.length,0);
  await post('/api/structure/stations',{tenantId,siteId:site.id,name:'Unverified expansion',
    topology:'shared',pointSpecs:[{name:'New bay'}]},409);
  await post('/api/structure/stations/'+master.id+'/points',{tenantId,names:['New bay']},409);
  revision=(await current()).revision;
  await change(save,409);
  await Promise.all([statusOf(a,1,'Preparing'),statusOf(b,1,'Preparing')]);
  await waitFor(() => hasCaps(a,b,6,6),'two online stations did not share the budget');
  assert.equal(offered(a),9);
  assert.equal(offered(b),9);
  assert.equal((await request('/api/ocpp/live?tenantId='+tenantId,{cookie:admin})).data.loadManagement[0].status,'active');

  // A failed decrease must never release the old potentially live current.
  b.rejectZero = true;
  await Promise.all([statusOf(a,2,'Preparing'),statusOf(b,1,'Available')]);
  await waitFor(async()=> (await current()).status==='degraded','a rejected decrease was not reported');
  assert.equal(offered(a),9);
  assert.equal(offered(b),9);
  assert.equal((await current()).connections.find(unit=>unit.identity===b.identity).reservedA,9);
  b.socket.close();
  await once(b.socket,'close',{signal:AbortSignal.timeout(5000)});
  await delay(4500);
  assert.equal(offered(a),9,'offline current must remain reserved');
  assert.equal((await current()).status,'degraded');

  b = await connect(second.credentials[0],1);
  await statusOf(b,1,'Available');
  await waitFor(() => offered(a)===18 && offered(b)===0,'confirmed reduction did not free the shared budget',40000);

  // An explicit user pause uses its existing transaction profile; the separate
  // load management cap stays installed during pause, resume and stop.
  await pool.query('UPDATE cv_chargepoints SET freecharge_enabled=true WHERE id=ANY($1::uuid[])',
    [master.points.slice(0,2).map(point=>point.id)]);
  const tx = await a.call('StartTransaction',{connectorId:1,idTag:'CV-FREECHARGE',meterStart:100,timestamp:timestamp()});
  assert.equal(tx.idTagInfo.status,'Accepted');
  await statusOf(a,1,'Charging');
  const slave = await a.call('StartTransaction',{connectorId:2,idTag:'CV-FREECHARGE',meterStart:200,timestamp:timestamp()});
  assert.equal(slave.idTagInfo.status,'Accepted');
  await statusOf(a,2,'Charging');
  await statusOf(a,2,'Faulted');
  await waitFor(async () => offered(a)===16 && offered(b)===0 && (await current()).status==='active',
    'the remaining connector did not keep its charging budget');
  const setAvailable = enabled => request('/api/structure/points/'+master.points[1].id,
    {method:'PATCH',body:{tenantId,enabled}});
  await setAvailable(false);
  await statusOf(a,2,'Charging'); // Simulator keeps the transaction open and reports an old charging state.
  await delay(4500);
  const {rows:[aUnit]} = await pool.query('SELECT demand FROM cv_load_units WHERE site_id=$1 AND identity=$2',
    [site.id,a.identity]);
  assert.equal(aUnit.demand,1,'a locked connector with an open transaction must not consume a demand slot');
  assert.equal(offered(a),16);
  await setAvailable(true);
  await waitFor(async () => offered(a)===18 && (await current()).status==='active',
    'the returning connector did not rejoin load management');
  await a.call('StopTransaction',{transactionId:slave.transactionId,meterStop:230,timestamp:timestamp()});
  await statusOf(a,2,'Available');
  const control = command => request('/api/ocpp/control',{body:{tenantId,pointId:master.points[0].id,command}});
  const command = async action => {
    // The existing bridge permits one in-flight command on each socket.
    const finish = Date.now()+7000;
    for (;;) {
      try {return await control(action);} catch (err) {
        if(Date.now()>=finish || !String(err.message).includes('bereits einen Befehl'))throw err;
        await delay(100);
      }
    }
  };
  await command('pause');
  const pause = a.commands.find(command=>command.action==='SetChargingProfile'&&command.payload.connectorId===1);
  assert.equal(pause.payload.csChargingProfiles.chargingProfilePurpose,'TxProfile');
  assert.equal(pause.payload.csChargingProfiles.chargingProfileId,tx.transactionId);
  assert.notEqual(tx.transactionId,profileId);
  await command('resume');
  assert(a.commands.some(command=>command.action==='ClearChargingProfile'&&command.payload.id===tx.transactionId));
  assert(a.cap);
  await a.call('StopTransaction',{transactionId:tx.transactionId,meterStop:120,timestamp:timestamp()});

  revision=(await current()).revision;
  await change({action:'disable'},409);
  await change({action:'disable',confirmed:true});
  await waitFor(async()=> (await current()).status==='draft','dedicated profiles were not cleared');
  for (const station of [a,b]) {
    assert.equal(station.cap,null);
    assert(station.commands.some(command=>command.action==='ClearChargingProfile'&&command.payload.id===profileId));
  }
  assert.equal(outside.commands.length,0);
  const audit = await pool.query('SELECT action FROM cv_load_plan_changes WHERE site_id=$1 ORDER BY id',[site.id]);
  assert.deepEqual(audit.rows.map(row=>row.action),['save','check','check','check','check','enable','disable']);
  console.log('PASS site budgets, chain caps, role isolation, rejected/offline reductions, recovery, and manual OCPP controls');
} finally {
  for (const socket of sockets) socket.terminate();
  await pool.end();
}
