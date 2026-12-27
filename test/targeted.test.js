import test from 'node:test';
import assert from 'node:assert/strict';
import { countOwnMessages, prepareOwnCleanup, executeOwnCleanup } from '../src/targeted.js';
const group = { id: '55', kind: 'basic', accountId: '42', title: 'Group', isAdmin: false };
const msg = id => ({ id, kind: 'message', peerId: '55', date: 100, senderId: '42' });
test('own count uses exactly one sender search and no group lookup or history scan',async()=>{
  const requests=[];
  const api={searchMessages:async(id,options)=>{requests.push({id,options});return{messages:[msg(100)],count:50000,inexact:false};}};
  assert.deepEqual(await countOwnMessages(api,'55','42'),{count:50000,inexact:false,lowerBound:false});
  assert.deepEqual(requests,[{id:'55',options:{mine:true,limit:1}}]);
  api.searchMessages=async()=>({messages:[msg(100)],count:1,inexact:true,lowerBound:true});
  assert.equal((await countOwnMessages(api,'55','42')).lowerBound,true);
  api.searchMessages=async()=>({messages:[{...msg(100),senderId:'7'}],count:50000});
  await assert.rejects(countOwnMessages(api,'55','42'));
});
function fixture(messages = Array.from({length: 205}, (_,i) => msg(300-i))) {
  let remaining = messages; const searches = [], deletes = [];
  return { searches, deletes, getGroup: async () => group,
    searchMessages: async (id, options) => { searches.push(options); const matches = remaining.filter(m => (!options.maxId || m.id < options.maxId) && (!options.offsetId || m.id < options.offsetId)); return { messages: matches.slice(0,options.limit), count: matches.length }; },
    deleteMessages: async (id, ids, revoke) => { assert.equal(id, '55'); assert.equal(revoke, true); deletes.push(ids); remaining = remaining.filter(m => !ids.includes(m.id)); },
  };
}
test('own review uses only sender search and works without admin rights', async () => {
  const api = fixture(); const plan = await prepareOwnCleanup(api, '55');
  assert.equal(plan.count, 205); assert.equal(plan.maxId, 300); assert.equal(api.searches.length, 1);
  assert.equal(api.searches[0].mine, true); assert.equal(api.searches[0].limit, 1); assert.equal(api.deletes.length, 0);
});
test('own deletion is bounded, sender-filtered and batched at 100', async () => {
  const api = fixture(); const plan = await prepareOwnCleanup(api, '55');
  const result = await executeOwnCleanup(api, plan);
  assert.deepEqual(api.deletes.map(x => x.length), [100,100,5]); assert.equal(result.accepted, 205);
  assert.ok(api.searches.slice(1).every(s => s.mine && s.maxId === 301));
  assert.equal(new Set(api.deletes.flat()).size, 205);
});
test('wrong sender, anonymous posts, wrong peer and non-progressing IDs fail before deletion', async () => {
  for (const change of [{senderId:'7'}, {senderId:null}, {peerId:'66'}, {id:301}, {kind:'unsupported'}, {date:undefined}]) {
    const api = fixture(); const plan = await prepareOwnCleanup(api, '55');
    api.searchMessages = async () => ({ messages:[{...msg(100), ...change}] });
    await assert.rejects(executeOwnCleanup(api, plan)); assert.equal(api.deletes.length, 0);
  }
});
test('personal cleanup continues past service and empty entries after 200 acknowledgements',async()=>{
  const rows=[...Array.from({length:200},(_,i)=>msg(500-i)),{...msg(300),kind:'service',senderId:null},
    {id:299,kind:'empty',peerId:null,peerType:'missing'},msg(298)];
  const api=fixture(rows);const plan=await prepareOwnCleanup(api,'55');
  const result=await executeOwnCleanup(api,plan);
  assert.equal(result.accepted,201);assert.equal(result.read,203);assert.equal(result.service,1);assert.equal(result.empty,1);
  assert.deepEqual(api.deletes.map(ids=>ids.length),[100,100,1]);
  assert.equal(api.deletes.flat().includes(300),false);assert.equal(api.deletes.flat().includes(299),false);
  assert.equal(result.completed,true);
});
test('pages containing only skipped entries advance the cursor and never send an empty deletion',async()=>{
  for(const kind of ['service','empty']){
    const rows=Array.from({length:100},(_,i)=>kind==='service'?{...msg(200-i),kind,senderId:null}:{id:200-i,kind,peerId:null,peerType:'missing'});
    const api=fixture([...rows,msg(100)]);const plan=await prepareOwnCleanup(api,'55');
    const result=await executeOwnCleanup(api,plan);
    assert.equal(plan.maxId,200);assert.deepEqual(api.deletes,[[100]]);
    assert.equal(result[kind],100);assert.equal(result.accepted,1);
  }
});
test('skip support does not admit wrong peers, malformed entries, duplicate IDs or other senders',async()=>{
  for(const row of [
    {...msg(100),kind:'service',peerId:'66'}, {id:100,kind:'empty',peerId:'66'},
    {id:100,kind:'empty',peerId:null,peerType:'user'}, {id:100,kind:'empty',peerId:null},
    {...msg(100),kind:'service',date:undefined}, {...msg(100),kind:'unsupported'},
    {...msg(100),senderId:'7'}, {...msg(100),peerId:null,peerType:'missing'},
  ]){
    const api=fixture();const plan=await prepareOwnCleanup(api,'55');
    api.searchMessages=async()=>({messages:[msg(200),row]});
    await assert.rejects(executeOwnCleanup(api,plan));assert.equal(api.deletes.length,0);
  }
  const api=fixture();const plan=await prepareOwnCleanup(api,'55');
  api.searchMessages=async()=>({messages:[{...msg(100),kind:'service'},{...msg(100),kind:'empty'}]});
  await assert.rejects(executeOwnCleanup(api,plan),/duplicated/);assert.equal(api.deletes.length,0);
});
test('Stop after a skipped-only page prevents deletion of the next page',async()=>{
  const api=fixture([...Array.from({length:100},(_,i)=>({...msg(200-i),kind:'service'})),msg(100)]);
  const plan=await prepareOwnCleanup(api,'55');const controller=new AbortController();
  await assert.rejects(executeOwnCleanup(api,plan,{signal:controller.signal,onProgress:()=>controller.abort()}),{name:'AbortError'});
  assert.equal(api.deletes.length,0);
});
test('search diagnostics identify the exact rejected check without including message text',async()=>{
  const api=fixture();const plan=await prepareOwnCleanup(api,'55');
  for(const [change,expected] of [[{peerId:'66'},/group mismatch at message 100: expected 55, received 66/],[{kind:'unsupported',telegramType:'UnexpectedConstructor'},/Unsupported search entry at message 100: UnexpectedConstructor/],[{date:0},/Invalid search date at message 100/]]){
    api.searchMessages=async()=>({messages:[{...msg(100),text:'PRIVATE MESSAGE',...change}]});
    await assert.rejects(executeOwnCleanup(api,plan),error=>expected.test(error.message)&&!error.message.includes('PRIVATE MESSAGE'));
  }
});
test('counts accept service and unavailable samples without fetching or deleting more history',async()=>{
  for(const sample of [{...msg(100),kind:'service'},{id:100,kind:'empty',peerId:null,peerType:'missing'}]){
    let calls=0;const api={searchMessages:async()=>{calls++;return{messages:[sample],count:400};}};
    assert.equal((await countOwnMessages(api,'55','42')).count,400);assert.equal(calls,1);
  }
});
test('Stop after in-flight acknowledgement counts the result and sends no more requests', async () => {
  const api = fixture(); const plan = await prepareOwnCleanup(api, '55'); const c = new AbortController();
  const original = api.deleteMessages; let last;
  api.deleteMessages = async (...args) => { await original(...args); c.abort(); };
  await assert.rejects(executeOwnCleanup(api, plan, {signal:c.signal,onProgress:p => last=p}), {name:'AbortError'});
  assert.equal(last.accepted,100); assert.equal(api.deletes.length,1);
});
test('group or account changes, refusal and network failures stop without broad fallbacks', async () => {
  for (const failure of ['account','refusal','network']) {
    const api=fixture(); const plan=await prepareOwnCleanup(api,'55');
    if(failure==='account') api.getGroup=async()=>({...group,accountId:'7'});
    else api.deleteMessages=async()=>{throw new Error(failure);};
    await assert.rejects(executeOwnCleanup(api,plan));
    assert.equal(api.deletes.length,0);
  }
});
test('empty own search does not accidentally widen to whole-group deletion', async () => {
  const api=fixture([]); const plan=await prepareOwnCleanup(api,'55');
  assert.equal(plan.maxId,0); assert.equal((await executeOwnCleanup(api,plan)).accepted,0); assert.equal(api.deletes.length,0);
});

