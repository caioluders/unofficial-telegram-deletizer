import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobalStore,runGlobalRule,globalRuleDue,validGlobalRule,idleCheckMs,BACKLOG_RETRY_MS} from '../src/global-automation.js';
import {createAutomationStore,CHECK_INTERVAL_MS} from '../src/automation.js';
const start=1700000000,week=604800;
const peers=[{id:'55',kind:'basic',title:'Group',accountId:'42'},{id:'channel:66',kind:'supergroup',title:'Supergroup',accountId:'42'},{id:'user:77',kind:'private',title:'Person',accountId:'42'}];
function memory(){let tail=Promise.resolve();const values={};const storage={get:async key=>structuredClone(key===null?values:{[key]:values[key]}),set:async patch=>Object.assign(values,structuredClone(patch))};const locks={request:(_key,fn)=>{const result=tail.then(fn);tail=result.catch(()=>{});return result;}};return{values,storage,locks,store:createGlobalStore(storage,locks),individual:createAutomationStore(storage,locks)};}
const message=(id,peerId='55',change={})=>({id,peerId,kind:'message',date:start+1,senderId:'42',...change});
function fixture(rows=[]){
 let messages=rows;const calls=[],reads=[];let chats=[...peers];
 return{calls,reads,remaining:()=>messages,addChat:chat=>chats.push(chat),
 listGroups:async()=>chats.filter(g=>g.kind!=='private'),getPrivateChats:()=>chats.filter(g=>g.kind==='private'),
 getGroup:async id=>{reads.push(id);return chats.find(g=>g.id===id);},getPrivateChat:async id=>{reads.push(id);return chats.find(g=>g.id===id);},
searchMessages:async(id,o)=>({messages:messages.filter(m=>m.peerId===id&&(m.senderId==='42'||m.kind==='service')&&m.id>o.minId&&m.date>o.minDate&&m.date<o.maxDate&&(!o.offsetId||m.id<o.offsetId)).sort((a,b)=>b.id-a.id).slice(0,o.limit)}),
 deleteMessages:async(id,ids,revoke)=>{assert.equal(revoke,true);calls.push({id,ids});messages=messages.filter(m=>m.peerId!==id||!ids.includes(m.id));},
 clearOwnHistory:async()=>{throw new Error('Unbounded deletion must never run');}};
}
test('global enable is read-only and replaces individual timers while preserving pending boundaries',async()=>{
 const memoryState=memory(),api=fixture();
 const g=await api.getGroup('55'),individual={version:1,revision:'r1',group:{id:g.id,title:g.title,kind:g.kind,accountId:g.accountId},retention:86400,startId:0,startDate:start-86400,enabled:true,paused:false,status:'scheduled',nextCheckAt:start*1000,acceptedTotal:0,lastAccepted:0,lastCheckAt:null,lastError:null};await memoryState.individual.put(individual);
 const global=await memoryState.store.enable('42',week,start*1000);
 assert.equal(validGlobalRule(global),true);assert.equal((await memoryState.individual.get('42','55')).enabled,false);assert.deepEqual(global.boundaries['55'],{startId:0,startDate:start-86400});assert.equal(api.calls.length,0);
 assert.equal(globalRuleDue(global,(start+week-86400+1)*1000),true);assert.equal(globalRuleDue(global,start*1000,true),false);
});
test('global one-week catch-up after 10.5 days keeps other senders, young and pre-enable messages across all peer types',async()=>{
 const {store}=memory();await store.enable('42',week,start*1000);
 const older=peers.map((g,i)=>message(10+i,g.id));
 const kept=[message(20,'user:77',{senderId:'77'}),message(21,'user:77',{date:start+5*86400}),message(22,'55',{date:start-1}),message(23,'channel:66',{senderId:null}),message(24,'55',{date:start+302400})];
 const api=fixture([...older,...kept]);const result=await runGlobalRule(api,'42',store,{now:()=>(start+907200)*1000});
 assert.equal(result.accepted,3);assert.deepEqual(api.remaining(),kept);assert.equal(api.calls.length,3);assert.equal((await store.get('42')).acceptedTotal,3);
});
test('global discovers new chats later and uses original enablement time, not discovery time',async()=>{
 const state=memory();await state.store.enable('42',60,start*1000);const api=fixture([message(1,'user:99')]);
 await runGlobalRule(api,'42',state.store,{now:()=>(start+120)*1000});assert.equal(api.calls.length,0);
 api.addChat({id:'user:99',kind:'private',title:'New person',accountId:'42'});
 const restored=createGlobalStore(state.storage,state.locks);
 await runGlobalRule(api,'42',restored,{now:()=>(start+120)*1000+CHECK_INTERVAL_MS});assert.deepEqual(api.calls,[{id:'user:99',ids:[1]}]);
});
test('persisted chat cursor rotates through the whole list and does not starve the last chat',async()=>{
 const state=memory();await state.store.enable('42',60,start*1000);const api=fixture(peers.map((g,i)=>message(i+1,g.id)));
 for(let n=0;n<3;n++)await runGlobalRule(api,'42',createGlobalStore(state.storage,state.locks),{force:true,maxPeers:1,now:()=>(start+120)*1000});
 assert.deepEqual(api.calls.map(c=>c.id),peers.map(g=>g.id));assert.equal(api.remaining().length,0);
});
test('known inactive chats do not consume per-chat checks ahead of eligible chats',async()=>{
 const {store}=memory();await store.enable('42',60,start*1000);const api=fixture([message(1,'user:99')]);
 api.listGroups=async()=>Array.from({length:100},(_,i)=>({id:String(i+100),kind:'basic',title:'Old',accountId:'42',lastMessageAt:start-1}));
 api.getPrivateChats=()=>[{id:'user:99',kind:'private',title:'New person',accountId:'42',lastMessageAt:start+1}];api.getPrivateChat=async()=>api.getPrivateChats()[0];
 await runGlobalRule(api,'42',store,{maxPeers:1,now:()=>(start+120)*1000});assert.deepEqual(api.calls,[{id:'user:99',ids:[1]}]);assert.equal(api.reads.length,0);
});
test('pagination cursor survives a service-only page and reaches older eligible messages on a later check',async()=>{
 const {store}=memory();await store.enable('42',60,start*1000);const api=fixture([...Array.from({length:100},(_,i)=>message(200-i,'55',{kind:'service',senderId:null})),message(99)]);
 await runGlobalRule(api,'42',store,{maxPages:1,now:()=>(start+120)*1000});assert.equal(api.calls.length,0);assert.equal((await store.get('42')).offsets['55'],101);
 await runGlobalRule(api,'42',store,{maxPages:1,force:true,now:()=>(start+120)*1000});assert.deepEqual(api.calls,[{id:'55',ids:[99]}]);
});
test('wrong sender blocks only that chat; disable stops later deletion and stale writes cannot resurrect the rule',async()=>{
 const {store}=memory();const rule=await store.enable('42',60,start*1000);const api=fixture([message(2,'channel:66')]);const original=api.searchMessages;
 api.searchMessages=async(id,o)=>id==='55'?{messages:[message(3,'55',{senderId:'7'})]}:original(id,o);
 await runGlobalRule(api,'42',store,{now:()=>(start+120)*1000});assert.equal(api.calls.length,1);assert.ok((await store.get('42')).blocked['55']);
 await store.disable('42');assert.equal(await store.update(rule,{acceptedTotal:999}),false);assert.equal((await runGlobalRule(api,'42',store,{force:true})).accepted,0);
});
test('disable during a search prevents deletion; in-flight acknowledged deletion is counted before Stop',async()=>{
 for(const inFlight of [false,true]){
  const {store}=memory();await store.enable('42',60,start*1000);const api=fixture([message(1)]),controller=new AbortController();
  const search=api.searchMessages,del=api.deleteMessages;
  if(!inFlight)api.searchMessages=async(...args)=>{const result=await search(...args);await store.disable('42');return result;};
  else api.deleteMessages=async(...args)=>{await del(...args);controller.abort();};
  await assert.rejects(runGlobalRule(api,'42',store,{signal:controller.signal,now:()=>(start+120)*1000}),{name:'AbortError'});
  assert.equal(api.calls.length,inFlight?1:0);assert.equal((await store.get('42')).acceptedTotal,inFlight?1:0);
 }
});
test('global timer changes retain scope but reset pagination; re-enabling starts a fresh scope',async()=>{
 const {store}=memory();let rule=await store.enable('42',60,start*1000);await store.update(rule,{offsets:{'55':100}});
 rule=await store.configure(rule,week,{now:(start+1)*1000});assert.equal(rule.startDate,start);assert.deepEqual(rule.offsets,{});
 await store.disable('42');rule=await store.enable('42',week,(start+100)*1000);assert.equal(rule.startDate,start+100);assert.deepEqual(rule.boundaries,{});
});
test('global checks reuse the fresh chat list instead of a second lookup per chat',async()=>{
 const {store}=memory();await store.enable('42',week,start*1000);
 const api=fixture(peers.map((g,i)=>message(10+i,g.id)));
 await runGlobalRule(api,'42',store,{now:()=>(start+907200)*1000});
 assert.equal(api.calls.length,3);assert.deepEqual(api.reads,[]);
});
test('a time budget stops before the next chat and schedules a quick follow-up check',async()=>{
 const {store}=memory();await store.enable('42',week,start*1000);
 const api=fixture(peers.map((g,i)=>message(10+i,g.id)));
 let time=0;const clock=()=>time;const original=api.deleteMessages;api.deleteMessages=async(...args)=>{time+=1000;return original(...args);};
 const now=(start+907200)*1000;
 const first=await runGlobalRule(api,'42',store,{now:()=>now,budgetMs:1000,clock});
 assert.equal(first.more,true);assert.equal(api.calls.length,1);
 assert.equal((await store.get('42')).nextCheckAt,now+BACKLOG_RETRY_MS);
 time=0;await runGlobalRule(api,'42',store,{now:()=>now+BACKLOG_RETRY_MS,clock,force:true});
 assert.equal(api.calls.length,3);
});
test('idle checks follow short timers but never exceed the standard interval',()=>{
 assert.equal(idleCheckMs(60),60000);assert.equal(idleCheckMs(3600),900000);assert.equal(idleCheckMs(86400),CHECK_INTERVAL_MS);
});
test('skipped chats are recorded with their title for the page to show',async()=>{
 const {store}=memory();await store.enable('42',week,start*1000);
 const api=fixture([message(10,'55')]);api.deleteMessages=async()=>{throw {errorMessage:'CHAT_WRITE_FORBIDDEN'};};
 await runGlobalRule(api,'42',store,{now:()=>(start+907200)*1000});
 assert.deepEqual((await store.get('42')).blocked,{'55':'Group: CHAT_WRITE_FORBIDDEN'});
});
test('auto-delete never touches kept chats, even when kept mid-pass',async()=>{
 const {store}=memory();await store.enable('42',week,start*1000);
 const api=fixture(peers.map((g,i)=>message(10+i,g.id)));
 let kept={'user:77':'Person'};
 const original=api.deleteMessages;api.deleteMessages=async(...a)=>{await original(...a);kept={...kept,'channel:66':'Supergroup'};};
 await runGlobalRule(api,'42',store,{now:()=>(start+907200)*1000,getKept:async()=>kept});
 assert.deepEqual(api.calls.map(c=>c.id),['55']);
});
