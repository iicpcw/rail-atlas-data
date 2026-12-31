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
  assert.equal(ids.length,s.enumerated);
  assert.equal(ids.every(i=>rows.has(i)),s.complete);
 }
}
assert.equal(new Set(meta.snapshots.map(s=>s.date)).size,meta.snapshots.length);
if(meta.complete)assert(meta.queuedVersions.every(d=>meta.snapshots.some(s=>s.date===d&&s.complete)));
console.log('PASS verified '+meta.snapshots.length+' historical snapshots, aliases, checksums and resume integrity');
