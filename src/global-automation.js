import { checkpoint } from './util.js';
import { validRetention, validRule, runAutoRule, assertAutomationPeer, RULE_LOCK, AUTOMATION_PREFIX, CHECK_INTERVAL_MS } from './automation.js';
import { MAX_MESSAGE_ID } from './targeted.js';

export const GLOBAL_PREFIX='auto-global:';
const keyFor=accountId=>`${GLOBAL_PREFIX}${accountId}`;
const peerId=id=>/^(?:user:|channel:)?[1-9]\d*$/.test(id);
const boundaryValid=b=>b && Number.isSafeInteger(b.startDate)&&b.startDate>0&&b.startDate<MAX_MESSAGE_ID&&Number.isSafeInteger(b.startId)&&b.startId>=0&&b.startId<MAX_MESSAGE_ID;
export function validGlobalRule(rule) {
  return !!rule && rule.version===1 && rule.scope==='own-groups-private' && /^[1-9]\d*$/.test(rule.accountId) &&
    typeof rule.revision==='string' && !!rule.revision && typeof rule.enabled==='boolean' && validRetention(rule.retention) &&
    boundaryValid({startDate:rule.startDate,startId:0}) && rule.boundaries && typeof rule.boundaries==='object' && !Array.isArray(rule.boundaries) &&
    Object.entries(rule.boundaries).every(([id,b])=>peerId(id)&&boundaryValid(b)&&b.startDate<=rule.startDate) &&
    (!rule.afterId || peerId(rule.afterId)) && rule.offsets && typeof rule.offsets==='object' && !Array.isArray(rule.offsets) &&
    Object.entries(rule.offsets).every(([id,n])=>peerId(id)&&Number.isSafeInteger(n)&&n>0&&n<MAX_MESSAGE_ID);
}
export function globalRuleDue(rule,now=Date.now(),force=false) {
  if(!validGlobalRule(rule)||!rule.enabled)return false;
  const first=Math.min(rule.startDate,...Object.values(rule.boundaries).map(b=>b.startDate));
  return now>(first+rule.retention)*1000 && (force||!Number.isFinite(rule.nextCheckAt)||rule.nextCheckAt<=now);
}
export function createGlobalStore(storage=chrome.storage.local,locks=navigator.locks) {
  const mutate=action=>locks.request(RULE_LOCK,action);
  const get=async accountId=>{const rule=(await storage.get(keyFor(accountId)))[keyFor(accountId)];return validGlobalRule(rule)&&rule.accountId===accountId?rule:null;};
  return {
    get,
    async enable(accountId,retention,now=Date.now()) {
      if(!/^[1-9]\d*$/.test(accountId)||!validRetention(retention))throw new Error('Invalid account or timer.');
      return mutate(async()=>{
        const values=await storage.get(null),existing=values[keyFor(accountId)];
        if(validGlobalRule(existing)&&existing.enabled)throw new Error('Global auto-delete is already enabled. Refresh its settings.');
        const startDate=Math.ceil(now/1000),boundaries={},patch={};
        for(const [key,rule] of Object.entries(values)) {
          if(!key.startsWith(AUTOMATION_PREFIX)||!validRule(rule)||rule.group.accountId!==accountId||key!==`${AUTOMATION_PREFIX}${accountId}:${rule.group.id}`||!rule.enabled)continue;
          if(!rule.paused)boundaries[rule.group.id]={startDate:Math.min(startDate,rule.startDate),startId:rule.startId};
          patch[key]={...rule,enabled:false,revision:crypto.randomUUID(),status:'disabled'};
        }
        const rule={version:1,scope:'own-groups-private',accountId,revision:crypto.randomUUID(),enabled:true,retention,startDate,boundaries,
          afterId:'',offsets:{},blocked:{},acceptedTotal:0,checkedTotal:0,knownChats:0,status:'scheduled',nextCheckAt:now,lastCheckAt:null,lastError:null};
        if(!validGlobalRule(rule))throw new Error('Invalid global rule. Nothing enabled.');
        await storage.set({...patch,[keyFor(accountId)]:rule});return rule;
      });
    },
    async configure(expected,retention,{retry=false,now=Date.now()}={}) {
      if(!validRetention(retention))throw new Error('Invalid timer.');
      return mutate(async()=>{
        const current=await get(expected.accountId);
        if(!current?.enabled||current.revision!==expected.revision)throw new Error('The global rule changed. Review and confirm again.');
        const rule={...current,retention,revision:crypto.randomUUID(),offsets:{},blocked:retry?{}:current.blocked,status:'scheduled',nextCheckAt:now,lastError:null};
        await storage.set({[keyFor(rule.accountId)]:rule});return rule;
      });
    },
    async disable(accountId) { await mutate(async()=>{const current=await get(accountId);if(current)await storage.set({[keyFor(accountId)]:{...current,enabled:false,revision:crypto.randomUUID(),status:'disabled'}});}); },
    async update(expected,change) { return mutate(async()=>{
      const current=await get(expected.accountId);
      if(!current?.enabled||current.revision!==expected.revision)return false;
      const patch=typeof change==='function'?change(current):change;
      const allowed=['afterId','offsets','blocked','acceptedTotal','checkedTotal','knownChats','status','nextCheckAt','lastCheckAt','lastError','currentChat'];
      if(Object.keys(patch).some(k=>!allowed.includes(k)))throw new Error('Invalid global status update.');
      const result={...current,...patch};if(!validGlobalRule(result))throw new Error('Invalid global progress.');
      await storage.set({[keyFor(expected.accountId)]:result});return true;
    }); },
  };
}

