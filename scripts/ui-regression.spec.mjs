import {test,expect} from '@playwright/test';
import {readFile} from 'node:fs/promises';

const A='44444444-4444-4444-4444-444444444444';
const B='66666666-6666-4666-8666-666666666666';
const SITE='aaaa1111-aaaa-4111-8111-111111111111';
const STATION='cccc1111-cccc-4111-8111-111111111111';
const POINT='bbbb1111-bbbb-4111-8111-111111111111';
const LUMINA_IMAGE='img[src^="/assets/lumina-thumb.svg"]';
const tenants=[
  {id:A,name:'Walectra Test',status:'active',contact_name:'Test Ansprechpartner'},
  {id:B,name:'WEG Sonnenhof',status:'active',contact_name:'Anna Test'},
];
function mockOverview(tid,topology='shared'){
  const basePoint={station_id:STATION,ocpp_identity:'cvci000001',enabled:true,power_kw:11};
  const point={...basePoint,id:POINT,name:'Stellplatz A1',connector_number:1};
  const points=topology==='shared'?[
    {...basePoint,id:'eeee1111-eeee-4111-8111-111111111111',name:'Stellplatz A3',connector_number:3},
    point,
    {...basePoint,id:'dddd1111-dddd-4111-8111-111111111111',name:'Stellplatz A2',connector_number:2},
  ]:[point];
  return {tenant:tenants.find(x=>x.id===tid)||tenants[0],
    sites:[{id:SITE,tenant_id:tid,name:'Tiefgarage Test',address:'Musterstraße 1, München'}],
    stations:[{id:STATION,site_id:SITE,name:'Enelion Lumina',topology,
      serial:'LUMINA-TEST',ocpp_identity:'cvci000001',is_simulator:true}],
    points,access:[]};
}
async function mockBackend(page,role='superadmin',topology='shared'){
  const user={id:'aaaabbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa',role,name:'Test Kunde',
    tenantId:role==='superadmin'?null:A,tenantName:'Walectra Test',
    tenantStatus:'active',testToolsEnabled:true,email:'test@chargevisor.test'};
  const {points}=mockOverview(A,topology);
  const assigned=points.find(point=>point.connector_number===(topology==='shared'?2:1));
  await page.route('**/api/**',route=>{
    const url=new URL(route.request().url());
    const path=url.pathname;
    const tid=url.searchParams.get('tenantId')||A;
    let data={};
    if(path==='/api/auth/me')data={user};
    else if(path==='/api/tenants')data={tenants};
    else if(path==='/api/structure/overview')data=mockOverview(tid,topology);
    else if(path==='/api/ocpp/live'){
      const station={station_id:STATION,connected:true,vendor:'Virtual OCPP',model:'CI Simulator',
        firmware:'1.0',simulated:true,last_seen:new Date().toISOString()};
      const connectors=[
        {connector_id:1,status:'Charging',energy_wh:3200},
        ...(topology==='shared'?[
          {connector_id:2,status:'Available',energy_wh:1200},
          {connector_id:3,status:'Faulted',energy_wh:830},
        ]:[])
      ];
      if(role==='user'){
        const scoped={station_id:STATION,point_id:assigned.id,simulated:true};
        data={live:[{...station,point_id:assigned.id}],connectors:[
          {...scoped,...connectors.find(connector=>connector.connector_id===assigned.connector_number)}
        ]};
      }else{
        data={live:[{...station,identity:'cvci000001',status:'Charging',action:'MeterValues',energy_wh:3200}],
          connectors:connectors.map(connector=>({...connector,identity:'cvci000001',station_id:STATION,simulated:true}))};
      }
    }
    else if(path==='/api/users')data={users:[]};
    else if(path==='/api/ocpp/rfid')data={configured:true,cards:[],recent:[]};
    else if(path==='/api/ocpp/analytics')data={buckets:[],sessions:[]};
    else if(path==='/api/ocpp/sessions')data={sessions:[]};
    else if(path==='/api/invitations')data={invitations:[]};
    else if(path==='/api/points')data={points:[{
      id:assigned.id,name:assigned.name,enabled:assigned.enabled,connector_number:assigned.connector_number,
      station_id:STATION,station_name:'Enelion Lumina',station_topology:topology,site_id:SITE,
      site_name:'Tiefgarage Test',site_address:'Musterstraße 1, München'
    }]};
    else throw Error('Unmocked API request '+path);
    return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(data)});
  });
}

test('Superadmin sees a customer selector in EVERY menu and can change customers without losing the page',async({page})=>{
  await mockBackend(page);
  await page.goto('http://127.0.0.1:10000/app');
  await expect(page.locator('#globalTenantSelect')).toBeVisible();
  for(const key of ['overview','customers','sites','people','sessions','settings']){
    await page.locator('[data-page="'+key+'"]').click();
    await expect(page.locator('#globalTenantSelect')).toBeVisible();
    await expect(page.locator('#globalTenantSelect')).toHaveValue(A);
  }
  const menu = page.locator('#nav');
  await expect(menu.locator('[data-page="user-management"]')).toHaveCount(0);
  await menu.locator('[data-page="people"]').click();
  await page.locator('#globalTenantSelect').selectOption(B);
  await expect(page.locator('#globalTenantSelect')).toHaveValue(B);
  await expect(page.locator('h1')).toHaveText('RFID');
  await expect(page.locator('#crumb')).toHaveText('RFID');
  await expect(page.locator('.cv-customer-context')).toContainText('AKTUELLER KUNDE');
  await menu.locator('[data-page="customers"]').click();
  await page.locator(`[data-customer-users="${A}"]`).click();
  await expect(page.locator('h1')).toHaveText('Nutzerverwaltung');
  await expect(page.locator('#globalTenantSelect')).toHaveValue(A);
  await expect(menu.locator('[data-page="customers"]')).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button',{name:'Zurück zur Kundenverwaltung'}).click();
  await expect(page.locator('h1')).toHaveText('Kundenverwaltung');
});
test('Shared wallbox connectors are ordered and retain their individual Lumina and OCPP status',async({page})=>{
  await mockBackend(page);
  await page.goto('http://127.0.0.1:10000/app');
  await page.locator('[data-page="sites"]').click();
  const station=page.locator('.station-group');
  await expect(station).toHaveCount(1);
  const heading=station.locator('.station-group-title.cv-station-heading');
  await expect(heading).toContainText('Enelion Lumina');
  await expect(heading.locator('img')).toHaveCount(0);
  await expect(heading.locator('[data-credentials]')).toBeVisible();
  await expect(heading.locator('.cv-virtual-pill').first()).toContainText('Virtuelle');

  const rows=station.locator('.point-row');
  await expect(rows.locator('.point-name strong')).toHaveText(['Stellplatz A1','Stellplatz A2','Stellplatz A3']);
  const labels=['Connector #1 · Master','Connector #2 · Slave','Connector #3 · Slave'];
  const statuses=['Lädt','Bereit','Fehler'];
  for(const [index,label] of labels.entries()){
    const row=rows.nth(index);
    await expect(row.getByText(label,{exact:true})).toBeVisible();
    await expect(row.locator(LUMINA_IMAGE)).toHaveCount(1);
    await expect(row.locator(LUMINA_IMAGE)).toBeVisible();
    await expect(row.locator('.point-current')).toContainText(statuses[index]);
  }
  const led=rows.first().locator('.lumina-charging .lumina-led');
  await expect(led).toBeVisible();
  expect(await led.evaluate(el=>getComputedStyle(el).animationName)).toContain('luminaPulse');
  await expect(rows.nth(1).locator('.lumina-ready .lumina-led')).toBeVisible();
  await expect(rows.nth(2).locator('.lumina-error .lumina-led')).toBeVisible();

  await rows.first().locator('[data-expand]').click();
  const details=station.locator('.point-detail-panel');
  await expect(details).toBeVisible();
  await expect(details.locator('img')).toHaveCount(0);
  await expect(details).toContainText('Firmwarestand');
  await expect(details).toContainText('Hersteller');
  await expect(details).toContainText('Virtual OCPP');
  await expect(details.locator('[data-access]')).toBeVisible();
  await expect(details.locator('[data-edit-point]')).toBeVisible();
  await expect(details.locator('[data-toggle-point]')).toBeVisible();
  await expect(page.locator(LUMINA_IMAGE)).toHaveCount(3);
  await page.screenshot({path:'ui-regression-lumina.png',fullPage:true});
});

