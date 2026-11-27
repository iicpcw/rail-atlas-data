const fs=require('node:fs'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),out=path.join(root,'data/timetable-history');
const API='https://api.raillog.top/api/train-timetables';
const prefixes=[...'GDCZTKSPYL',...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].filter((v,i,a)=>a.indexOf(v)===i);
const read=(f,fallback)=>fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):fallback;
function write(f,data){fs.writeFileSync(f+'.tmp',JSON.stringify(data));fs.renameSync(f+'.tmp',f)}
function normalize(data,code){
 if(!Array.isArray(data.stops)||data.stops.length<2)throw Error('Incomplete timetable: '+code);
 const id=data.train_codes||code;
 const stops=data.stops.map(s=>{if(!s.station_name?.trim())throw Error('Empty station: '+code);const a=Number(s.arrive_day_diff||0),d=Number(s.start_day_diff??a);if(!Number.isInteger(a)||a<0||!Number.isInteger(d)||d<0)throw Error('Invalid day offset: '+code);return[s.station_name,s.arrive_time||'',s.start_time||'',a,d,s.anomaly||'',s.mileage??null]});
 return{id,codes:id.split('/'),stops};
}
async function main(){
 fs.mkdirSync(out,{recursive:true});
 const seconds=Number(process.env.CACHE_SECONDS||process.argv[2]||300);
 if(!Number.isFinite(seconds)||seconds<0||seconds>18000)throw Error('Invalid duration');
 const deadline=Date.now()+seconds*1000,mp=path.join(out,'index.json'),sp=path.join(out,'progress.json');
 const meta=read(mp,{schema:1,snapshots:[]}),state=read(sp,{versions:{}}),snapshots=new Map(meta.snapshots.map(s=>[s.id,s])),books=new Map();
 let last=0,added=0,catalogs=0,error=null,versions=meta.queuedVersions||[];
 async function get(suffix){await new Promise(r=>setTimeout(r,Math.max(0,1200-(Date.now()-last))));last=Date.now();const r=await fetch(API+suffix,{headers:{'User-Agent':'rail-atlas-public-history-cache'},signal:AbortSignal.timeout(25000)});if(!r.ok)throw Error('RailLog HTTP '+r.status+' '+suffix);return r.json()}
 function book(v){if(books.has(v))return books.get(v);const s=snapshots.get(v);let rows=[];if(s){const raw=zlib.gunzipSync(fs.readFileSync(path.join(out,s.file)));if(crypto.createHash('sha256').update(raw).digest('hex')!==s.sha256)throw Error('Checksum mismatch '+v);rows=JSON.parse(raw).records}const b=new Map(rows.map(r=>[r.id,r]));books.set(v,b);return b}
 function checkpoint(){
  for(const [version,b] of books){if(!b.size)continue;const records=[...b.values()],index={};records.forEach((r,i)=>r.codes.forEach(c=>(index[c]??=[]).push(i)));const raw=Buffer.from(JSON.stringify({schema:1,records,index})),sha256=crypto.createHash('sha256').update(raw).digest('hex'),file=sha256+'.json.gz';fs.writeFileSync(path.join(out,file),zlib.gzipSync(raw));const e=state.versions[version];snapshots.set(version,{id:version,date:version,source:'RailLog',base:'data/timetable-history/',file,sha256,trains:Object.keys(index).length,schedules:records.length,codes:Object.keys(index).sort(),complete:e.complete||false,enumerated:e.trains.length,prefixesEnumerated:e.prefixes.length})}
  const complete=versions.length>0&&versions.every(v=>state.versions[v]?.complete);
  Object.assign(meta,{schema:1,generatedAt:new Date().toISOString(),snapshots:[...snapshots.values()],queuedVersions:versions,lastError:error,complete,lastRun:{added,catalogs}});
  write(mp,meta);write(sp,state);
  const keep=new Set(meta.snapshots.map(s=>s.file));for(const f of fs.readdirSync(out))if(/^[a-f0-9]{64}\.json\.gz$/.test(f)&&!keep.has(f))fs.unlinkSync(path.join(out,f));
 }
 try{
  if(seconds===0){for(const v of Object.keys(state.versions))book(v);return}
  const available=await get('/versions');if(!Array.isArray(available))throw Error('Invalid version list');
  versions=available.filter(v=>/^\d{4}\.\d{2}\.\d{2}$/.test(v)&&v>='2019.01.01'&&v<=new Date().toISOString().slice(0,10).replaceAll('-','.')).sort();
  if(!versions.length)throw Error('No historical versions returned');
  outer:for(const version of versions){
   const e=state.versions[version]??={prefixes:[],trains:[],done:[]};const b=book(version);
   // Reconcile checkpoints against actual cached records, not a list of requested codes.
   e.done=e.done.filter(c=>b.has(c));e.complete=false;
   for(const prefix of prefixes){if(e.prefixes.includes(prefix))continue;if(Date.now()>=deadline)break outer;
    const d=await get('/search?'+new URLSearchParams({trainNumber:prefix,version}));if(!Array.isArray(d.trains))throw Error('Invalid catalog '+version);
    e.trains=[...new Set([...e.trains,...d.trains.map(t=>t.train_codes).filter(Boolean)])].sort();e.prefixes.push(prefix);catalogs++;
   }
   const done=new Set(e.done);
   for(const code of e.trains){if(done.has(code))continue;if(Date.now()>=deadline)break outer;const row=normalize(await get('?'+new URLSearchParams({trainNumber:code,version})),code);
    if(row.id!==code)throw Error('Unexpected train identity '+code+' -> '+row.id);
    b.set(row.id,row);e.done.push(code);done.add(code);added++;if(added%100===0){checkpoint();console.log('Saved '+added+' additional schedules')}
   }
   e.complete=e.prefixes.length===prefixes.length&&e.trains.length>0&&e.done.length===e.trains.length;
  }
 }catch(e){error=e.message;console.error(error);process.exitCode=1}
 finally{checkpoint();console.log(JSON.stringify({added,catalogs,total:meta.snapshots.reduce((n,s)=>n+s.schedules,0),complete:meta.complete,error}))}
}
module.exports={normalize,prefixes};if(require.main===module)main();