// How soon to look again. With work left (a chat mid-backlog, or chats not
// reached before the time budget ran out) check again in a minute; otherwise
// check at a pace that suits the timer, capped at CHECK_INTERVAL_MS.
export const BACKLOG_RETRY_MS=60*1000;
export function idleCheckMs(retention){return Math.min(CHECK_INTERVAL_MS,Math.max(60*1000,retention*1000/4));}

// `budgetMs` bounds wall-clock time: no new chat starts once it is used up, and
// the rotation (afterId) resumes from there on the next check.
export async function runGlobalRule(api,accountId,store,{signal,now=Date.now,force=false,onProgress=()=>{},maxPeers=Infinity,maxPages=2,budgetMs=Infinity,clock=Date.now,getKept=async()=>({})}={}) {
  const rule=await store.get(accountId);
  if(!globalRuleDue(rule,now(),force))return{checked:0,accepted:0,more:false};
  const startedAt=clock();
  const isActive=async()=>{const current=await store.get(accountId);return !!current?.enabled&&current.revision===rule.revision;};
  const check=async()=>{checkpoint(signal);if(!await isActive())throw new DOMException('Global rule disabled or changed','AbortError');checkpoint(signal);};
  let checked=0,accepted=0,unreached=false;
  try {
    await check();await store.update(rule,{status:'discovering',lastError:null});
    // Refresh on every pass so newly joined groups and new private chats join
    // the scope without resetting the original global enablement date.
    const groups=await api.listGroups(signal);await check();
    const all=[...groups,...api.getPrivateChats()].map(g=>({...g,accountId}));
    const unique=new Map();for(const group of all){assertAutomationPeer(group);unique.set(group.id,group);}
    const peers=[...unique.values()].sort((a,b)=>a.id.localeCompare(b.id));
    // A freshly listed chat whose newest message predates its authorization
    // boundary cannot contain eligible history. Do not spend a search on it.
    const kept=await getKept();
    const candidates=peers.filter(g=>!kept[g.id] && !rule.blocked?.[g.id] && !(g.lastMessageAt>0 && g.lastMessageAt<(rule.boundaries[g.id]?.startDate ?? rule.startDate)));
    const start=rule.afterId?candidates.findIndex(g=>g.id.localeCompare(rule.afterId)>0):0;
    const ordered=start<0?candidates:[...candidates.slice(start),...candidates.slice(0,start)];
    await store.update(rule,{knownChats:peers.length,status:'checking'});
    for(const [index,group] of ordered.entries()) {
      if(index>=maxPeers||clock()-startedAt>=budgetMs){unreached=true;break;}
      await check();
      // Kept chats are re-read before each chat so a change applies mid-pass.
      if((await getKept())[group.id])continue;
      // Advance before work, so one slow/erroring chat cannot monopolize every
      // check. Any pending messages return on the next cycle.
      await store.update(rule,{afterId:group.id,currentChat:group.title});
      const boundary=rule.boundaries[group.id]||{startDate:rule.startDate,startId:0};
      const chatRule={version:1,revision:rule.revision,group,retention:rule.retention,...boundary,enabled:true,paused:false};
      let chatAccepted=0;
      try {
        // The chat was listed moments ago in this pass: no second lookup.
        const chatActive=async()=>await isActive()&&!(await getKept())[group.id];
        const result=await runAutoRule(api,chatRule,{signal,now,isActive:chatActive,maxPages,verified:group,offsetId:rule.offsets[group.id]||0,onBatch:async count=>{
          accepted+=count;chatAccepted+=count;
          await store.update(rule,current=>({acceptedTotal:current.acceptedTotal+count}));
          onProgress({group,retention:rule.retention,accepted:chatAccepted,global:true});
        }});
        checked++;
        await store.update(rule,current=>{
          const offsets={...current.offsets};if(result.more)offsets[group.id]=result.nextOffset;else delete offsets[group.id];
          return{offsets,checkedTotal:current.checkedTotal+1};
        });
      }catch(error){
        if(!signal?.aborted&&(await getKept())[group.id])continue;
        if(signal?.aborted||error.name==='AbortError')throw error;
        const reason=error.errorMessage||error.message||'Check failed';
        if(/TIMEOUT|NETWORK|CONNECTION|DISCONNECT|OFFLINE|FLOOD|AUTH_KEY|SESSION_/i.test(reason))throw error;
        await store.update(rule,current=>({blocked:{...current.blocked,[group.id]:`${group.title}: ${reason}`},lastError:`${group.title}: ${reason}`}));
      }
    }
    const latest=await store.get(accountId);
    const more=unreached||Object.keys(latest?.offsets||{}).length>0;
    await store.update(rule,{status:'scheduled',currentChat:null,lastCheckAt:now(),nextCheckAt:now()+(more?BACKLOG_RETRY_MS:idleCheckMs(rule.retention))});
    return{checked,accepted,more};
  }catch(error){
    await store.update(rule,{status:'waiting',currentChat:null,lastCheckAt:now(),nextCheckAt:now()+(signal?.aborted?BACKLOG_RETRY_MS:CHECK_INTERVAL_MS),lastError:signal?.aborted?'Check interrupted; remaining chats continue on the next check.':error.errorMessage||error.message||'Check failed'});
    throw error;
  }
}