test('An independent wallbox shows one device preview and its hardware connector label',async({page})=>{
  await mockBackend(page,'superadmin','individual');
  await page.goto('http://127.0.0.1:10000/app');
  await page.locator('[data-page="sites"]').click();
  const station=page.locator('.station-group');
  await expect(station).toHaveCount(1);
  await expect(station.locator('.cv-station-heading')).toContainText('Enelion Lumina');
  await expect(station.locator('.cv-station-heading img')).toHaveCount(0);
  const row=station.locator('.point-row');
  await expect(row).toHaveCount(1);
  await expect(row.getByText('Connector #1',{exact:true})).toBeVisible();
  await expect(row.locator(LUMINA_IMAGE)).toBeVisible();
  await row.locator('[data-expand]').click();
  await expect(station.locator('.point-detail-panel')).toBeVisible();
  await expect(station.locator('.point-detail-panel img')).toHaveCount(0);
  await expect(page.locator(LUMINA_IMAGE)).toHaveCount(1);

  await page.route('**/api/structure/overview?*',route=>{
    const data=mockOverview(A,'individual');
    data.points.push({...data.points[0],id:'ffff1111-ffff-4111-8111-111111111111',
      name:'Stellplatz A4',ocpp_identity:'cvci000004'});
    return route.fulfill({json:data});
  });
  await page.reload();
  await page.locator('[data-page="sites"]').click();
  const connected=station.locator('.point-row').filter({hasText:'Stellplatz A1'});
  const unconnected=station.locator('.point-row').filter({hasText:'Stellplatz A4'});
  await expect(connected.locator('.point-current')).toContainText('Lädt');
  await expect(unconnected.locator('.point-current').getByText('Nicht verbunden',{exact:true})).toBeVisible();
  await expect(unconnected.locator('.lumina-off .lumina-led')).toBeVisible();
});

test('Customer admin sees fixed customer, original Lumina but no technical provisioning',async({page})=>{
  await mockBackend(page,'admin');
  await page.goto('http://127.0.0.1:10000/app');
  await expect(page.locator('#globalTenantSelect')).toHaveCount(0);
  await expect(page.locator('.cv-context-fixed')).toContainText('Walectra Test');
  await page.locator('[data-page="sites"]').click();
  await expect(page.locator('img[src^="/assets/lumina-thumb.svg"]').first()).toBeVisible();
  await expect(page.locator('#newChargerBtn')).toHaveCount(0);
  await expect(page.locator('[data-credentials]')).toHaveCount(0);
  await expect(page.locator('#nav [data-page="people"]')).toHaveCount(0);
  await page.locator('#nav [data-page="user-management"]').click();
  await expect(page.locator('h1')).toHaveText('Nutzerverwaltung');
  await expect(page.locator('#content')).toContainText('RFID');
});
test('User sees only assigned charger and never sees customer-switch or user-management actions',async({page})=>{
  await mockBackend(page,'user');
  await page.goto('http://127.0.0.1:10000/app');
  await expect(page.locator('#globalTenantSelect')).toHaveCount(0);
  await expect(page.locator('.cv-context-fixed')).toContainText('Walectra Test');
  await page.locator('[data-page="sites"]').click();
  const row=page.locator('.point-row');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.point-name strong')).toHaveText('Stellplatz A2');
  await expect(row.getByText('Connector #2 · Slave',{exact:true})).toBeVisible();
  await expect(row.locator('.point-current')).toContainText('Bereit');
  await expect(row.locator(LUMINA_IMAGE)).toBeVisible();
  await expect(page.locator(LUMINA_IMAGE)).toHaveCount(1);
  await expect(page.locator('[data-access]')).toHaveCount(0);
  await expect(page.locator('#nav [data-page="people"]')).toHaveCount(0);
  await expect(page.locator('#nav [data-page="user-management"]')).toHaveCount(0);
});

