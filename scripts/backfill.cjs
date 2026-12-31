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
 if(!row.id||!Array.isArray(row.codes)||!row.codes.includes(row.id.split('/')[0])||!Array.isArray(row.stops)||row.stops.length<2)throw Error('Invalid train');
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
function restore(s,dir=folder){
 if(!s)return new Map();
 if(!/^[a-f0-9]{64}$/.test(s.sha256)||s.file!==s.sha256+'.json.gz')throw Error('Bad hash path');
 const raw=zlib.gunzipSync(fs.readFileSync(path.join(dir,s.file)));
 if(sum(raw)!==s.sha256)throw Error('Checksum mismatch '+s.id);
 const book=JSON.parse(raw),rows=new Map();
 for(const [i,r] of book.records.entries()){
  validate(r);rows.set(r.id,r);
  for(const c of r.codes)if(!book.index[c]?.includes(i))throw Error('Missing alias '+c);
 }
 if(rows.size!==s.schedules||book.records.length!==s.schedules||Object.keys(book.index).length!==s.trains)throw Error('Wrong counts');
 return rows;
}
function save(version,book,targets,dir=folder){
 const records=[...book.values()].sort((a,b)=>a.id.localeCompare(b.id,'en')),index=Object.create(null);
 records.forEach((r,i)=>r.codes.forEach(c=>(index[c]??=[]).push(i)));
 const raw=Buffer.from(JSON.stringify({schema:1,records,index}));
 const sha256=sum(raw),file=sha256+'.json.gz';
 const missing=targets.filter(c=>!book.has(c)).length;
 const item={id:version,date:version,source:'RailLog',base:'data/timetable-history/',file,sha256,trains:Object.keys(index).length,schedules:records.length,enumerated:targets.length,missing,complete:targets.length>0&&!missing,prefixesEnumerated:prefixes.length};
 fs.writeFileSync(path.join(dir,file),zlib.gzipSync(raw));
 restore(item,dir);
 return item;
}
function write(file,data){
 const f=path.join(folder,file);
 fs.writeFileSync(f+'.tmp',JSON.stringify(data));fs.renameSync(f+'.tmp',f);
}
async function run(seconds){
 if(!Number.isFinite(seconds)||seconds<1||seconds>14400)throw Error('Invalid batch length');
 const deadline=Date.now()+seconds*1000;
 const meta=JSON.parse(fs.readFileSync(path.join(folder,'index.json')));
 if(meta.complete&&meta.through&&meta.queuedVersions.every(v=>meta.snapshots.some(s=>s.date===v&&s.complete)))return;
 const snapshots=new Map(meta.snapshots.map(s=>[s.date,s]));
 const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10).replaceAll('-','.');
 const through=meta.through||today;
 let requested=0,last=0,added=0,scans=0,failures=0,reason='',queue=meta.queuedVersions||[],processed=0;
 const stop=message=>Object.assign(Error(message),{stop:true});
 async function get(suffix){
  for(let i=0;i<3;i++){
   if(Date.now()>=deadline)throw stop('batch');
   await snooze(Math.max(0,1200-(Date.now()-last)));last=Date.now();requested++;
   try{
    const r=await fetch(API+suffix,{headers:{'User-Agent':'rail-atlas-history/2 (+https://github.com/iicpcw/rail-atlas-data)'},signal:AbortSignal.timeout(20000)});
    if([401,403,429].includes(r.status))throw stop('HTTP '+r.status+'; paused');
    if(!r.ok)throw Object.assign(Error('HTTP '+r.status),{status:r.status});
    return await r.json();
   }catch(e){
    if(e.stop||i===2||e.status<500)throw e;
    await snooze(3000*(i+1));
   }
  }
 }
 const plans=path.join(folder,'catalogs');
 fs.mkdirSync(plans,{recursive:true});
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
  fs.writeFileSync(f,JSON.stringify(list));scans++;return list;
 }
 try{
  const latest=dates(await get('/versions'),through);
  if(!latest.every(v=>stamp.test(v))||!meta.snapshots.every(s=>latest.includes(s.date)))throw Error('Incomplete upstream catalog');
  queue=[...new Set([...latest,...(meta.through?queue:[])])].sort();
  meta.through=through;
  let todo=queue.filter(v=>!snapshots.get(v)?.complete);
  // Give previously interrupted versions priority. Defer isolated broken rows to the next sweep.
  const cursor=todo.indexOf(meta.resume);
  if(cursor>=0)todo=[...todo.slice(cursor),...todo.slice(0,cursor)];
  else todo.sort((a,b)=>Number(snapshots.has(b))-Number(snapshots.has(a)));
  for(const version of todo){
   meta.resume=version;
   const existing=snapshots.get(version);
   const targets=await catalog(version),rows=restore(existing);
   const before=rows.size;
   let consecutive=0;
   try{
    for(const id of targets){
     if(rows.has(id))continue;
     try{
      const data=await get('?'+new URLSearchParams({trainNumber:id,version}));
      rows.set(id,normalize(data,id,version));
      added++;consecutive=0;
      if(added%200===0)console.log(version,rows.size,'/',targets.length);
     }catch(e){
      if(e.stop)throw e;
      failures++;
      if(failures<=10)console.warn(version,id,e.message);
      if(++consecutive>=5)throw stop('Repeated service errors');
     }
    }
    processed++;
   }finally{
    if(rows.size&&(rows.size!==before||!existing||existing.codes)){
     const item=save(version,rows,targets);snapshots.set(version,item);
     if(existing&&existing.file!==item.file&&!Array.from(snapshots.values()).some(s=>s.file===existing.file)){
      // Old validated partial versions remain accessible through Git history.
      fs.unlinkSync(path.join(folder,existing.file));
     }
    }
   }
  }
  delete meta.resume;
 }catch(e){if(e.message!=='batch')reason=e.message}
 const complete=!!meta.through&&queue.length>0&&queue.every(d=>snapshots.get(d)?.complete);
 const idle=added||scans?0:(meta.idleBatches||0)+1;
 const paused=/HTTP (401|403|429)/.test(reason)||idle>=3;
 Object.assign(meta,{schema:1,queuedVersions:queue,complete,generatedAt:new Date().toISOString(),snapshots:[...snapshots.values()].sort((a,b)=>a.date.localeCompare(b.date)),idleBatches:idle,lastError:reason||null,lastRun:{added,requested,scans,failures,processed}});
 write('index.json',meta);
 const report={through:meta.through,complete,paused,added,requested,failures,versions:queue.length,completeVersions:meta.snapshots.filter(s=>s.complete).length,records:meta.snapshots.reduce((n,s)=>n+s.schedules,0),reason};
 console.log(report);
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'~~~json\n'+JSON.stringify(report,null,2)+'\n~~~\n');
 if(process.env.GITHUB_OUTPUT)fs.appendFileSync(process.env.GITHUB_OUTPUT,'again='+(!complete&&!paused)+'\npaused='+paused+'\n');
}
module.exports={dates,validate,normalize,restore,save};
if(require.main===module)run(Number(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1});
