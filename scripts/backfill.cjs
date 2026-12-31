'use strict';
const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto');
const folder=path.resolve(__dirname,'../data/timetable-history');
const API='https://api.raillog.top/api/train-timetables';
const prefixes=[...new Set('GDCZTKSPYLABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')];
const stamp=/^\d{4}\.\d\d\.\d\d$/;
const sum=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const snooze=ms=>new Promise(ok=>setTimeout(ok,ms));
function dates(list,through){
 if(!Array.isArray(list)||!list.every(v=>stamp.test(v)))throw Error('Invalid version list');
 const vs=[...new Set(list)].filter(v=>v<=through).sort();
 const baseline=vs.filter(v=>v<'2019.01.01').at(-1);
 const result=vs.filter(v=>v>='2019.01.01');
 if(!result.length)throw Error('No current snapshots');
 return baseline?[baseline,...result]:result;
}
function validate(row){
 if(!row.id||!Array.isArray(row.codes)||row.codes.join('/')!==row.id||row.codes.some(c=>!c.trim())||!Array.isArray(row.stops)||row.stops.length<2)throw Error('Invalid train');
 for(const stop of row.stops){
  if(!Array.isArray(stop)||!stop[0]?.trim()||![stop[3],stop[4]].every(n=>Number.isInteger(n)&&n>=0))throw Error('Invalid station or day offset');
 }
}
function normalize(data,id,version){
 if(data.version!==version||data.train_codes!==id||!Array.isArray(data.stops))throw Error('Mismatch '+version+' '+id);
 const stops=data.stops.map(s=>[s.station_name,s.arrive_time||'',s.start_time||'',Number(s.arrive_day_diff??0),Number(s.start_day_diff??s.arrive_day_diff??0),s.anomaly||'',s.mileage??null]);
 const row={id,codes:id.split('/'),stops};
 validate(row);return row;
}
function readSnapshot(s,dir){
 if(!/^[a-f0-9]{64}$/.test(s.sha256)||s.file!==s.sha256+'.json.gz')throw Error('Bad hash path');
 const raw=zlib.gunzipSync(fs.readFileSync(path.join(dir,s.file)));
 if(sum(raw)!==s.sha256)throw Error('Checksum mismatch '+s.id);
 return JSON.parse(raw);
}
function resumeRows(s,dir){
 if(!s)return new Map();
 const rows=new Map(readSnapshot(s,dir).records.map(row=>[row.id,row]));
 if(rows.size!==s.schedules)throw Error('Inconsistent partial snapshot');
 return rows;
}
// Deep audit for explicit diagnostics only. The worker resumes one unfinished edition.
function restore(s,dir=folder){
 if(!s)return new Map();
 const book=readSnapshot(s,dir),rows=new Map();
 if(book.schema!==1||!Array.isArray(book.records)||!book.index)throw Error('Invalid book');
 for(const [i,r] of book.records.entries()){
  validate(r);rows.set(r.id,r);
  for(const c of r.codes)if(!book.index[c]?.includes(i))throw Error('Missing alias '+c);
 }
 if(rows.size!==s.schedules||book.records.length!==s.schedules||Object.keys(book.index).length!==s.trains)throw Error('Wrong counts');
 for(const [code,ids] of Object.entries(book.index)){
  if(!ids.length||ids.some(i=>!Number.isInteger(i)||!book.records[i]?.codes.includes(code)))throw Error('Invalid alias '+code);
 }
 return rows;
}
function save(version,book,targets,dir=folder){
 const records=[...book.values()].sort((a,b)=>a.id.localeCompare(b.id,'en')),index=Object.create(null);
 records.forEach((r,i)=>r.codes.forEach(c=>(index[c]??=[]).push(i)));
 const raw=Buffer.from(JSON.stringify({schema:1,records,index}));
 const sha256=sum(raw),file=sha256+'.json.gz';
 const missing=targets.filter(c=>!book.has(c)).length;
 const item={id:version,date:version,source:'RailLog',base:'data/timetable-history/',file,sha256,trains:Object.keys(index).length,schedules:records.length,enumerated:targets.length,missing,complete:targets.length>0&&!missing,prefixesEnumerated:prefixes.length};
 const bytes=zlib.gzipSync(raw),target=path.join(dir,file);
 fs.writeFileSync(target,bytes);
 if(!fs.readFileSync(target).equals(bytes))throw Error('Incomplete checkpoint '+version);
 return item;
}
function write(file,data,dir=folder){
 const f=path.join(dir,file);
 fs.writeFileSync(f+'.tmp',JSON.stringify(data));fs.renameSync(f+'.tmp',f);
}
function allowedAt(value,now){
 if(!value)return 0;
 const stamp=/^\d+$/.test(value)?now+Number(value)*1000:Date.parse(value);
 return Number.isFinite(stamp)&&stamp>now&&stamp<8.64e15?stamp:0;
}
function eligible(meta,now=Date.now()){
 if(meta.complete&&meta.through&&meta.missing===0&&meta.expected>0&&meta.queuedVersions?.length&&meta.queuedVersions.every(v=>meta.snapshots.some(s=>s.date===v&&s.complete&&s.missing===0&&s.enumerated===meta.catalogs[v])))return 'complete';
 if(meta.retryAt&&Date.parse(meta.retryAt)>now)return 'waiting';
 // Honor access restrictions recorded by the older worker as well.
 if(!meta.retryAt&&/HTTP (401|403|429)/.test(meta.lastError||'')&&Date.parse(meta.generatedAt)+86400000>now)return 'waiting';
 return 'ready';
}
async function run(seconds,{dir=folder,fetcher=fetch,sleep=snooze,now=Date.now,reportToActions=true}={}){
 if(!Number.isFinite(seconds)||seconds<1||seconds>14400)throw Error('Invalid batch length');
 const deadline=now()+seconds*1000;
 const meta=JSON.parse(fs.readFileSync(path.join(dir,'index.json')));
 const state=eligible(meta,now());
 if(state!=='ready'){console.log(state,meta.retryAt||'');return state}
 const snapshots=new Map(meta.snapshots.map(s=>[s.date,s]));
 const today=new Date(now()+8*3600000).toISOString().slice(0,10).replaceAll('-','.');
 const through=meta.through||today;
 let requested=0,last=0,added=0,scans=0,failures=0,reason='',queue=meta.queuedVersions||[],processed=0;
 let retryAfter=0;
 const stop=message=>Object.assign(Error(message),{stop:true});
 async function get(suffix){
  for(let i=0;i<3;i++){
   if(now()>=deadline)throw stop('batch');
   await sleep(Math.max(0,1200-(now()-last)));
   if(now()>=deadline)throw stop('batch');
   last=now();requested++;
   try{
    const r=await fetcher(API+suffix,{headers:{'User-Agent':'rail-atlas-history/2 (+https://github.com/iicpcw/rail-atlas-data)'},signal:AbortSignal.timeout(20000)});
    if(!r.ok){
     retryAfter=allowedAt(r.headers.get('retry-after'),now());
     if([401,403,429].includes(r.status)||retryAfter)throw stop('HTTP '+r.status+'; waiting');
    }
    if(!r.ok)throw Object.assign(Error('HTTP '+r.status),{status:r.status});
    return await r.json();
   }catch(e){
    if(e.stop||i===2||e.status<500)throw e;
    await sleep(3000*(i+1));
   }
  }
 }
 const plans=path.join(dir,'catalogs');
 fs.mkdirSync(plans,{recursive:true});
 const counts={...meta.catalogs};
 async function catalog(v){
  const f=path.join(plans,v+'.json');
  if(fs.existsSync(f))return JSON.parse(fs.readFileSync(f));
  const ids=new Set();
  for(const prefix of prefixes){
   const data=await get('/search?'+new URLSearchParams({trainNumber:prefix,version:v}));
   if(data.version!==v||!Array.isArray(data.trains))throw Error('Bad train list '+v);
   for(const item of data.trains){
    if(!item.train_codes?.trim())throw Error('Empty train code');
    ids.add(item.train_codes);
   }
  }
  if(!ids.size)throw Error('No trains '+v);
  const list=[...ids].sort();
  write('catalogs/'+v+'.json',list,dir);scans++;return list;
 }
 async function train(id,version){
  // An alternate number is useful only if the source returns the very same canonical pair.
  const choices=[...new Set([id,...id.split('/')])];
  let failure;
  for(const trainNumber of choices){
   try{
    const data=await get('?'+new URLSearchParams({trainNumber,version}));
    return normalize(data,id,version);
   }catch(e){
    if(e.stop||!(e.status===400||e.status===404||/^(Mismatch |Invalid train)/.test(e.message)))throw e;
    failure=e;
   }
  }
  throw failure;
 }
 try{
  // This is a dated backfill. Reuse the pinned version list and counts after discovery.
  if(!meta.through||!queue.length||!meta.expected){
   const latest=dates(await get('/versions'),through);
   queue=[...new Set([...latest,...(meta.through?queue:[])])].sort();
  }
  if(!meta.snapshots.every(s=>queue.includes(s.date)))throw Error('Unexpected existing snapshot');
  meta.through=through;
  // Build the complete target manifest once. A broken catalog must not starve other editions.
  const targetsByVersion=new Map();
  let catalogErrors=0;
  for(const v of queue){
   const saved=fs.existsSync(path.join(plans,v+'.json'));
   if(saved&&counts[v]>0)continue;
   delete counts[v];
   if(!saved&&catalogErrors>=2)continue;
   let targets;
   try{targets=await catalog(v)}
   catch(e){
    if(e.stop||saved)throw e;
    catalogErrors++;failures++;console.warn('Catalog deferred',v,e.message);continue;
   }
   if(!targets.length||new Set(targets).size!==targets.length)throw Error('Invalid train list '+v);
   counts[v]=targets.length;
   targetsByVersion.set(v,targets);
   // Independently recheck older editions that predate the on-disk catalogs.
   const existing=snapshots.get(v);
   if(existing&&(!saved||existing.enumerated!==targets.length||existing.missing===undefined)){
    const rows=resumeRows(existing,dir),missing=targets.filter(id=>!rows.has(id)).length;
    Object.assign(existing,{enumerated:targets.length,missing,complete:missing===0});
   }
  }
  let todo=queue.filter(v=>counts[v]&&!snapshots.get(v)?.complete);
  // Give previously interrupted versions priority. Defer isolated broken rows to the next sweep.
  const cursor=todo.indexOf(meta.resume);
  if(cursor>=0)todo=[...todo.slice(cursor),...todo.slice(0,cursor)];
  else todo.sort((a,b)=>Number(snapshots.has(b))-Number(snapshots.has(a)));
  for(const version of todo){
   meta.resume=version;
   const existing=snapshots.get(version);
   const targets=targetsByVersion.get(version)||await catalog(version),rows=resumeRows(existing,dir);
   if(targets.length!==counts[version])throw Error('Catalog count changed '+version);
   const before=rows.size;
   let consecutive=0;
   const start=targets.indexOf(meta.nextTrain?.[version]);
   const ordered=start>0?[...targets.slice(start),...targets.slice(0,start)]:targets;
   meta.nextTrain??={};
   try{
    for(const [position,id] of ordered.entries()){
     if(rows.has(id))continue;
     meta.nextTrain[version]=id;
     try{
      rows.set(id,await train(id,version));
      added++;consecutive=0;
      if(added%200===0)console.log(version,rows.size,'/',targets.length);
     }catch(e){
      if(e.stop)throw e;
      failures++;
      if(reportToActions&&failures<=10)console.warn(version,id,e.message);
      if(++consecutive>=5){
       meta.nextTrain[version]=ordered[(position+1)%ordered.length];
       meta.resume=todo[(todo.indexOf(version)+1)%todo.length];
       throw stop('Repeated service errors');
      }
     }
    }
    delete meta.nextTrain[version];
    processed++;
   }finally{
    if(rows.size&&(rows.size!==before||!existing||existing.codes)){
     const item=save(version,rows,targets,dir);snapshots.set(version,item);
     if(existing&&existing.file!==item.file&&!Array.from(snapshots.values()).some(s=>s.file===existing.file)){
      // Old validated partial versions remain accessible through Git history.
      fs.unlinkSync(path.join(dir,existing.file));
     }
    }
   }
  }
  delete meta.resume;
  if(catalogErrors)reason='Incomplete source catalogs';
 }catch(e){if(e.message!=='batch')reason=e.message}
 const complete=!!meta.through&&queue.length>0&&queue.every(d=>counts[d]>0&&snapshots.get(d)?.complete&&snapshots.get(d).enumerated===counts[d]);
 const idle=added||scans?0:(meta.idleBatches||0)+1;
 let delay=0;
 if(!complete&&(idle||reason))delay=Math.min(86400,900*2**Math.min(7,Math.max(0,idle-1)));
 if(/HTTP (401|403)/.test(reason))delay=86400;
 if(/HTTP 429/.test(reason))delay=Math.max(delay,3600);
 const retryAt=delay?new Date(Math.max(now()+delay*1000,retryAfter)).toISOString():null;
 const waiting=!!retryAt;
 const expected=Object.keys(counts).length===queue.length&&queue.length?Object.values(counts).reduce((a,b)=>a+b,0):null;
 const missing=expected===null?null:queue.reduce((n,v)=>n+(snapshots.get(v)?.missing??counts[v]),0);
 Object.assign(meta,{schema:1,queuedVersions:queue,complete,generatedAt:new Date(now()).toISOString(),snapshots:[...snapshots.values()].sort((a,b)=>a.date.localeCompare(b.date)),idleBatches:idle,lastError:reason||null,lastRun:{added,requested,scans,failures,processed},catalogs:counts,expected,missing,retryAt});
 write('index.json',meta,dir);
 const report={through:meta.through,complete,retryAt,added,requested,failures,versions:queue.length,catalogs:Object.keys(counts).length,completeVersions:meta.snapshots.filter(s=>s.complete).length,expected,missing,records:meta.snapshots.reduce((n,s)=>n+s.schedules,0),reason};
 if(reportToActions){
  console.log(report);
  if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'~~~json\n'+JSON.stringify(report,null,2)+'\n~~~\n');
  if(process.env.GITHUB_OUTPUT)fs.appendFileSync(process.env.GITHUB_OUTPUT,'again='+(!complete&&!waiting)+'\n');
 }
 return report;
}
module.exports={dates,validate,normalize,restore,save,run,eligible,allowedAt};
if(require.main===module)run(Number(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1});