test('Customer admin filters charging history, exports files and sees the PDF activation notice',async({page})=>{
  const person='aaaabbbb-aaaa-4aaa-8aaa-aaaaaaaaaaab';
  await page.clock.setFixedTime(new Date('2026-11-22T11:30:00Z'));
  await mockBackend(page,'admin');
  await page.route('**/api/users?**',route=>route.fulfill({json:{users:[{id:person,name:'Alex Test',role:'user',tenant_id:A,status:'active'}]}}));
  const session={
    id:'52',started_at:'2026-11-20T13:05:00Z',stopped_at:'2026-11-20T14:05:00Z',
    site_id:SITE,station_id:STATION,site_name:'Tiefgarage Test',station_name:'Enelion Lumina',
    point_name:'Stellplatz A1',connector_id:1,authorization_kind:'rfid',card_id:person,card_name:'Testkarte',
    organization_name:'Walectra Test',user_name:'Alex Test',stop_reason:'EVDisconnected',
    meter_start_wh:'12000',meter_stop_wh:'22000',signed_meter:false,energy_wh:10000,price_per_kwh:'0.3500',amount_eur:'3.50'
  };
  await page.route('**/api/ocpp/sessions?**',route=>{
    const params=new URL(route.request().url()).searchParams;
    if(params.get('months')==='1')return route.fulfill({json:{firstMonth:'2025-04'}});
    if(params.get('export')==='1'){
      expect(params.get('from')).toBe('2026-11-01');
      expect(params.get('to')).toBe('2026-11-21');
      expect(params.get('siteId')).toBe(SITE);
      expect(params.get('userId')).toBe(person);
    }
    if(params.get('beforeId')==='52')
      return route.fulfill({json:{sessions:[{...session,id:'51',card_name:'Zweite Seite'}],nextCursor:null}});
    return route.fulfill({json:{sessions:[session],nextCursor:params.get('export')==='1'?'52':null}});
  });
  await page.goto('/app');
  await page.locator('[data-page="sessions"]').click();
  const row=page.locator('#chargingHistory tbody tr');
  await expect(row).toContainText('3,50 €');
  await expect(page.locator('#sessionMonth')).toHaveValue('2026-11');
  const previous=page.waitForRequest(req=>{
    const url=new URL(req.url());
    return url.pathname==='/api/ocpp/sessions'&&url.searchParams.get('from')==='2026-10-01'&&url.searchParams.get('to')==='2026-10-31';
  });
  await page.getByRole('button',{name:'Vorheriger Monat'}).click();
  await previous;
  await expect(page.locator('#sessionMonth')).toHaveValue('2026-10');
  await page.getByRole('button',{name:'Nächster Monat'}).click();
  await page.getByRole('button',{name:'Zeitraum frei wählen'}).click();
  await page.locator('[name=site]').selectOption(SITE);
  await page.locator('[name=from]').fill('2026-11-01');
  await page.locator('[name=to]').fill('2026-11-21');
  await page.locator('[name=user]').selectOption(person);
  const filtered=page.waitForRequest(req=>{
    const url=new URL(req.url());
    return url.pathname==='/api/ocpp/sessions'&&url.searchParams.get('from')==='2026-11-01'&&
      url.searchParams.get('to')==='2026-11-21'&&url.searchParams.get('userId')===person&&url.searchParams.get('siteId')===SITE;
  });
  await page.getByRole('button',{name:'Filtern'}).click();
  await filtered;
  for(const [label,extension] of [['CSV','csv'],['Excel','xlsx']]){
    const download=page.waitForEvent('download');
    await page.getByRole('button',{name:label+' herunterladen'}).click();
    const file=await download;
    expect(file.suggestedFilename()).toMatch(new RegExp('\\.'+extension+'$','i'));
    const content=await readFile(await file.path(),'utf8');
    expect(content).toContain('Zweite Seite');
    if(extension==='csv'){
      const [header,detail]=content.trim().split(/\r?\n/);
      expect(header.replace(/^\uFEFF/,'').split(';').slice(0,29)).toEqual([
        'Session ID','Started','Ended','Location ID','Charge Station ID','EVSE','Connector ID','Location Name',
        'Charge Station Name','Type','Authorization','Charge Key Name','Organization Name','User Name','Stop Reason',
        'Meter Start','Meter Stop','Signed Meter','Energy in kWh','Duration in Minutes','Invoicing Type','Price Type',
        'Currency','Start Fee Price','Time Price','Energy Price','Session Price Sum','Platform Fee','Payout Price'
      ].map(label=>'"'+label+'"'));
      expect(detail).toContain('"EVDisconnected";"12000";"22000";"false";"10,000";"60,0";"";"";"EUR";"0,00";"0,00";"";"3,50"');
    }else{
      expect(content).toContain('Payout Price');
      expect(content).toContain('<c r="R2" t="b"><v>0</v></c>');
      expect(content).toContain('<c r="AA2" s="3"><v>3.5</v></c>');
      expect(content).toContain('<autoFilter ref="A1:AF3"/>');
    }
  }
  await expect(page.locator('#downloadChargingReport')).toHaveAttribute('aria-disabled','true');
  await expect(page.locator('#downloadChargingReport')).toHaveCSS('background-image',/linear-gradient\(115deg, rgb\(8, 124, 133\)/);
  await expect(page.locator('#downloadChargingReport .cv-premium-star')).toHaveText('★');
  await expect(page.locator('[data-session-export="CSV"]')).toHaveCSS('background-image','none');
  await expect(page.locator('[data-session-export="XLSX"]')).toHaveCSS('background-image','none');
  await page.locator('#downloadChargingReport').press('Enter');
  await expect(page.getByRole('dialog')).toContainText('Kontaktiere Walectra');
  if(process.env.CHARGEVISOR_REVIEW_DIR){
    await page.screenshot({path:process.env.CHARGEVISOR_REVIEW_DIR+'/pdf-freischaltung.png'});
    await page.getByRole('button',{name:'Schließen'}).click();
    await page.screenshot({path:process.env.CHARGEVISOR_REVIEW_DIR+'/ladevorgaenge.png'});
  }
});

for(const role of ['admin','superadmin']){
  test(role+' saves the selected tenant tariff',async({page})=>{
    await mockBackend(page,role);
    await page.route('**/api/tenants/*/tariff',route=>route.fulfill({json:{price_per_kwh:0.35}}));
    await page.goto('/app');
    await page.locator('[data-page="settings"]').click();
    await page.locator('#tenantTariff [name=price]').fill('0.35');
    const save=page.waitForRequest(req=>req.method()==='PUT'&&req.url().endsWith('/api/tenants/'+A+'/tariff'));
    await page.getByRole('button',{name:'Tarif speichern'}).click();
    expect((await save).postDataJSON()).toEqual({pricePerKwh:0.35});
    if(role==='superadmin'&&process.env.CHARGEVISOR_REVIEW_DIR)
      await page.screenshot({path:process.env.CHARGEVISOR_REVIEW_DIR+'/ladetarif.png'});
  });
}

test('Live telemetry, premium commands and English are visible in the portal',async({page})=>{
  await mockBackend(page,'admin','individual');
  const structure=mockOverview(A,'individual');
  structure.stations[0].is_simulator=false;
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  await page.route('**/api/ocpp/live?**',route=>route.fulfill({json:{
    live:[{station_id:STATION,identity:'cvci000001',connected:true}],
    connectors:[{station_id:STATION,identity:'cvci000001',connector_id:1,status:'Preparing',
      power_w:6000,power_updated_at:new Date().toISOString()}]
  }}));
  await page.route('**/api/ocpp/analytics?**',route=>route.fulfill({json:{
    buckets:[{bucket:'2026-11-05 00:00:00',kwh:6,sessions:1},{bucket:'2026-11-06 00:00:00',kwh:10,sessions:1}],sessions:[]
  }}));
  await page.goto('/app');
  await expect(page.locator('.cv-overview-status')).toContainText('Alles OK');
  await expect(page.locator('#analyticsTotal')).toHaveText('6 kW');
  await page.locator('#analyticsPeriod').selectOption('month');
  await expect(page.locator('#analyticsTotal')).toHaveText('16,0 kWh');
  await page.locator('#overviewStations').scrollIntoViewIfNeeded();
  await expect(page.locator('#overviewStations .point-row')).toContainText('6 kW');
  await expect(page.locator('#overviewStations .point-current')).toContainText('Verbunden');
  const start=page.getByRole('button',{name:'Ladevorgang starten'});
  await expect(start).toHaveAttribute('aria-disabled','true');
  await start.press('Enter');
  await expect(page.getByRole('dialog').getByRole('link',{name:'In Outlook schreiben'})).toHaveAttribute('href',/^https:\/\/outlook\.office\.com\/mail\/deeplink\/compose\?to=info%40walectra\.de/);
  const review=process.env.CHARGEVISOR_STATION_REVIEW_DIR;
  if(review)await page.screenshot({path:review+'/premium.png'});
  await page.getByRole('button',{name:'Schließen'}).click();
  if(review){await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:review+'/overview.png',fullPage:true});}
  await page.locator('#portalLanguage').selectOption('en');
  await expect(page.locator('html')).toHaveAttribute('lang','en');
  await expect(page.getByRole('heading',{name:'Charging infrastructure overview'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Start charging'})).toHaveAttribute('title',/Premium feature/);
  if(review)await page.screenshot({path:review+'/overview-en.png',fullPage:true});
});

test('Reference layout renders actual states and retains the pause, resume and confirmed stop flow',async({page})=>{
  await mockBackend(page);
  await page.route('**/api/auth/me',route=>route.fulfill({json:{user:{
    id:'aaaabbbb-aaaa-4aaa-8aaa-aaaaaaaaaaaa',name:'Test Konto',role:'superadmin',tenantStatus:'active',testToolsEnabled:false
  }}}));
  await page.clock.setFixedTime(new Date('2026-11-22T11:59:00Z'));
  await page.setViewportSize({width:1600,height:950});
  const structure=mockOverview(A);
  const points=structure.points.sort((a,b)=>a.connector_number-b.connector_number);
  const station=structure.stations[0];
  station.is_simulator=false;
  station.name='Ladekette Tiefgarage Süd';
  structure.sites[0].name='Tiefgarage Nord';
  structure.stations.unshift({...station,id:B,name:'Lumina Garage',ocpp_identity:'anotherCV'});
  points.push({...points[2],id:'91111111-1111-4111-8111-111111111111',station_id:B,
    name:'Stellplatz Garage',connector_number:1,ocpp_identity:'anotherCV'});
  structure.points=[points.at(-1),...points.slice(0,-1)];
  const recent=new Date('2026-11-22T11:58:00Z').toISOString();
  const live=structure.stations.map(s=>({station_id:s.id,identity:s.ocpp_identity,connected:true}));
  const connectors=['Charging','Charging','Available','Available'].map((status,i)=>({
    station_id:points[i].station_id,identity:points[i].ocpp_identity,connector_id:points[i].connector_number,
    status,power_updated_at:recent,power_w:i<2?11000:0
  }));
  let fault=false,plugged=false,paused=false,stopConfirmed=false;
  const dated=new Date('2026-11-22T05:00:00Z').getTime();
  const power=Array.from({length:180},(_,i)=>({
    bucket:new Date(dated+i*120000).toISOString(),kw:i>=120?22:i>=90||i>=30&&i<60?11:0,reported:4,points:4
  }));
  const sessions=Array.from({length:8},(_,i)=>({
    id:String(8-i),started_at:new Date(dated+18000000-1800000*i).toISOString(),stopped_at:recent,
    point_name:points[i%4].name,user_name:'Alex Muster',energy_wh:12200,price_per_kwh:'0.34',amount_eur:'4.15'
  }));
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  await page.route('**/api/ocpp/live?**',route=>{
    const rows=connectors.map(c=>({...c}));
    if(fault)Object.assign(rows[2],{status:'Faulted',error_code:'ConnectorLockFailure',status_changed_at:'2026-11-22T10:42:00Z'});
    // Inject invalid stale power on idle points without modifying layout.
    if(rows[2].status==='Available')Object.assign(rows[2],{power_w:11040,power_updated_at:null});
    if(rows[3].status==='Available')Object.assign(rows[3],{power_w:11040,power_updated_at:recent});
    if(plugged)Object.assign(rows[2],{status:'Preparing'});
    if(paused)Object.assign(rows[0],{status:'SuspendedEVSE',power_w:0});
    return route.fulfill({json:{live,connectors:rows,transactions:points.slice(0,2).map((p,i)=>({
      point_id:p.id,remote_paused:i===0&&paused
    }))}});
  });
  await page.route('**/api/ocpp/analytics?**',route=>route.fulfill({json:{power,buckets:[{bucket:'2026-11-22 11:00:00',kwh:6}],sessions}}));
  await page.route('**/api/ocpp/sessions?**',route=>route.fulfill({json:{sessions,firstMonth:'2025-07'}}));
  await page.route('**/api/ocpp/control',route=>{
    const {command}=route.request().postDataJSON();
    if(command==='pause')paused=true;
    if(command==='start')paused=false;
    if(command==='stop')stopConfirmed=true;
    return route.fulfill({json:{status:'Accepted'}});
  });
  const review=process.env.CHARGEVISOR_REFERENCE_REVIEW;
  const baseline=process.env.CHARGEVISOR_REFERENCE_BASELINE;
  if(review&&baseline){
    for(const [path,contentType,pattern] of [['app.html','text/html','**/app'],['styles.css','text/css','**/styles.css'],['app-live.js','text/javascript','**/app-live.js']])
      await page.route(pattern,route=>route.fulfill({path:baseline+'/'+path,contentType}));
    await page.goto('/app');
    await expect(page.getByRole('heading',{name:'Ladeinfrastruktur im Überblick'})).toBeVisible();
    await page.screenshot({path:review+'/uebersicht-vorher.png'});
    await page.locator('#nav [data-page="sites"]').click();
    await page.screenshot({path:review+'/ladepunkte-vorher.png'});
    await page.locator('#nav [data-page="sessions"]').click();
    await expect(page.locator('#chargingHistory tbody tr')).toHaveCount(8);
    await page.screenshot({path:review+'/ladevorgaenge-vorher.png'});
    for(const pattern of ['**/app','**/styles.css','**/app-live.js'])await page.unroute(pattern);
  }
  await page.goto('/app');
  await expect(page.locator('.cv-overview-status')).toContainText('Alles OK');
  await expect(page.locator('.cv-overview-stats > div')).toHaveCount(5);
  await expect(page.locator('#analyticsTotal')).toHaveText('22 kW');
  await expect(page.locator('#analyticsChart svg path.cv-chart-area')).toHaveCount(1);
  if(review)await page.screenshot({path:review+'/uebersicht-alles-ok.png'});
  fault=true;
  await page.reload();
  await expect(page.locator('.cv-overview-fault')).toContainText('Ladestecker verriegelt nicht');
  await expect(page.locator('.cv-overview-fault')).toContainText('11:42');
  await expect(page.locator('#analyticsChart svg')).toBeVisible();
  if(review)await page.screenshot({path:review+'/uebersicht-stoerung.png'});
  await page.locator('[data-fault-point]').click();
  await expect(page.locator('.point-detail-panel')).toContainText('Ladestecker verriegelt nicht');
  const stateOne=page.locator('.point-row').filter({hasText:'Stellplatz A1'});
  const available=page.locator('.point-row').filter({hasText:'Stellplatz Garage'});
  await expect(available.locator('.cv-point-controls button')).toHaveCount(0);
  await expect(available.locator('.charge-symbol.ready')).toBeVisible();
  await expect(page.locator('.cv-station-power')).toHaveText(['Total aktuell: 0 kW','Total aktuell: 22 kW']);
  await expect(stateOne.locator('.cv-point-power')).toHaveText('11 kW');
  // User-approved control sequence: while charging ONLY Pause; after a
  // confirmed Pause exactly Resume + Stop, with Stop requiring confirmation.
  await expect(stateOne.locator('.cv-point-controls button')).toHaveCount(1);
  const pauseButton=stateOne.getByRole('button',{name:'Ladevorgang pausieren'});
  await expect(pauseButton).toHaveCSS('background-image',/linear-gradient\(115deg, rgb\(8, 124, 133\)/);
  await expect(pauseButton.locator('.cv-premium-star')).toHaveText('★');
  await expect(pauseButton).toHaveCSS('width','26px');
  await pauseButton.click();
  await expect(stateOne.locator('.cv-point-status')).toContainText('Pausiert');
  await expect(stateOne.locator('.cv-point-controls button')).toHaveCount(2);
  await expect(stateOne.locator('.cv-point-controls button').first()).toHaveAttribute('aria-label','Ladevorgang fortsetzen');
  await expect(stateOne.locator('.cv-point-controls .cv-premium-star')).toHaveCount(2);
  await stateOne.getByRole('button',{name:'Ladevorgang stoppen'}).click();
  await expect(page.getByRole('dialog')).toContainText('wirklich stoppen?');
  expect(stopConfirmed).toBe(false);
  await page.getByRole('button',{name:'Abbrechen'}).click();
  await stateOne.getByRole('button',{name:'Ladevorgang fortsetzen'}).click();
  await expect(stateOne.locator('.cv-point-status')).toContainText('Lädt');
  await expect(stateOne.locator('.cv-point-controls button')).toHaveCount(1);
  await expect(stateOne.getByRole('button',{name:'Ladevorgang pausieren'})).toBeVisible();
  await stateOne.getByRole('button',{name:'Ladevorgang pausieren'}).click();
  await expect(stateOne.locator('.cv-point-controls button')).toHaveCount(2);
  await stateOne.getByRole('button',{name:'Ladevorgang stoppen'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Ladevorgang stoppen'}).click();
  await expect.poll(()=>stopConfirmed).toBe(true);
  fault=false;plugged=true;
  await page.reload();
  await page.locator('#nav [data-page="sites"]').click();
  const connected=page.locator('.point-row').filter({hasText:'Stellplatz A3'});
  await expect(connected.locator('.cv-point-status')).toContainText('Verbunden');
  await expect(connected.getByRole('button',{name:'Ladevorgang starten'})).toBeVisible();
  if(review)await page.screenshot({path:review+'/ladepunkte.png'});
  await page.locator('#nav [data-page="sessions"]').click();
  await expect(page.locator('#chargingHistory tbody tr')).toHaveCount(8);
  await expect(page.locator('#sessionMonth')).toHaveValue('2026-11');
  if(review)await page.screenshot({path:review+'/ladevorgaenge.png'});
});

test('Live polling keeps existing Lumina, customer selector and chart DOM while updating status',async({page})=>{
  await page.addInitScript(()=>{
    const interval=window.setInterval.bind(window);
    window.setInterval=(callback,ms,...args)=>{
      if(ms===12000){window.__cvTestLiveTick=callback;return 123456;}
      return interval(callback,ms,...args);
    };
  });
  await mockBackend(page);
  let cp1Status='Charging';
  await page.route('**/api/ocpp/live?**',route=>{
    const connectors=['Charging','Available','Faulted'].map((fallback,i)=>({
      station_id:STATION,identity:'cvci000001',connector_id:i+1,
      status:i===0?cp1Status:fallback,simulated:true,
      power_w:i===0&&cp1Status==='Charging'?11000:0,
      power_updated_at:new Date().toISOString()
    }));
    return route.fulfill({json:{live:[{station_id:STATION,identity:'cvci000001',
      connected:true,simulated:true,vendor:'Enelion',model:'Lumina'}],
      connectors,transactions:[]}});
  });
  await page.goto('http://127.0.0.1:10000/app');
  const row=page.locator('.point-row').filter({hasText:'Stellplatz A1'});
  await expect(row.locator('.cv-point-status')).toContainText('Lädt');
  await expect(page.locator('#analyticsChart .cv-chart-empty')).toBeVisible();
  await page.evaluate(()=>{
    window.__cvStableNodes={
      main:document.querySelector('#content'),
      tenant:document.querySelector('#globalTenantSelect'),
      chart:document.querySelector('#analyticsChart'),
      chartPlaceholder:document.querySelector('#analyticsChart .cv-chart-empty'),
      station:document.querySelector('[data-live-station]'),
      site:document.querySelector('[data-live-site]'),
      point:[...document.querySelectorAll('[data-live-point]')]
        .find(x=>x.textContent.includes('Stellplatz A1')),
      lumina:[...document.querySelectorAll('[data-live-point]')]
        .find(x=>x.textContent.includes('Stellplatz A1'))?.querySelector('.lumina-preview')
    };
  });
  cp1Status='Available';
  await page.evaluate(()=>window.__cvTestLiveTick());
  await expect(row.locator('.cv-point-status')).toContainText('Bereit');
  const identities=await page.evaluate(()=>{
    const before=window.__cvStableNodes;
    return {
      main:before.main===document.querySelector('#content'),
      tenant:before.tenant===document.querySelector('#globalTenantSelect'),
      chart:before.chart===document.querySelector('#analyticsChart'),
      chartPlaceholder:before.chartPlaceholder===document.querySelector('#analyticsChart .cv-chart-empty'),
      station:before.station===document.querySelector('[data-live-station]'),
      site:before.site===document.querySelector('[data-live-site]'),
      point:before.point?.isConnected===true,
      lumina:before.lumina?.isConnected===true,
      image:before.lumina?.querySelector('img')?.isConnected===true,
      led:before.lumina?.classList.contains('lumina-ready')===true
    };
  });
  for(const [part,preserved] of Object.entries(identities))
    expect(preserved,part+' must not flash/recreate on poll').toBe(true);
});

test('Admin manages RFID and creates a basic profile without premium portal access',async({page})=>{
  await mockBackend(page,'admin');
  const driverId='77777777-7777-4777-8777-777777777777',cardId='88888888-8888-4888-8888-888888888888';
  let users=[{id:driverId,name:'RFID Fahrer',email:'driver@example.test',role:'user',enabled:true,portal_enabled:false}];
  let card={id:cardId,user_id:driverId,label:'Testkarte',id_tag:'A5C8D0E1',enabled:true};
  let createPayload=null,cardPayload=null;
  await page.route('**/api/users**',async route=>{
    if(route.request().method()==='POST'){
      createPayload=route.request().postDataJSON();
      users.push({id:'99999999-9999-4999-8999-999999999999',name:createPayload.name,email:createPayload.email,role:'user',enabled:true,portal_enabled:false});
      return route.fulfill({status:201,json:users.at(-1)});
    }
    return route.fulfill({json:{users}});
  });
  await page.route('**/api/ocpp/rfid**',async route=>{
    if(route.request().method()==='POST'){
      cardPayload=route.request().postDataJSON();
      card={...card,enabled:cardPayload.enabled};
    }
    return route.fulfill({json:{configured:true,cards:[card],recent:[]}});
  });
  await page.goto('http://127.0.0.1:10000/app');
  await page.locator('#nav [data-page="user-management"]').click();
  await expect(page.locator('#createUserBtn')).toBeEnabled();
  await expect(page.locator('#inviteBtn')).toHaveAttribute('aria-disabled','true');
  await expect(page.locator('#inviteBtn')).toHaveCSS('background-image', /linear-gradient/);
  await expect(page.locator('#createUserBtn')).toHaveCSS('background-image','none');
  await page.locator('#inviteBtn').hover();
  await expect(page.locator('#invitePremiumHint')).toBeVisible();
  await expect(page.locator('.rfid-table')).toContainText('A5C8D0E1');
  await page.locator('#searchInput').fill('A5C8D0E1');
  await expect(page.locator('#content table').first()).toContainText('RFID Fahrer');
  await page.locator('[data-inline-rfid-card]').click();
  await expect(page.locator('.rfid-table')).toContainText('Gesperrt');
  expect(cardPayload).toMatchObject({action:'set-enabled',cardId,enabled:false});
  await page.locator('#searchInput').fill('');
  await page.locator('#createUserBtn').click();
  await page.locator('#newDriverName').fill('Neuer Fahrer');
  await page.locator('#newDriverEmail').fill('new@example.test');
  await page.locator('input[name="pointIds"]').nth(0).check();
  await page.locator('input[name="pointIds"]').nth(1).check();
  await page.locator('#pilotForm button[type="submit"]').click();
  await expect(page.locator('#content table').first()).toContainText('Neuer Fahrer');
  expect(createPayload.pointIds).toHaveLength(2);
  expect(createPayload).not.toHaveProperty('canInviteUsers');
});

test('ChargeVisor shortcut metadata and real PNG assets are served without login',async({request})=>{
  for(const route of ['/','/login','/app']){
    const response=await request.get('http://127.0.0.1:10000'+route);
    expect(response.status()).toBe(200);
    const html=await response.text();
    expect(html).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/assets/favicon-32.png">');
    expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">');
  }
  const response=await request.get('http://127.0.0.1:10000/manifest.webmanifest');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).toContain('application/manifest+json');
  const manifest=await response.json();
  expect(manifest.short_name).toBe('ChargeVisor');
  expect(manifest.start_url).toBe('/app');
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.map(x=>x.sizes)).toEqual(['192x192','512x512']);
  for(const [path,size] of [['/assets/favicon-32.png',32],['/assets/apple-touch-icon.png',180],['/assets/app-icon-192.png',192],['/assets/app-icon-512.png',512],['/favicon.ico',32],['/apple-touch-icon.png',180]]){
    const icon=await request.get('http://127.0.0.1:10000'+path);
    expect(icon.status()).toBe(200);
    expect(icon.headers()['content-type']).toContain('image/png');
    const bytes=await icon.body();
    expect(bytes.subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(bytes.readUInt32BE(16)).toBe(size);
    expect(bytes.readUInt32BE(20)).toBe(size);
  }
});

test('Station extension reuses setup-style named rows, preserves existing points and shows actual new connector IDs',async({page})=>{
  await mockBackend(page);
  const structure=mockOverview(A);
  structure.stations[0].is_simulator=false;
  structure.points[0].enabled=false;
  await page.route('**/api/structure/overview?**',r=>r.fulfill({json:structure}));
  const calls=[];
  await page.route('**/api/structure/stations/'+STATION+'/points',r=>{
    calls.push(r.request().postDataJSON());
    return r.fulfill({status:201,json:{credentials:[],points:[
      {connectorNumber:4,name:'Garage 4'},{connectorNumber:5,name:'Garage 5'}
    ],wssConfigured:true}});
  });
  await page.goto('/app');
  await page.locator('[data-page="sites"]').click();
  await page.locator('[data-expand]').first().click();
  await page.locator('[data-extend-station]').first().click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByLabel('Standort',{exact:true})).toHaveValue('Tiefgarage Test');
  await expect(dialog.getByLabel('Name der Ladestation',{exact:true})).toHaveAttribute('readonly','');
  await expect(dialog.getByLabel('Vorhandene Ladepunkte')).toHaveValue('3');
  await expect(dialog.locator('input[readonly][aria-label="Ladepunktname"]')).toHaveCount(3);
  await expect(dialog).toContainText('Deaktiviert');
  await dialog.locator('#extendCount').fill('2');
  await expect(dialog.getByLabel('Ladepunkte nach Erweiterung')).toHaveValue('5');
  await expect(dialog.locator('[data-extend-point-row]')).toHaveCount(2);
  await dialog.locator('#extendName0').fill('Garage 4');
  await dialog.locator('#extendName1').fill('Garage 5');
  await dialog.locator('#extendCount').fill('1');
  await dialog.locator('#extendCount').fill('2');
  await expect(dialog.locator('#extendName1')).toHaveValue('Garage 5');
  await dialog.locator('#extendCount').fill('30');
  await expect(dialog.locator('#extendSubmit')).toBeDisabled();
  await dialog.locator('#extendCount').fill('2');
  await dialog.getByRole('button',{name:'2 Ladepunkte hinzufügen'}).click();
  await expect(dialog).toContainText('Neue Connectoren');
  await expect(dialog).toContainText('Garage 4');
  await expect(dialog).toContainText('Connector 5');
  expect(calls).toEqual([{tenantId:A,names:['Garage 4','Garage 5']}]);
});
test('Individual wallbox extension indicates separate OCPP connections and cancel does not save',async({page})=>{
  await mockBackend(page,'superadmin','individual');
  const structure=mockOverview(A,'individual');
  structure.stations[0].is_simulator=false;
  await page.route('**/api/structure/overview?**',r=>r.fulfill({json:structure}));
  let saves=0;
  await page.route('**/api/structure/stations/'+STATION+'/points',r=>{saves++;return r.abort();});
  await page.goto('/app');
  await page.locator('[data-page="sites"]').click();
  await page.locator('[data-expand]').first().click();
  await page.locator('[data-extend-station]').first().click();
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Jeder neue Ladepunkt erhält eigene OCPP-Zugangsdaten.');
  await expect(dialog.locator('#extendPoints')).toContainText('Neue OCPP-Verbindung');
  await dialog.getByRole('button',{name:'Abbrechen'}).click();
  await expect(dialog).toHaveCount(0);
  expect(saves).toBe(0);
});

test('Customer address is optional, saved, displayed and editable separately from site address',async({page})=>{
  await mockBackend(page);
  let rows=tenants.map(t=>({...t}));
  const saved=[];
  const C='cccc2222-cccc-4222-8222-222222222222';
  const addressFrom=p=>({street:p.street,house_number:p.houseNumber,postal_code:p.postalCode,city:p.city,country:p.country});
  await page.route('**/api/tenants',async route=>{
    if(route.request().method()==='POST'){
      const p=route.request().postDataJSON();saved.push(p);
      const row={id:C,name:p.name,status:'active',contact_name:p.contactName,contact_email:p.contactEmail,contact_phone:p.contactPhone,...addressFrom(p)};
      rows=[row,...rows];return route.fulfill({status:201,json:row});
    }
    return route.fulfill({json:{tenants:rows}});
  });
  await page.route('**/api/tenants/'+C,route=>{
    const p=route.request().postDataJSON();saved.push(p);
    rows=rows.map(t=>t.id===C?{...t,...addressFrom(p)}:t);
    return route.fulfill({json:{tenant:rows.find(t=>t.id===C)}});
  });
  await page.goto('/app');
  await page.locator('[data-page="customers"]').click();
  await page.locator('#newTenantBtn').click();
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Kundenanschrift (optional)');
  for(const name of ['street','houseNumber','postalCode','city','country']){
    await expect(dialog.locator('[name="'+name+'"]')).not.toHaveAttribute('required','');
  }
  await expect(dialog.locator('[name="country"]')).toHaveValue('Deutschland');
  for(const [name,value] of Object.entries({name:'Adresse Test',contactName:'Test Kontakt',contactEmail:'address@example.test',contactPhone:'+49 000 12345',street:'Testweg',houseNumber:'12a',postalCode:'01234',city:'Testort'})){
    await dialog.locator('[name="'+name+'"]').fill(value);
  }
  await dialog.getByRole('button',{name:'Kunde erstellen'}).click();
  const card=page.locator('.cv-customer-card').filter({hasText:'Adresse Test'});
  await expect(card).toContainText('Testweg 12a, 01234 Testort, Deutschland');
  await card.locator('[data-edit-customer]').click();
  await expect(dialog.locator('[name="postalCode"]')).toHaveValue('01234');
  await dialog.locator('[name="city"]').fill('Neuer Ort');
  await dialog.getByRole('button',{name:'Änderungen speichern'}).click();
  await expect(card).toContainText('01234 Neuer Ort');
  await card.locator('[data-edit-customer]').click();
  for(const name of ['street','houseNumber','postalCode','city','country'])await dialog.locator('[name="'+name+'"]').fill('');
  await dialog.getByRole('button',{name:'Änderungen speichern'}).click();
  await expect(card).toContainText('Noch nicht hinterlegt');
  expect(saved).toHaveLength(3);
  expect(saved[2].street).toBe('');
  expect(saved[2].country).toBe('');
});

test('Nine reported connectors and one missing connector never count the missing point as online',async({page})=>{
  await mockBackend(page);
  const structure=mockOverview(A);
  structure.stations[0].is_simulator=false;
  structure.points=Array.from({length:10},(_,i)=>({
    ...structure.points[0],id:'fixture-point-'+(i+1),name:'Testplatz '+(i+1),connector_number:i+1,enabled:true
  }));
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  let count=9,connected=true,fault=false;
  await page.route('**/api/ocpp/live?**',route=>route.fulfill({json:{
    live:[{station_id:STATION,identity:'cvci000001',connected,status:'Available',action:'Heartbeat',energy_wh:9999}],
    connectors:Array.from({length:count},(_,i)=>({
      station_id:STATION,identity:'cvci000001',connector_id:i+1,
      status:fault&&i===0?'Faulted':'Available',error_code:fault&&i===0?'InternalError':'NoError'
    }))
  }}));
  await page.goto('/app');
  const banner=page.locator('.cv-overview-status');
  await expect(banner).toContainText('Status unvollständig');
  await expect(banner).toContainText('9 von 10 Ladepunkten online bestätigt');
  await expect(banner).toContainText('Testplatz 10');
  await expect(banner).toContainText('Connector #10');
  await expect(banner).toContainText('Keine Connector-Meldung empfangen.');
  await expect(page.locator('.health-site-row .health-pill')).toContainText('9 von 10 Ladepunkten online bestätigt');
  const rows=page.locator('#overviewStations .point-row');
  await expect(rows.locator('.cv-point-status strong')).toHaveText([...Array(9).fill('Bereit'),'Nicht verbunden']);
  const missing=rows.last();
  await expect(missing.locator('.charge-symbol.offline')).toBeVisible();
  await expect(missing.locator('.lumina-off')).toBeVisible();
  await expect(missing.locator('.cv-point-controls button')).toHaveCount(0);
  await missing.locator('[data-expand]').click();
  await expect(page.locator('#overviewStations .point-detail-panel')).toContainText('Keine Connector-Meldung');
  await expect(page.locator('#overviewStations .point-detail-panel')).not.toContainText('9999 Wh');
  fault=true;
  await page.reload();
  await expect(banner).toContainText('Störung');
  await expect(banner).toContainText('InternalError');
  await expect(banner).toContainText('Testplatz 10');
  fault=false;count=10;
  await page.reload();
  await expect(banner).toContainText('Alles OK');
  await expect(rows.locator('.cv-point-status strong')).toHaveText(Array(10).fill('Bereit'));
  connected=false;
  await page.reload();
  await expect(banner).toContainText('Störung');
  await expect(rows.locator('.cv-point-status strong')).toHaveText(Array(10).fill('Offline'));
});
test('A user with only one assigned shared connector does not inherit master status',async({page})=>{
  await mockBackend(page,'user');
  const assigned=mockOverview(A).points.find(p=>p.connector_number===2);
  await page.route('**/api/ocpp/live',route=>route.fulfill({json:{
    live:[{station_id:STATION,point_id:assigned.id,connected:true,status:'Available'}],
    connectors:[]
  }}));
  await page.goto('/app');
  await expect(page.locator('.cv-overview-status')).toContainText('Status unvollständig');
  await expect(page.locator('.cv-overview-status')).toContainText('0 von 1 Ladepunkten online bestätigt');
  await expect(page.locator('.cv-overview-status')).toContainText('Stellplatz A2');
});


test('Shared login-only anthracite design preserves login, password visibility and reset navigation on desktop and mobile',async({page})=>{
  let submitted=null;
  await page.route('**/api/auth/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/status')return route.fulfill({json:{ready:true}});
    if(path==='/api/auth/me')return route.fulfill({status:401,json:{error:'Not authenticated'}});
    if(path==='/api/auth/login'){submitted=route.request().postDataJSON();return route.fulfill({json:{ok:true}});}
    throw Error('Unexpected auth request '+path);
  });
  await page.route('**/app',route=>route.fulfill({contentType:'text/html',body:'<html><body>Test dashboard redirect</body></html>'}));
  await page.setViewportSize({width:1380,height:763});
  await page.goto('http://127.0.0.1:10000/login');
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('background-color','rgb(10, 13, 21)');
  await expect(page.locator('body')).toHaveCSS('background-image',/radial-gradient/);
  await expect(page.locator('#login-form button[type="submit"]')).toHaveCSS('background-image',/linear-gradient/);
  await page.locator('#email').focus();
  await expect(page.locator('#email')).toHaveCSS('border-top-color','rgb(0, 241, 245)');
  await expect(page.locator('.login-brand')).toBeVisible();
  await expect(page.locator('.login-brand')).toHaveAttribute('src','/assets/chargevisor-login-white.png');
  await expect.poll(()=>page.locator('.login-brand').evaluate(img=>[img.complete,img.naturalWidth,img.naturalHeight])).toEqual([true,1962,801]);
  await expect(page.locator('#portalLanguage')).toBeHidden();
  await expect(page.locator('header a[href="/app"]')).toBeHidden();
  await expect(page.locator('.login-visual')).toBeHidden();
  await expect(page.locator('footer')).toContainText('Ihr Partner für Ladeinfrastruktur');
  await expect(page.locator('#email')).toHaveValue('');
  await expect(page.locator('#password')).toHaveValue('');
  const rect=await page.locator('#email').boundingBox();
  expect(rect.width).toBeCloseTo(392,0);
  expect(Math.abs(rect.x+rect.width/2-690)).toBeLessThan(2);
  await page.locator('#email').fill('synthetic@example.test');
  await page.locator('#password').fill('synthetic-test-password');
  await page.locator('[data-password-input="password"]').click();
  await expect(page.locator('#password')).toHaveAttribute('type','text');
  await page.locator('[data-password-input="password"]').click();
  await expect(page.locator('#password')).toHaveAttribute('type','password');
  await page.locator('#forgot-password').click();
  await expect(page.locator('#reset-request-panel')).toBeVisible();
  await expect(page.locator('#reset-email')).toHaveValue('synthetic@example.test');
  await expect(page.locator('body')).toHaveCSS('background-color','rgb(255, 255, 255)');
  await expect(page.locator('.login-brand')).toBeHidden();
  await expect(page.locator('#portalLanguage')).toBeVisible();
  await expect(page.locator('header a[href="/app"]')).toBeVisible();
  await page.locator('#reset-request-back').click();
  await expect(page.locator('#login-panel')).toBeVisible();
  await page.setViewportSize({width:375,height:667});
  await expect(page.locator('#email')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/app$/);
  expect(submitted).toEqual({email:'synthetic@example.test',password:'synthetic-test-password'});
});



test('Login remains immediately visible and recovers from aborted, malformed and 503 status responses across reloads',async({page})=>{
  let attempts=0, sessionChecks=0;
  let releaseStatus;
  let gate=new Promise(resolve=>{releaseStatus=resolve;});
  await page.route('**/api/auth/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/status'){
      const n=++attempts;
      if(n===1){await gate;return route.abort('connectionreset');}
      if(n===2)return route.fulfill({status:503,json:{error:'Synthetic outage'}});
      if(n===3)return route.fulfill({status:200,contentType:'text/html',body:'Temporary proxy page'});
      return route.fulfill({json:{ready:true}});
    }
    if(path==='/api/auth/me'){sessionChecks++;return route.fulfill({status:401,json:{error:'Not authenticated'}});}
    throw Error('Unexpected auth request '+path);
  });
  await page.goto('/login',{waitUntil:'domcontentloaded'});
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#state-panel')).toBeHidden();
  await expect(page.locator('body')).toHaveCSS('background-color','rgb(10, 13, 21)');
  await expect(page.locator('.login-brand')).toBeVisible();
  await expect(page.locator('.login-visual')).toBeHidden();
  await expect(page.locator('#portalLanguage')).toBeHidden();
  await expect(page.locator('#login-connection')).toBeHidden();
  await page.locator('#email').fill('synthetic@example.test');
  await page.locator('#password').fill('synthetic-test-password');
  releaseStatus();
  await expect.poll(()=>sessionChecks).toBe(1);
  expect(attempts).toBe(4);
  await expect(page.locator('#login-connection')).toBeHidden();
  await expect(page.locator('#email')).toHaveValue('synthetic@example.test');
  await expect(page.locator('#password')).toHaveValue('synthetic-test-password');
  for(let i=0;i<5;i++){
    await page.reload({waitUntil:'domcontentloaded'});
    await expect(page.locator('#login-panel')).toBeVisible();
    await expect(page.locator('#state-panel')).toBeHidden();
    await expect(page.locator('body')).toHaveCSS('background-color','rgb(10, 13, 21)');
    await expect(page.locator('#login-connection')).toBeHidden();
  }
  await expect.poll(()=>sessionChecks).toBeGreaterThan(1);
});

