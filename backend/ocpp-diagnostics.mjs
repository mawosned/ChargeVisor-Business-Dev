import {createHash,randomBytes,randomUUID} from 'node:crypto';

// Temporary, upload-only HTTPS capability. No archive bytes, URL tokens or
// charger configuration are written to database, repo or application logs.
// Lumina HTTPS upload compatibility must be verified on a real test charger.
const digest=value=>createHash('sha256').update(value).digest('hex');
const maxBytes=8*1024*1024,ttl=15*60*1000,maxJobs=2;
const send=(res,code,data)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
export function createDiagnosticInbox({pool,bridge,origin,clock=Date.now}){
  let base=null;
  try{const u=new URL(origin);if(u.protocol==='https:'&&u.pathname==='/'&&!u.username&&!u.password&&!u.search&&!u.hash)base=u.origin;}catch{}
  const jobs=new Map(),tokens=new Map();
  function remove(job){jobs.delete(job.id);tokens.delete(job.tokenHash);if(job.data){job.data.fill(0);job.data=null;}}
  function sweep(){for(const job of jobs.values())if(job.expires<=clock())remove(job);}
  const timer=setInterval(sweep,30000);timer.unref?.();
  function describe(job){return {id:job.id,state:job.data?'received':job.error?'failed':job.uploading||job.chargerStatus==='Uploading'?'uploading':job.chargerStatus==='Uploaded'?'reported_uploaded':'awaiting_upload',
    chargerStatus:job.chargerStatus||null,error:job.error||null,receiverError:job.receiverError||null,bytes:job.data?.length||0,expiresAt:new Date(job.expires).toISOString()};}
  // OCPP 1.6 status notifications do not contain a job ID. Correlate only
  // with the single outstanding request on this exact station/tenant.
  // Never treat a charger-reported Uploaded as proof of archive receipt.
  async function refreshStatus(job){
    const {rows:[row]}=await pool.query(
      "SELECT payload->>'status' AS status FROM cv_ocpp_events WHERE tenant_id=$1 AND identity=$2 AND NOT simulated AND action='DiagnosticsStatusNotification' AND created_at >= $3::timestamptz AND payload->>'status' IN ('Uploading','Uploaded','UploadFailed') ORDER BY id DESC LIMIT 1",
      [job.tenantId,job.identity,job.requestedAt]);
    if(!row||jobs.get(job.id)!==job)return;
    job.chargerStatus=row.status;
    if(row.status==='UploadFailed'&&!job.data){
      job.error='UploadFailed: Die Wallbox meldet, dass die Diagnoseübertragung fehlgeschlagen ist.';
      tokens.delete(job.tokenHash);
    }
  }
  async function upload(req,res,path){
    sweep();
    const m=/^\/api\/ocpp\/diagnostic-upload\/([a-f0-9]{64})(?:\/[A-Za-z0-9._-]{1,128})?\/?$/.exec(path);
    if(!m||!['PUT','POST'].includes(req.method))return send(res,404,{error:'Upload nicht verfügbar'});
    const job=jobs.get(tokens.get(digest(m[1])));
    if(!job||job.uploading||job.data||job.error)return send(res,404,{error:'Upload nicht verfügbar'});
    const length=req.headers['content-length'];
    if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>maxBytes||Number(length)<2)){
      job.receiverError='Archivgröße nicht zulässig (max. 8 MiB)';
      return send(res,413,{error:'Datei zu groß oder ungültig'});
    }
    if(/^multipart\//i.test(String(req.headers['content-type']||''))){
      job.receiverError='Multipart-Upload nicht unterstützt';
      return send(res,415,{error:'Nur direkter Archiv-Upload unterstützt'});
    }
    job.uploading=true;
    const chunks=[];let size=0;
    const deadline=setTimeout(()=>req.destroy(),60000);deadline.unref?.();
    try{
      for await(const chunk of req){size+=chunk.length;if(size>maxBytes){job.receiverError='Archiv größer als 8 MiB';req.destroy();return;}chunks.push(chunk);}
      if(job.expires<=clock()||jobs.get(job.id)!==job||job.error)return send(res,410,{error:'Upload abgelaufen'});
      const data=Buffer.concat(chunks,size);
      // Enelion documents .tar.gz. Never unpack untrusted archives on server.
      if(data.length<18||data[0]!==0x1f||data[1]!==0x8b||data[2]!==8){job.receiverError='Empfangene Datei ist kein gzip-Archiv';data.fill(0);return send(res,415,{error:'Kein gzip-Diagnosearchiv'});}
      job.data=data;job.receiverError=null;tokens.delete(job.tokenHash);send(res,201,{received:true});
    }catch{job.receiverError='HTTPS-Upload abgebrochen';if(!res.destroyed&&!res.headersSent)send(res,400,{error:'Upload abgebrochen'});}
    finally{clearTimeout(deadline);job.uploading=false;for(const chunk of chunks)chunk.fill(0);}
  }
  async function handle(req,res,actor,params){
    sweep();
    if(actor.role!=='superadmin'||req.headers['x-cv-preview-user'])return send(res,403,{error:'Nur Walectra darf Diagnosepakete abrufen'});
    if(req.method==='GET'){
      const job=jobs.get(params.get('id'));
      if(!job||params.get('tenantId')!==job.tenantId)return send(res,404,{error:'Diagnoseauftrag nicht gefunden'});
      if(params.get('download')==='1'){
        if(!job.data)return send(res,409,{error:'Noch kein Diagnosepaket empfangen'});
        // Copy before zeroing because the HTTP response owns the buffer until flushed.
        if(job.downloading)return send(res,409,{error:'Download läuft bereits'});
        job.downloading=true;
        const data=Buffer.from(job.data);
        const release=()=>{data.fill(0);job.downloading=false;};
        res.once?.('close',release);
        res.writeHead(200,{'Content-Type':'application/gzip','Content-Disposition':'attachment; filename="lumina-diagnostics.tar.gz"','Content-Length':data.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        res.end(data,release);return;
      }
      await refreshStatus(job);
      return send(res,200,describe(job));
    }
    if(req.method!=='POST')return send(res,405,{error:'Methode nicht unterstützt'});
    if(!base||req.headers.origin!==base||String(req.headers['content-type']||'').split(';')[0]!=='application/json')
      return send(res,403,{error:'HTTPS-Diagnose oder Anfragequelle ungültig'});
    let body;
    try{const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>4096)return send(res,413,{error:'Auftrag zu groß'});chunks.push(chunk);}body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(res,400,{error:'Ungültiger Auftrag'});}
    const {tenantId,pointId}=body||{};
    if(!uuid(tenantId)||!uuid(pointId))return send(res,400,{error:'Kunde und Ladepunkt erforderlich'});
    const {rows:[station]}=await pool.query(
      'SELECT c.identity,c.station_id,c.tenant_id FROM cv_chargepoints p JOIN cv_ocpp_credentials c ON c.identity=p.ocpp_identity AND c.station_id=p.station_id AND c.tenant_id=p.tenant_id JOIN cv_stations s ON s.id=p.station_id AND s.tenant_id=p.tenant_id JOIN cv_tenants t ON t.id=p.tenant_id JOIN cv_ocpp_live l ON l.identity=c.identity AND l.tenant_id=p.tenant_id WHERE p.id=$1 AND p.tenant_id=$2 AND p.enabled AND NOT s.is_simulator AND t.status=\'active\' AND t.deleted_at IS NULL AND l.connected AND lower(l.vendor)=\'enelion\' AND lower(l.model)=\'lumina\'',
      [pointId,tenantId]);
    if(!station)return send(res,404,{error:'Verbundene Lumina nicht gefunden'});
    sweep();
    const existing=[...jobs.values()].find(j=>j.identity===station.identity);
    if(existing){await refreshStatus(existing);return send(res,200,describe(existing));}
    if(jobs.size>=maxJobs)return send(res,429,{error:'Diagnosekapazität belegt'});
    const token=randomBytes(32).toString('hex');
    const job={id:randomUUID(),tokenHash:digest(token),tenantId,identity:station.identity,expires:clock()+ttl,requestedAt:new Date(clock()).toISOString(),data:null,uploading:false,error:null,chargerStatus:null,receiverError:null};
    jobs.set(job.id,job);tokens.set(job.tokenHash,job.id);
    // Fixed trusted origin; no client-supplied destination or OCPP action.
    let outcome;
    try{outcome=await bridge.requestDiagnostics(station,base+'/api/ocpp/diagnostic-upload/'+token+'/');}
    catch{outcome={code:502,error:'Diagnoseauftrag fehlgeschlagen'};}
    if(outcome.code!==200){remove(job);return send(res,outcome.code,{error:outcome.error||'Diagnoseauftrag fehlgeschlagen'});}
    if(!outcome.fileExpected&&!job.data){job.error='Wallbox hat keine Diagnosedatei angekündigt';tokens.delete(job.tokenHash);}
    return send(res,200,describe(job));
  }
  return {upload,handle,close(){clearInterval(timer);for(const job of jobs.values())remove(job);}};
}