function bulkFixture(offsets = [0]) {
  let cleared = false;
  const group = { id:'channel:55',kind:'supergroup',title:'Supergroup',accountId:'42',isAdmin:true,canDeleteOwnHistory:true };
  const calls=[];const searches=[];
  const api={getGroup:async()=>group,
    searchMessages:async(id,options)=>{searches.push(options);return{count:cleared?0:50000,messages:cleared?[]:[{...msg(500),peerId:group.id}]};},
    clearOwnHistory:async(id,accountId)=>{calls.push({id,accountId});const remaining=offsets.shift();cleared=remaining===0;return{remaining};},
    deleteMessages:async()=>{throw new Error('Batched fallback must never run');},
    clearHistory:async()=>{throw new Error('Whole-group clear must never run');},
  };
  return{api,group,calls,searches};
}
test('bulk own review uses one read-only sender result; deletion does not enumerate 50,000 messages',async()=>{
 const{api,calls,searches}=bulkFixture();const plan=await prepareOwnCleanup(api,'channel:55');
 assert.equal(plan.mode,'bulk');assert.equal(plan.count,50000);assert.equal(calls.length,0);
 const result=await executeOwnCleanup(api,plan);
 assert.deepEqual(calls,[{id:'channel:55',accountId:'42'}]);assert.equal(result.accepted,null);
 assert.equal(result.requests,1);assert.equal(result.remainingVisible,false);
 assert.deepEqual(searches,[{mine:true,limit:1},{mine:true,limit:1}]);
});
test('bulk own continuation repeats only the same self-history request until offset zero',async()=>{
 const{api,calls}=bulkFixture([100,10,0]);const plan=await prepareOwnCleanup(api,'channel:55');
 const result=await executeOwnCleanup(api,plan);assert.equal(result.requests,3);
 assert.ok(calls.every(c=>c.id==='channel:55'&&c.accountId==='42'));
});
test('bulk own Stop counts in-flight acknowledgement and stops continuation',async()=>{
 const{api,calls,searches}=bulkFixture([100,0]);const plan=await prepareOwnCleanup(api,'channel:55');const c=new AbortController();
 const original=api.clearOwnHistory;api.clearOwnHistory=async(...args)=>{const r=await original(...args);c.abort();return r;};let last;
 await assert.rejects(executeOwnCleanup(api,plan,{signal:c.signal,onProgress:p=>last=p}),{name:'AbortError'});
 assert.equal(calls.length,1);assert.equal(last.requests,1);assert.equal(searches.length,1);
});
test('bulk own refuses permission/account changes and invalid group capability before sending',async()=>{
 for(const changed of [{canDeleteOwnHistory:false},{accountId:'7'},{title:'Renamed'}]){
  const{api,group,calls}=bulkFixture();const plan=await prepareOwnCleanup(api,group.id);
  api.getGroup=async()=>({...group,...changed});await assert.rejects(executeOwnCleanup(api,plan));assert.equal(calls.length,0);
 }
 const{api,group,calls}=bulkFixture();const plan=await prepareOwnCleanup(api,group.id);
 await assert.rejects(executeOwnCleanup(api,{...plan,group:{...group,kind:'basic',id:'55'}}));assert.equal(calls.length,0);
});
test('bulk rejection or malformed continuation stops without falling back or assuming success',async()=>{
 for(const failure of ['PARTICIPANT_ID_INVALID','CHAT_ADMIN_REQUIRED','network',null]){
  const{api,group,searches}=bulkFixture([undefined]);const plan=await prepareOwnCleanup(api,group.id);
  if(failure)api.clearOwnHistory=async()=>{throw new Error(failure);};
  await assert.rejects(executeOwnCleanup(api,plan));assert.equal(searches.length,1);
 }
});
test('bulk post-check reports residual own messages and does not retry deletion automatically',async()=>{
 const{api,group,calls}=bulkFixture();const plan=await prepareOwnCleanup(api,group.id);
 api.searchMessages=async()=>({messages:[{...msg(999),peerId:group.id}]});
 const result=await executeOwnCleanup(api,plan);assert.equal(result.remainingVisible,true);assert.equal(calls.length,1);
});
test('turning off bulk chooses a new bounded plan; ordinary supergroup members stay batched',async()=>{
 const{api,group}=bulkFixture();assert.equal((await prepareOwnCleanup(api,group.id,{preferBulk:false})).mode,'batched');
 api.getGroup=async()=>({...group,isAdmin:false,canDeleteOwnHistory:false});
 assert.equal((await prepareOwnCleanup(api,group.id)).mode,'batched');
});