test('Persistent startup failures keep credentials and allow explicit retry; session 401 is not an outage',async({page})=>{
  let attempts=0, fail=true, sessionChecks=0;
  await page.route('**/api/auth/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/status')return route.fulfill({json:{ready:true}});
    if(path==='/api/auth/me'){
      sessionChecks++;
      if(fail){attempts++;return route.fulfill({status:503,json:{error:'Synthetic outage'}});}
      return route.fulfill({status:401,json:{error:'Not authenticated'}});
    }
    throw Error('Unexpected auth request '+path);
  });
  await page.goto('/login');
  await page.locator('#email').fill('synthetic@example.test');
  await page.locator('#password').fill('synthetic-test-password');
  await expect(page.locator('#login-connection')).toBeVisible();
  expect(attempts).toBe(4);
  await expect(page.locator('#login-panel')).toBeVisible();
  await expect(page.locator('#email')).toHaveValue('synthetic@example.test');
  await expect(page.locator('#password')).toHaveValue('synthetic-test-password');
  fail=false;
  await page.locator('#login-retry').click();
  await expect.poll(()=>sessionChecks).toBe(5);
  await expect(page.locator('#login-connection')).toBeHidden();
  await expect(page.locator('#login-panel')).toBeVisible();
});

test('An explicit login cancels startup checks and a failed POST is never automatically replayed',async({page})=>{
  let posts=0;
  let releaseStatus;
  const gate=new Promise(resolve=>{releaseStatus=resolve;});
  await page.route('**/api/auth/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/status'){await gate;return route.fulfill({json:{ready:true}});}
    if(path==='/api/auth/login'){posts++;return route.fulfill({status:503,json:{error:'Synthetic outage'}});}
    throw Error('Unexpected auth request '+path);
  });
  await page.goto('/login',{waitUntil:'domcontentloaded'});
  await page.locator('#email').fill('synthetic@example.test');
  await page.locator('#password').fill('synthetic-test-password');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#feedback')).toContainText('Anmeldung momentan nicht möglich');
  expect(posts).toBe(1);
  await expect(page.locator('#password')).toHaveValue('synthetic-test-password');
  await expect(page.locator('#login-form button[type="submit"]')).toBeEnabled();
  releaseStatus();
  await expect(page.locator('#login-connection')).toBeHidden();
  expect(posts).toBe(1);
});


