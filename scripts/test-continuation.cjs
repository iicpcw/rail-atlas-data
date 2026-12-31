'use strict';
const {run,restore,eligible,allowedAt}=require('./backfill.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const v='2019.08.15',next='2019.12.05',dir=fs.mkdtempSync(path.join(os.tmpdir(),'train-resume-'));
const file=path.join(dir,'index.json'),read=()=>JSON.parse(fs.readFileSync(file));
const empty=()=>fs.writeFileSync(file,JSON.stringify({schema:1,through:'2027.01.01',snapshots:[]}));
let time=Date.parse('2027-01-01T05:00:00Z'),calls=[],phase='limit',discovery=0;
const clock=()=>time;
const ids=['D111/D114','G1','G2'];
async function fetcher(url){
 const u=new URL(url),version=u.searchParams.get('version'),train=u.searchParams.get('trainNumber');
 if(u.pathname.endsWith('/versions')){discovery++;return Response.json([v,next,'2027.01.03'])}
 if(u.pathname.endsWith('/search'))return Response.json({version,trains:ids.filter(id=>id.startsWith(train)).map(train_codes=>({train_codes}))});
 calls.push([version,train]);
 if(phase==='limit'&&train==='G1')return new Response('',{status:429,headers:{'Retry-After':'7200'}});
 if(phase==='outage')return new Response('',{status:503});
 if(train==='D111/D114')return new Response('',{status:404});
 const train_codes=train==='D111'?'D111/D113':train==='D114'?'D111/D114':train;
 return Response.json({version,train_codes,stops:[{station_name:'A',start_time:'23:59'},{station_name:'B',arrive_time:'01:00',arrive_day_diff:1}]});
}
const batch=(seconds=600)=>run(seconds,{dir,fetcher,sleep:async ms=>{time+=ms},now:clock,reportToActions:false});
(async()=>{
 try{
  empty();
  assert.equal(allowedAt('bad',time),0);
  assert.equal(allowedAt(new Date(time+7000).toUTCString(),time),time+7000);
  let r=await batch();
  assert.equal(r.expected,6);assert.equal(r.missing,5);assert.equal(r.added,1);
  assert.equal(Date.parse(r.retryAt)-time,7200000);
  assert.equal(eligible(read(),time),'waiting');
  const seen=calls.length;
  assert.equal(await batch(),'waiting');assert.equal(calls.length,seen);
  assert.equal(restore(read().snapshots[0],dir).get('D111/D114').stops[1][3],1);
  time=Date.parse(r.retryAt);phase='normal';
  assert.equal(eligible(read(),time),'ready');
  r=await batch(1);
  assert.equal(r.added,1);assert.equal(r.missing,4);assert.equal(r.retryAt,null);
  r=await batch();assert(r.complete);assert.equal(r.missing,0);
  assert.equal(discovery,1);
  assert.equal(eligible(read(),time),'complete');
  assert.equal(calls.filter(([d,t])=>d===v&&t==='D114').length,1);
  assert.equal(await batch(),'complete');
  empty();phase='outage';
  for(let i=0;i<4;i++){
   const r=await batch();assert(!r.complete&&r.retryAt);
   time=Date.parse(r.retryAt);
   assert.equal(eligible(read(),time),'ready');
  }
  phase='normal';assert((await batch()).complete);
  console.log('PASS recovery after throttling, outages, budget end, canonical aliases and final verification');
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
