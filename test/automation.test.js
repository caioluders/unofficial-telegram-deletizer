import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomationStore, parseRetention, formatRetention, validRule, ruleDue, runAutoRule, runDueRules, ruleKey, CHECK_INTERVAL_MS } from '../src/automation.js';

const group = { id:'55', kind:'basic', accountId:'42', title:'Group', isAdmin:false };
const start = 1700000000;
const now = () => (start + 86400 + 100) * 1000;
const rule = () => ({version:1, revision:'original', group, startId:100, startDate:start, retention:86400,
  enabled:true, paused:false, acceptedTotal:0, nextCheckAt:0});
const message = (id, change={}) => ({id, kind:'message', peerId:group.id, senderId:'42', date:start+1, ...change});
function fixture(initial = Array.from({length:205},(_,i)=>message(305-i))) {
  let messages=initial;
  const calls=[], searches=[];
  return {calls, searches, remaining:()=>messages,
    getGroup:async()=>group,
    searchMessages:async(id, options)=>{
      searches.push(options);
      return {messages:messages.filter(m=>m.peerId===id && m.senderId==='42' && m.id>options.minId && m.date>options.minDate && m.date<options.maxDate && (!options.offsetId||m.id<options.offsetId)).slice(0,options.limit)};
    },
    deleteMessages:async(id,ids,revoke)=>{calls.push({id,ids,revoke});messages=messages.filter(m=>!ids.includes(m.id));},
  };
}
export function memoryStore() {
  let tail=Promise.resolve(); const values={};
  const locks={request:(_name, action)=>{const promise=tail.then(action);tail=promise.catch(()=>{});return promise;}};
  const storage={get:async key=>structuredClone(key===null?values:{[key]:values[key]}),set:async patch=>Object.assign(values,structuredClone(patch))};
  return {store:createAutomationStore(storage,locks),values,storage,locks};
}
test('only new own messages older than 24 hours are deleted, in batches of at most 100',async()=>{
  const retained=[message(99),message(310,{date:start-1}),message(311,{date:start+100}),message(312,{date:start+101}),message(313,{senderId:'7'}),message(314,{senderId:null}),message(315,{peerId:'66'})];
  const api=fixture([...retained,...Array.from({length:205},(_,i)=>message(305-i))]);
  const result=await runAutoRule(api,rule(),{now});
  assert.equal(result.accepted,205);assert.equal(result.more,false);
  assert.deepEqual(api.calls.map(c=>c.ids.length),[100,100,5]);assert.deepEqual(api.remaining(),retained);
  assert.ok(api.calls.every(c=>c.id==='55'&&c.revoke===true));
  assert.ok(api.searches.every(s=>s.mine&&s.minId===100&&s.minDate===start-1&&s.maxDate===start+100));
});
test('malformed server results fail closed before any deletion',async()=>{
  for(const change of [{id:100},{senderId:'7'},{senderId:null},{peerId:'66'},{kind:'unsupported'},{date:start-1},{date:start+100}]){
    const api=fixture();api.searchMessages=async()=>({messages:[message(101,change)]});
    await assert.rejects(runAutoRule(api,rule(),{now}));assert.equal(api.calls.length,0);
  }
  const api=fixture();api.searchMessages=async()=>({messages:[message(101),message(101)]});
  await assert.rejects(runAutoRule(api,rule(),{now}));assert.equal(api.calls.length,0);
});
test('auto-delete skips service/empty pages while retaining age and sender checks for deletions',async()=>{
  const api=fixture();const pages=[
    {messages:[message(105,{kind:'service',senderId:null}),{id:104,kind:'empty',peerId:null,peerType:'missing'}]},
    {messages:[message(103)]},{messages:[]},
  ];
  const offsets=[];api.searchMessages=async(id,options)=>{offsets.push(options.offsetId);return pages.shift();};
  const result=await runAutoRule(api,rule(),{now});
  assert.equal(result.accepted,1);assert.deepEqual(api.calls.map(c=>c.ids),[[103]]);assert.deepEqual(offsets,[0,104,103]);
});
test('wrong account or renamed group stops before searching',async()=>{
  for(const change of [{accountId:'7'},{title:'Changed'},{id:'66'}]){
    const api=fixture();api.getGroup=async()=>({...group,...change});
    await assert.rejects(runAutoRule(api,rule(),{now}));assert.equal(api.searches.length,0);
  }
});
test('force checks cannot bypass the 24-hour eligibility boundary, disabled state or pause',async()=>{
  assert.equal(ruleDue(rule(),(start+86400)*1000,true),false);
  assert.equal(ruleDue({...rule(),enabled:false},now(),true),false);
  assert.equal(ruleDue({...rule(),paused:true},now(),true),false);
  assert.equal(ruleDue({...rule(),nextCheckAt:now()+1000},now()),false);
  assert.equal(ruleDue({...rule(),nextCheckAt:now()+1000},now(),true),true);
  const api=fixture();await runAutoRule(api,rule(),{now:()=>start*1000});assert.equal(api.calls.length,0);
});
test('disabling while a search is in flight prevents the next deletion',async()=>{
  const api=fixture();let active=true;const search=api.searchMessages;
  api.searchMessages=async(...args)=>{const result=await search(...args);active=false;return result;};
  await assert.rejects(runAutoRule(api,rule(),{now,isActive:async()=>active}),{name:'AbortError'});
  assert.equal(api.calls.length,0);
});
test('Stop after an in-flight deletion preserves acknowledged counts and sends no more requests',async()=>{
  const api=fixture();const {store}=memoryStore();await store.put(rule());const abort=new AbortController();
  const remove=api.deleteMessages;api.deleteMessages=async(...args)=>{await remove(...args);abort.abort();};
  await assert.rejects(runDueRules(api,'42',store,{now,signal:abort.signal}),{name:'AbortError'});
  const saved=await store.get('42','55');assert.equal(saved.acceptedTotal,100);assert.equal(saved.paused,false);assert.equal(saved.status,'waiting');
  assert.equal(api.calls.length,1);
});
test('a bounded check leaves catch-up work for subsequent alarms',async()=>{
  const api=fixture();const result=await runAutoRule(api,rule(),{now,maxPages:1});
  assert.equal(result.accepted,100);assert.equal(result.more,true);assert.equal(api.searches.length,1);
});
test('rules are account-scoped and concurrent status writes cannot resurrect a disabled rule',async()=>{
  const {store,values}=memoryStore();const initial=rule();await store.put(initial);
  values['auto-rule:7:55']=initial; // invalid key/account pairing ignored
  assert.deepEqual(await store.list('7'),[]);assert.equal((await store.list('42')).length,1);
  await Promise.all([store.disable('42','55'),store.update(initial,{status:'scheduled',paused:false})]);
  assert.equal((await store.get('42','55')).enabled,false);
  await store.put({...initial,revision:'new'});
  assert.equal(await store.update(initial,{acceptedTotal:99}),false);
  await assert.rejects(store.update({...initial,revision:'new'},{startId:0}));
  assert.equal(values[ruleKey('42','55')].startId,100);
});
test('normal checks persist counts and backoff; authorization and scope failures pause the rule',async()=>{
  const {store}=memoryStore();await store.put(rule());const api=fixture();
  const result=await runDueRules(api,'42',store,{now});assert.equal(result.accepted,205);
  let saved=await store.get('42','55');assert.equal(saved.acceptedTotal,205);assert.equal(saved.nextCheckAt,now()+CHECK_INTERVAL_MS);
  assert.equal((await runDueRules(api,'42',store,{now})).checked,0);
  for(const error of ['CHAT_ADMIN_REQUIRED','Search returned a message not sent by your account.']){
    await store.put(rule());api.searchMessages=async()=>{throw new Error(error);};
    await runDueRules(api,'42',store,{now});saved=await store.get('42','55');
    assert.equal(saved.paused,true);assert.equal(saved.status,'attention');assert.equal(saved.lastError,error);
  }
});
test('network failures defer checks without permanently pausing the rule',async()=>{
  const {store}=memoryStore();await store.put(rule());const api=fixture();
  api.searchMessages=async()=>{throw new Error('Connection lost');};
  await runDueRules(api,'42',store,{now});const saved=await store.get('42','55');
  assert.equal(saved.paused,false);assert.equal(saved.status,'waiting');assert.equal(saved.nextCheckAt,now()+CHECK_INTERVAL_MS);
});


