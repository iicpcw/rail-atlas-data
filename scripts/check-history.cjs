const {dates,normalize,restore,save}=require('./backfill.cjs');
const fs=require('node:fs'),assert=require('node:assert/strict'),os=require('node:os'),path=require('node:path');
const meta=require('../data/timetable-history/index.json');
assert.deepEqual(dates(['2017.01.01','2018.11.08','2019.06.28','2027.01.03'],'2027.01.01'),['2018.11.08','2019.06.28']);
const fixture={train_codes:'D1/D4',version:'2021.01.08',stops:[{station_name:'甲',start_time:'23:30'},{station_name:'乙',arrive_day_diff:1,arrive_time:'01:00'}]};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-check-'));
const row=normalize(fixture,'D1/D4',fixture.version);
assert.throws(()=>normalize(fixture,'D1',fixture.version));
assert.throws(()=>normalize({...fixture,stops:[]},'D1/D4',fixture.version));
const partial=save(fixture.version,new Map([[row.id,row]]),['D1/D4','G2'],dir);
assert.equal(partial.complete,false);assert.equal(partial.missing,1);
const restored=restore(partial,dir);assert.deepEqual(restored.get(row.id),row);
restored.set('G2',{...row,id:'G2',codes:['G2']});
const completed=save(fixture.version,restored,['D1/D4','G2'],dir);
assert(completed.complete);assert.equal(completed.trains,3);
assert.throws(()=>restore({...completed,schedules:1},dir));
for(const item of [completed,partial])fs.unlinkSync(path.join(dir,item.file));
fs.rmdirSync(dir);
for(const s of meta.snapshots){
 const rows=restore(s);
 if(s.complete)assert(s.schedules>=s.enumerated);
 const file=path.join(__dirname,'../data/timetable-history/catalogs',s.date+'.json');
 if(fs.existsSync(file)){
  const ids=JSON.parse(fs.readFileSync(file));
  assert.equal(new Set(ids).size,ids.length);
  assert.equal(ids.length,s.enumerated);
  assert.equal(ids.every(i=>rows.has(i)),s.complete);
  if(s.missing!==undefined)assert.equal(s.missing,ids.filter(i=>!rows.has(i)).length);
 }
}
assert.equal(new Set(meta.snapshots.map(s=>s.date)).size,meta.snapshots.length);
if(meta.catalogs){
 const queue=meta.queuedVersions;
 assert(queue.length>0&&new Set(queue).size===queue.length);
 assert(meta.snapshots.every(s=>queue.includes(s.date)));
 assert(Object.keys(meta.catalogs).every(v=>queue.includes(v)));
 for(const v of queue){
  assert(/^\d{4}\.\d\d\.\d\d$/.test(v)&&v<=meta.through);
  const file=path.join(__dirname,'../data/timetable-history/catalogs',v+'.json');
  if(!fs.existsSync(file)){assert(!meta.catalogs[v]);continue}
  const ids=JSON.parse(fs.readFileSync(file));
  assert(ids.length>0&&ids.every(id=>typeof id==='string'&&id.trim()));
  assert.equal(ids.length,new Set(ids).size);
  assert.equal(meta.catalogs[v],ids.length);
 }
 if(queue.every(v=>meta.catalogs[v])){
  assert.equal(meta.expected,queue.reduce((n,v)=>n+meta.catalogs[v],0));
  const remaining=queue.reduce((n,v)=>n+(meta.snapshots.find(s=>s.date===v)?.missing??meta.catalogs[v]),0);
  assert.equal(meta.missing,remaining);
  assert.equal(meta.complete,remaining===0);
 }else assert(!meta.complete&&meta.missing===null&&meta.expected===null);
}
if(meta.complete){
 assert(meta.queuedVersions.length>0&&meta.missing===0);
 assert(meta.queuedVersions.every(d=>meta.catalogs[d]&&meta.snapshots.some(s=>s.date===d&&s.complete&&s.missing===0&&s.enumerated===meta.catalogs[d])));
}
console.log('PASS verified '+meta.snapshots.length+' historical snapshots, aliases, checksums and resume integrity');