test('Original ChargeVisor wordmark is visible above the sidebar for all roles and the demo',async({page})=>{
  const logo=page.locator('.sidebar .brand-logo');
  for(const role of ['superadmin','admin','user']){
    await mockBackend(page,role);
    await page.goto('/app');
    await expect(logo).toBeVisible();
    await expect(logo).toHaveAttribute('src','/assets/chargevisor-login-white.png');
    await expect.poll(()=>logo.evaluate(img=>[img.complete,img.naturalWidth,img.naturalHeight])).toEqual([true,1962,801]);
    await expect(logo).toHaveCSS('object-fit','contain');
    await expect(logo).toHaveCSS('transform','matrix(1.2, 0, 0, 1.2, 0, 0)');
    expect(await logo.evaluate(img=>img.getBoundingClientRect().width/img.offsetWidth)).toBeCloseTo(1.2,1);
    await page.unroute('**/api/**');
  }
  await page.goto('/index.html');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute('src','/assets/chargevisor-login-white.png');
  await expect.poll(()=>logo.evaluate(img=>[img.naturalWidth,img.naturalHeight])).toEqual([1962,801]);
});

test('PDF report uses the same original wordmark without changing premium gating',async({page})=>{
  await mockBackend(page,'admin');
  await page.goto('/app');
  await expect(page.locator('.sidebar .brand-logo')).toBeVisible();
  const download=page.waitForEvent('download');
  const drawn=await page.evaluate(async()=>{
    const prototype=CanvasRenderingContext2D.prototype;
    const original=prototype.drawImage;
    const images=[];
    prototype.drawImage=function(source,...args){
      if(source instanceof HTMLImageElement)images.push({
        path:new URL(source.src).pathname,width:source.naturalWidth,height:source.naturalHeight,
        targetWidth:args[2],targetHeight:args[3]
      });
      return original.call(this,source,...args);
    };
    try{
      await globalThis.ChargeVisorExports.exportPDF({live:true,company:'Synthetic logo test',rows:[]});
      return images;
    }finally{prototype.drawImage=original;}
  });
  expect(drawn).toHaveLength(1);
  expect(drawn[0]).toMatchObject({path:'/assets/chargevisor-login-white.png',width:1962,height:801});
  expect(drawn[0].targetWidth/drawn[0].targetHeight).toBeCloseTo(1962/801,5);
  const file=await download;
  const pdf=await readFile(await file.path(),'latin1');
  expect(pdf).toContain('/Subtype /Image /Width 512 /Height 160');
  expect(pdf).toContain('/Logo Do Q');
});


