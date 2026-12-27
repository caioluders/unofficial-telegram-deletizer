import test from 'node:test';
import assert from 'node:assert/strict';
import { installBackground, ALARM_NAME, ALARM_PERIOD_MINUTES } from '../src/background-runner.js';
const event=()=>({listeners:[],addListener(fn){this.listeners.push(fn);}});
function fixture({occupied=false,accountId='42',due=true}={}){
  const values={},sent=[],alarms=new Map();let calls=0,disconnected=0,connected=0;
  const chromeAPI={storage:{local:{set:async patch=>Object.assign(values,patch)}},alarms:{
    get:async name=>alarms.get(name),create:async(name,options)=>alarms.set(name,options),onAlarm:event()},
    runtime:{id:'test',onInstalled:event(),onStartup:event(),onMessage:event(),sendMessage:async message=>sent.push(message)}};
  const client={connect:async()=>{connected++;},getMe:async()=>({id:BigInt(accountId)}),disconnect:async()=>{disconnected++;}};
  const rule={version:1,revision:'r',group:{id:'55',accountId:'42',kind:'basic',title:'Group'},retention:86400,startId:100,startDate:Math.floor(Date.now()/1000)-(due?172800:0),enabled:true};
  const deps={chromeAPI,locks:{request:async(name,options,action)=>action(occupied?null:{name})},
    globalStore:{get:async()=>null},wipeStore:{get:async()=>null},keepStore:{get:async()=>({})},store:{list:async()=>[rule]},loginStore:{get:async()=>({login:{accountId:'42',session:'test'}})},
    createClient:()=>client,createAdapter:()=>({listGroups:async()=>{}}),
    runDueRules:async(api,id,store,{signal})=>{signal.throwIfAborted();calls++;}};
  return{deps,client,values,sent,alarms,count:()=>({calls,disconnected,connected})};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
test('background creates/restores the repeating alarm and disconnects after a due check',async()=>{
  const f=fixture();const runner=installBackground(f.deps);await flush();
  assert.equal(f.alarms.get(ALARM_NAME).periodInMinutes,ALARM_PERIOD_MINUTES);assert.equal(ALARM_PERIOD_MINUTES,1);f.alarms.clear();await runner.ensureAlarm();
  assert.equal(f.alarms.size,1);await runner.tick();assert.deepEqual(f.count(),{calls:1,connected:1,disconnected:1});
  assert.equal(f.values.automationStatus.state,'checked');
});
test('no saved account or no eligible rule means no network connection',async()=>{
  for(const missing of [true,false]){
    const f=fixture({due:false});if(missing)f.deps.loginStore.get=async()=>({});
    await installBackground(f.deps).tick();assert.equal(f.count().connected,0);
  }
});
test('an open UI owns the session; the worker delegates instead of creating a second client',async()=>{
  const f=fixture({occupied:true});await installBackground(f.deps).tick();
  assert.equal(f.count().connected,0);assert.deepEqual(f.sent,[{type:'automation-tick'}]);
});
test('a different saved identity cannot run rules, and connection errors still disconnect',async()=>{
  for(const mismatch of [true,false]){
    const f=fixture({accountId:mismatch?'7':'42'});
    if(!mismatch)f.client.connect=async()=>{throw new Error('Network offline');};
    await installBackground(f.deps).tick();assert.equal(f.count().calls,0);assert.equal(f.count().disconnected,1);
    assert.equal(f.values.automationStatus.state,'waiting');
  }
});
test('overlapping alarms do not duplicate the client; UI yield cancels before deleting',async()=>{
  const f=fixture();let release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  f.client.connect=()=>new Promise(resolve=>{release=resolve;entered();});
  const runner=installBackground(f.deps);const running=runner.tick();await started;
  await runner.tick();let reply;
  const listener=f.deps.chromeAPI.runtime.onMessage.listeners[0];
  listener({type:'automation-yield'},{id:'untrusted'},value=>{reply=value;});assert.equal(reply,undefined);
  listener({type:'automation-yield'},{id:'test'},value=>{reply=value;});assert.deepEqual(reply,{yielded:true});
  release();await running;assert.equal(f.count().calls,0);assert.equal(f.count().disconnected,1);
  listener({type:'automation-yield'},{id:'test'},value=>{reply=value;});assert.deepEqual(reply,{yielded:false});
});
test('an older 15-minute alarm is replaced by the one-minute alarm',async()=>{
  const f=fixture({due:false});f.alarms.set(ALARM_NAME,{periodInMinutes:15});
  await installBackground(f.deps).ensureAlarm();assert.equal(f.alarms.get(ALARM_NAME).periodInMinutes,1);
});
test('a running deletion job continues in the background, and a stopped one does not',async()=>{
  for(const state of ['running','stopped']){
    const f=fixture({due:false});let saved;
    const job={version:1,accountId:'42',revision:'w',state,retention:86400,createdAt:1,chats:[{id:'55',title:'Group',kind:'basic',status:'pending',deleted:0}],kept:[],log:[]};
    f.deps.wipeStore={get:async()=>saved??job,save:async j=>(saved=j)};
    const searches=[];
    f.deps.createAdapter=()=>({listGroups:async()=>[],getPrivateChats:()=>[],
      getGroup:async id=>({id,title:'Group',kind:'basic',accountId:'42'}),
      searchMessages:async(id,o)=>{searches.push(o);return{count:0,messages:[]};}});
    await installBackground(f.deps).tick();
    if(state==='running'){assert.equal(f.count().connected,1);assert.equal(saved.state,'done');assert.equal(saved.chats[0].status,'done');}
    else{assert.equal(f.count().connected,0);assert.equal(searches.length,0);}
  }
});