test('custom retention validates units and bounds before any network read; legacy one-day rules remain valid',async()=>{
  assert.equal(parseRetention('1','weeks'),604800);assert.equal(parseRetention('90','minutes'),5400);assert.equal(formatRetention(604800),'1 week');assert.equal(formatRetention(86400),'24 hours');
  assert.equal(validRule(rule()),true);
  for(const [value,unit] of [['0','days'],['1.5','weeks'],['366','days'],['53','weeks'],['1','years'],['Infinity','hours'],['-1','minutes']])assert.throws(()=>parseRetention(value,unit));
  for(const retention of [0,59,61,Infinity,NaN,'86400',366*86400])assert.equal(validRule({...rule(),retention}),false);
  assert.equal(validRule({...rule(),retention:604800}),true);
});
test('a persisted one-week rule catches up after 10.5 days offline using send time, preserving younger and pre-rule messages',async()=>{
  const day=86400,retention=7*day,returned=(start+10.5*day)*1000,cutoff=start+3.5*day;
  const expired=[message(108,{date:cutoff-1}),message(107,{date:start+day})];
  const kept=[message(106,{date:cutoff}),message(105,{date:start+5*day}),message(104,{date:start+1,senderId:'7'}),message(103,{date:start-1}),message(99,{date:start+1})];
  const memory=memoryStore();await memory.store.put({...rule(),retention,nextCheckAt:(start+retention)*1000});
  // Recreate the store as after a browser restart; do not run any checks while offline.
  const restored=createAutomationStore(memory.storage,memory.locks),api=fixture([...expired,...kept]);
  assert.equal(ruleDue(await restored.get('42','55'),returned),true);assert.equal(api.calls.length,0);
  const result=await runDueRules(api,'42',restored,{now:()=>returned});assert.equal(result.accepted,2);assert.deepEqual(api.remaining(),kept);
  assert.ok(api.searches.every(s=>s.maxDate===cutoff));assert.equal((await restored.get('42','55')).retention,retention);
  // The younger message later ages out based on its send time, not reconnect time.
  await runDueRules(api,'42',restored,{now:()=>(start+12*day+1)*1000});assert.equal(api.remaining().some(m=>m.id===105),false);
});
test('a large offline backlog continues over scheduled checks without losing older messages',async()=>{
  const {store}=memoryStore();await store.put({...rule(),retention:604800});
  const api=fixture(Array.from({length:1150},(_,i)=>message(1250-i))),returned=(start+907200)*1000;
  let result=await runDueRules(api,'42',store,{now:()=>returned});assert.equal(result.accepted,1000);assert.equal((await store.get('42','55')).status,'catching-up');
  result=await runDueRules(api,'42',store,{now:()=>returned+CHECK_INTERVAL_MS});assert.equal(result.accepted,150);assert.equal(api.remaining().length,0);assert.equal((await store.get('42','55')).acceptedTotal,1150);
});
test('custom timers still reject too-young server results',async()=>{
  const weekly={...rule(),retention:604800},returned=(start+907200)*1000,api=fixture();
  api.searchMessages=async()=>({messages:[message(101,{date:start+302400})]});
  await assert.rejects(runAutoRule(api,weekly,{now:()=>returned}),/retention/);assert.equal(api.calls.length,0);
});