test('Failed, malformed and recovered live polling preserves design and never claims stale online status',async({page})=>{
  await page.addInitScript(()=>{
    const interval=window.setInterval.bind(window);
    window.setInterval=(callback,ms,...args)=>{
      if(ms===12000){window.__cvTestLiveTick=callback;return 123456;}
      return interval(callback,ms,...args);
    };
  });
  await mockBackend(page,'superadmin','individual');
  const structure=mockOverview(A,'individual');
  structure.stations[0].is_simulator=false;
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  let mode='ok';
  await page.route('**/api/ocpp/live?**',route=>{
    if(mode==='503')return route.fulfill({status:503,json:{error:'Temporary outage'}});
    if(mode==='malformed')return route.fulfill({json:{unexpected:true}});
    return route.fulfill({json:{
      live:[{station_id:STATION,identity:'cvci000001',connected:true}],
      connectors:[{station_id:STATION,identity:'cvci000001',connector_id:1,status:'Charging',
        power_w:11040,power_updated_at:new Date().toISOString()}],
      transactions:[{point_id:POINT,remote_paused:false}]
    }});
  });
  await page.goto('/app');
  const banner=page.locator('.cv-overview-status');
  const row=page.locator('.point-row').filter({hasText:'Stellplatz A1'});
  await expect(banner).toContainText('Alles OK');
  await expect(row.locator('.cv-point-power')).toHaveText('11,04 kW');
  await expect(row.getByRole('button',{name:'Ladevorgang pausieren'})).toBeVisible();
  await page.evaluate(()=>{window.__cvImage=document.querySelector('.point-row .lumina-preview img');});
  for(const failure of ['503','malformed']){
    mode=failure;
    await page.evaluate(()=>window.__cvTestLiveTick());
    await expect(banner).toContainText('Live-Daten momentan nicht verfügbar');
    await expect(banner).not.toContainText('Alles OK');
    await expect(row.locator('.cv-point-status')).toContainText('Unbekannt');
    await expect(row.locator('.cv-point-power')).toHaveCount(0);
    await expect(row.locator('.cv-point-controls button')).toHaveCount(0);
    await expect(page.locator('#analyticsTotal')).toHaveText('–');
    expect(await page.evaluate(()=>window.__cvImage===document.querySelector('.point-row .lumina-preview img'))).toBe(true);
    mode='ok';
    await page.evaluate(()=>window.__cvTestLiveTick());
    await expect(banner).toContainText('Alles OK');
    await expect(row.locator('.cv-point-power')).toHaveText('11,04 kW');
  }
  await page.locator('#nav [data-page="sites"]').click();
  mode='503';
  await page.evaluate(()=>window.__cvTestLiveTick());
  await expect(page.locator('#content [role="status"]')).toContainText('Live-Daten momentan nicht verfügbar');
  mode='ok';
  await page.evaluate(()=>window.__cvTestLiveTick());
  await expect(page.locator('#content [role="status"]')).toHaveCount(0);
  await expect(row.locator('.cv-point-status')).toContainText('Lädt');
});


test('Superadmin can recover an inconsistent owned pause in existing technical details without changing regular charging controls',async({page})=>{
  await mockBackend(page,'superadmin','individual');
  const structure=mockOverview(A,'individual');
  structure.stations[0].is_simulator=false;
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  let paused=true,status='Charging',commands=[];
  await page.route('**/api/ocpp/live?**',route=>route.fulfill({json:{
    live:[{station_id:STATION,identity:'cvci000001',connected:true}],
    connectors:[{station_id:STATION,identity:'cvci000001',connector_id:1,status,
      power_w:1320,power_updated_at:new Date().toISOString()}],
    transactions:[{point_id:POINT,remote_paused:paused}]
  }}));
  await page.route('**/api/ocpp/control',route=>{
    commands.push(route.request().postDataJSON());
    paused=false;
    return route.fulfill({json:{status:'Accepted'}});
  });
  await page.goto('/app');
  await page.locator('#nav [data-page="sites"]').click();
  const row=page.locator('.point-row').filter({hasText:'Stellplatz A1'});
  await expect(row.locator('.cv-point-controls button')).toHaveCount(1);
  await expect(row.getByRole('button',{name:'Ladevorgang pausieren'})).toBeVisible();
  await row.locator('[data-expand]').click();
  const recovery=page.getByRole('button',{name:'ChargeVisor-Pausenprofil aufheben'});
  await expect(recovery).toBeVisible();
  let diagnostics=0;
  await page.route('**/api/ocpp/composite-schedule',route=>{
    diagnostics++;
    expect(route.request().postDataJSON().pointId).toBe(POINT);
    return route.fulfill({json:{connectorId:1,diagnostic:{
      status:'NotSupported',reported:false,periods:[],unit:null,
      current:{sampleMs:Date.now(),offeredA:6,importedA:{L1:5.9}},
      configuration:[{key:'MeterValuesSampledData',value:'Current.Offered,Current.Import'}]
    }}});
  });
  await page.getByRole('button',{name:'OCPP-Ladeprofil prüfen'}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Von Wallbox angeboten');
  await expect(dialog).toContainText('6 A');
  await expect(dialog).toContainText('L1: 5.9 A');
  await expect(dialog).toContainText('Keine Änderung an Ladestrom');
  await dialog.getByRole('button',{name:'Schließen'}).click();
  expect(diagnostics).toBe(1);
  expect(commands).toHaveLength(0);
  await recovery.click();
  await expect.poll(()=>commands.length).toBe(1);
  expect(commands[0].pointId).toBe(POINT);
  expect(commands[0].command).toBe('resume');
  await expect(recovery).toHaveCount(0);
  await expect(row.locator('.cv-point-controls button')).toHaveCount(1);
  await expect(row.getByRole('button',{name:'Ladevorgang pausieren'})).toBeVisible();
  status='SuspendedEVSE';
  await page.reload();
  await page.locator('#nav [data-page="sites"]').click();
  await expect(row.locator('.cv-point-status')).toContainText('Durch Wallbox unterbrochen');
  await expect(row.locator('.cv-point-controls button')).toHaveCount(1);
  await expect(row.getByRole('button',{name:'Ladevorgang stoppen'})).toBeVisible();
  expect(commands).toHaveLength(1);

});


test('only superadmin can request and download a received Lumina diagnosis',async({page})=>{
  await mockBackend(page,'superadmin','individual');
  const structure=mockOverview(A,'individual');
  structure.stations[0].is_simulator=false;
  await page.route('**/api/structure/overview?**',route=>route.fulfill({json:structure}));
  await page.route('**/api/ocpp/live?**',route=>route.fulfill({json:{
    live:[{station_id:STATION,identity:'cvci000001',connected:true,vendor:'Enelion',model:'Lumina'}],
    connectors:[{station_id:STATION,identity:'cvci000001',connector_id:1,status:'Available'}],
    transactions:[]
  }}));
  let requests=0,refreshes=0;
  const job={id:'11111111-2222-3333-4444-555555555555',state:'awaiting_upload',bytes:0,expiresAt:new Date(Date.now()+900000).toISOString()};
  await page.route('**/api/ocpp/diagnostics',route=>{
    requests++;
    expect(route.request().postDataJSON().pointId).toBe(POINT);
    return route.fulfill({json:job});
  });
  await page.route('**/api/ocpp/diagnostics?**',route=>{
    refreshes++;
    return route.fulfill({json:refreshes===1?{...job,state:'uploading',chargerStatus:'Uploading'}:refreshes===2?{...job,state:'reported_uploaded',chargerStatus:'Uploaded'}:{...job,state:'received',bytes:1234}});
  });
  await page.goto('/app');
  await page.locator('#nav [data-page="sites"]').click();
  const row=page.locator('.point-row').filter({hasText:'Stellplatz A1'});
  await row.locator('[data-expand]').click();
  // Technical details render as a sibling of the compact point row.
  await page.getByRole('button',{name:'Diagnosepaket anfordern'}).click();
  await expect(page.getByRole('dialog')).toContainText('Nur GetDiagnostics');
  expect(requests).toBe(0);
  await page.getByRole('dialog').getByRole('button',{name:'Anfordern',exact:true}).click();
  await expect(page.getByRole('dialog')).toContainText('Noch kein Archiv empfangen');
  await expect(page.getByRole('link',{name:'Diagnosepaket herunterladen'})).toHaveCount(0);
  await page.getByRole('button',{name:'Status prüfen'}).click();
  await expect(page.getByRole('dialog')).toContainText('Wallbox meldet: Upload läuft.');
  await page.getByRole('button',{name:'Status prüfen'}).click();
  await expect(page.getByRole('dialog')).toContainText('Wallbox meldet Uploaded, aber kein Archiv empfangen.');
  await expect(page.getByRole('link',{name:'Diagnosepaket herunterladen'})).toHaveCount(0);
  await page.getByRole('button',{name:'Status prüfen'}).click();
  await expect(page.getByRole('dialog')).toContainText('1234 Bytes');
  await expect(page.getByRole('link',{name:'Diagnosepaket herunterladen'})).toHaveAttribute('href',/download=1$/);
  expect(requests).toBe(1);expect(refreshes).toBe(3);
});

test('Superadmin configures site load management with per-phase limits, then verifies and enables it',async({page})=>{
  await mockBackend(page);
  let plans=[];
  await page.route('**/api/load-management**',async route=>{
    const body=route.request().postData()?route.request().postDataJSON():null;
    if(body?.action==='save'){
      expect(body.siteLimitA).toEqual([32,30,28]);
      expect(body.groups[0]).toMatchObject({name:'Gemeinsamer Abgang',stationIds:[STATION],limitA:[32,25,32]});
      plans=[{siteId:SITE,state:'draft',status:'draft',revision:1,groups:body.groups,siteLimitA:body.siteLimitA}];
    }
    if(body?.action==='check')plans[0].checkedAt=new Date().toISOString();
    if(body?.action==='enable'){
      expect(body.confirmed).toBe(true);
      Object.assign(plans[0],{state:'arming',status:'arming',revision:2});
    }
    const checks=body?.action==='check'?[{identity:'cvci000001',warnings:['OCPP meldet 2 Connectoren. In ChargeVisor eingerichtet: 3.'],
      details:['ChargeVisor verwendet für das gemeinsame Ladeprofil Stufe 0.']}]:undefined;
    await route.fulfill({json:{plans,checks}});
  });
  await page.goto('/app');
  await page.locator('[data-page="sites"]').click();
  await page.getByRole('button',{name:'Lastmanagement einrichten'}).click();
  const form=page.getByRole('dialog',{name:'Lastmanagement · Tiefgarage Test'});
  await expect(form).toBeVisible();
  await form.getByRole('checkbox',{name:'Zusätzliches Standortlimit'}).check();
  for(const [i,value] of ['32','30','28'].entries())
    await form.locator('[data-site-limit] input').nth(i).fill(value);
  await form.getByLabel('Name der Ladegruppe').fill('Gemeinsamer Abgang');
  const group=form.locator('[data-load-group]');
  const groupPower=group.locator('[data-load-power]');
  await expect(groupPower).toBeHidden();
  for(const [i,value] of ['32','25','32'].entries())
    await group.locator('[name="phaseLimit"]').nth(i).fill(value);
  await expect(groupPower).toHaveText('≈ 17,3 kW · 25 A je Phase (dreiphasig)');
  await expect(form.locator('[data-site-limit] [data-load-power]')).toHaveText('≈ 19,3 kW · 28 A je Phase (dreiphasig)');
  await form.getByRole('button',{name:'Einstellungen speichern'}).click();
  await expect(form.getByText('Gespeichert · Lastmanagement aus')).toBeVisible();
  await expect(form.getByRole('button',{name:'OCPP prüfen'})).toBeVisible();
  await form.getByRole('button',{name:'OCPP prüfen'}).click();
  await expect(form.getByText('cvci000001 · OCPP-Prüfung bestanden')).toBeVisible();
  await expect(form.getByText('OCPP meldet 2 Connectoren. In ChargeVisor eingerichtet: 3.')).toBeVisible();
  await expect(form.getByText('ChargeVisor verwendet für das gemeinsame Ladeprofil Stufe 0.')).toBeVisible();
  await form.getByRole('checkbox',{name:/Anschlussgrenzen/}).check();
  await page.screenshot({path:'ui-regression-load-management-setup.png',animations:'disabled'});
  await form.getByRole('button',{name:'Lastmanagement aktivieren'}).click();
  await expect(form).toHaveCount(0);
  await expect(page.locator('.cv-load-summary')).toContainText('Lastmanagement wird eingerichtet');
});

test('Customer admin reads current load management at its site without any controls',async({page})=>{
  await mockBackend(page,'admin');
  let managed=false;
  await page.route('**/api/ocpp/live**',async route=>{
    const station={station_id:STATION,identity:'cvci000001',connected:true,simulated:true,
      last_seen:new Date().toISOString()};
    const connectors=['Charging','SuspendedEVSE','Available'].map((status,i)=>({
      ...station,connector_id:i+1,status,energy_wh:3200
    }));
    await route.fulfill({json:{live:[station],connectors,loadManagement:managed?[{siteId:SITE,status:'active',
      siteLimitA:null,groups:[{name:'Gemeinsamer Abgang',limitA:[32,32,32],stationIds:[STATION],
        reservedA:16,waiting:1}]}]:[]}});
  });
  await page.goto('/app');
  await page.locator('[data-page="sites"]').click();
  await expect(page.locator(LUMINA_IMAGE).first()).toBeVisible();
  await expect(page.locator('.cv-load-summary')).toHaveCount(0);
  await page.screenshot({path:'ui-regression-load-management-before.png',animations:'disabled'});
  managed=true;
  await page.reload();
  await page.locator('[data-page="sites"]').click();
  const status=page.locator('.cv-load-summary');
  await expect(status).toContainText('Lastmanagement aktiv');
  await expect(status).toContainText('1 Ladepunkt wartet auf Leistung');
  await expect(status).toContainText('≈ 22,1 kW · 32 A je Phase (dreiphasig)');
  await expect(page.locator('[data-load-management]')).toHaveCount(0);
  await expect(page.locator('.station-group-title')).toContainText('Ladegruppe Gemeinsamer Abgang');
  await expect(page.locator(LUMINA_IMAGE).first()).toBeVisible();
  await page.screenshot({path:'ui-regression-load-management-admin.png',animations:'disabled'});
});
