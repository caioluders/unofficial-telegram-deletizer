import { checkpoint } from './util.js';
import { assertAccessibleGroup, assertPrivateChat, validateSearchPage, MAX_MESSAGE_ID } from './targeted.js';

export const RETENTION_SECONDS = 86400;
export const MIN_RETENTION_SECONDS = 60;
export const MAX_RETENTION_SECONDS = 365 * 86400;
export function validRetention(seconds) {
  return Number.isSafeInteger(seconds) && seconds >= MIN_RETENTION_SECONDS && seconds <= MAX_RETENTION_SECONDS && seconds % 60 === 0;
}
export function parseRetention(value, unit) {
  const multiplier = { minutes:60, hours:3600, days:86400, weeks:604800 }[unit];
  if (!/^\d+$/.test(String(value)) || !multiplier || !validRetention(Number(value) * multiplier)) throw new Error('Choose a whole number of minutes, hours, days or weeks, from 1 minute to 365 days.');
  return Number(value) * multiplier;
}
export function retentionParts(seconds) {
  if (seconds % 604800 === 0) return {value:seconds/604800,unit:'weeks'};
  if (seconds >= 172800 && seconds % 86400 === 0) return {value:seconds/86400,unit:'days'};
  if (seconds % 3600 === 0) return {value:seconds/3600,unit:'hours'};
  return {value:seconds/60,unit:'minutes'};
}
export function formatRetention(seconds) {
  const {value,unit}=retentionParts(seconds);
  return `${value} ${value===1 ? unit.slice(0,-1) : unit}`;
}
export const CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const AUTOMATION_PREFIX = 'auto-rule:';
export const RULE_LOCK = 'telegram-automation-rules';
export const SESSION_LOCK = 'telegram-group-cleaner';
export const ruleKey = (accountId, groupId) => `${AUTOMATION_PREFIX}${accountId}:${groupId}`;
export function assertAutomationPeer(group, expected) {
  if(group?.kind==='private')assertPrivateChat(group,expected);else assertAccessibleGroup(group,expected);
}
export function validRule(rule) {
  try { assertAutomationPeer(rule?.group); } catch { return false; }
  return rule.version === 1 && typeof rule.revision === 'string' && !!rule.revision &&
    validRetention(rule.retention) && Number.isSafeInteger(rule.startId) && rule.startId >= 0 && rule.startId < MAX_MESSAGE_ID &&
    Number.isSafeInteger(rule.startDate) && rule.startDate > 0 && rule.startDate < MAX_MESSAGE_ID &&
    typeof rule.enabled === 'boolean';
}
export function createAutomationStore(storage = chrome.storage.local, locks = navigator.locks) {
  const mutate = action => locks.request(RULE_LOCK, action);
  return {
    async list(accountId) {
      const values = await storage.get(null);
      return Object.entries(values).filter(([key, rule]) => key.startsWith(AUTOMATION_PREFIX) && validRule(rule) &&
        key === ruleKey(rule.group.accountId, rule.group.id) && rule.group.accountId === accountId).map(([,rule])=>rule);
    },
    async get(accountId, groupId) { const key=ruleKey(accountId,groupId); const rule=(await storage.get(key))[key]; return validRule(rule) && rule.group.accountId===accountId && rule.group.id===groupId ? rule : null; },
    async put(rule) { if(!validRule(rule))throw new Error('Invalid auto-delete rule.'); await mutate(()=>storage.set({[ruleKey(rule.group.accountId,rule.group.id)]:rule})); },
    async disable(accountId, groupId) { await mutate(async()=>{
      const key=ruleKey(accountId,groupId);const rule=(await storage.get(key))[key];
      if(validRule(rule))await storage.set({[key]:{...rule,enabled:false,revision:crypto.randomUUID(),status:'disabled'}});
    }); },
    async update(rule, change) { return mutate(async()=>{
      const key=ruleKey(rule.group.accountId,rule.group.id);const current=(await storage.get(key))[key];
      if(!validRule(current)||current.revision!==rule.revision||!current.enabled)return false;
      const patch=typeof change==='function'?change(current):change;
      // Status writes cannot change authorization/scope or resurrect a disabled rule.
      const allowed=['status','lastCheckAt','lastError','nextCheckAt','acceptedTotal','lastAccepted','paused'];
      if(Object.keys(patch).some(k=>!allowed.includes(k)))throw new Error('Invalid automation status update.');
      await storage.set({[key]:{...current,...patch}});return true;
    }); },
  };
}
export function ruleDue(rule, now = Date.now(), force = false) {
  return validRule(rule)&&rule.enabled&&!rule.paused&&now>(rule.startDate+rule.retention)*1000&&
    (force||!Number.isFinite(rule.nextCheckAt)||rule.nextCheckAt<=now);
}
// `verified` lets a caller that has just listed this chat in the same pass skip
// a second identity lookup (GetFullChannel is heavily rate-limited).
export async function runAutoRule(api, rule, { signal, now = Date.now, isActive = async()=>true, onBatch = async()=>{}, maxPages = 10, offsetId = 0, verified = null } = {}) {
  if(!validRule(rule)||!rule.enabled||rule.paused)throw new Error('Auto-delete rule is inactive or invalid.');
  const check=async()=>{checkpoint(signal);if(!await isActive())throw new DOMException('Rule disabled or changed','AbortError');checkpoint(signal);};
  await check();
  const cutoff=Math.floor(now()/1000)-rule.retention;
  if(cutoff<=rule.startDate)return{accepted:0,pages:0,more:false};
  const current=verified ?? (rule.group.kind==='private'?await api.getPrivateChat(rule.group.id,signal):await api.getGroup(rule.group.id,signal));
  assertAutomationPeer(current,rule.group);
  if(!Number.isSafeInteger(offsetId)||offsetId<0||offsetId>=MAX_MESSAGE_ID||(offsetId && offsetId<=rule.startId))throw new Error('Invalid automation cursor.');
  let offset=offsetId,accepted=0,pages=0;
  while(pages<maxPages){
    await check();
    const result=await api.searchMessages(rule.group.id,{mine:true,minId:rule.startId,minDate:rule.startDate-1,maxDate:cutoff,offsetId:offset,limit:100},signal);
    await check();const messages=validateSearchPage(result.messages,rule.group.id,offset?offset-1:MAX_MESSAGE_ID-1,rule.group.accountId,{skipNonMessages:true});pages++;
    if(!result.messages.length)return{accepted,pages,more:false};
    // Fail closed if the server returns history from before enablement, a wrong
    // sender, or a message that has not yet lived for the entire retention period.
    if(result.messages.some(m=>m.id<=rule.startId)||messages.some(m=>m.date<rule.startDate||m.date>=cutoff))throw new Error('Search returned messages outside the authorized retention rule. Auto-delete paused.');
    offset=Math.min(...result.messages.map(m=>m.id));
    if(messages.length){
      await check();await api.deleteMessages(rule.group.id,messages.map(m=>m.id),true,signal);
      accepted+=messages.length;await onBatch(messages.length);
    }
    if(offset===rule.startId+1)return{accepted,pages,more:false};
  }
  return{accepted,pages,more:true,nextOffset:offset};
}
export async function runDueRules(api, accountId, store, { signal, now=Date.now, force=false, onProgress=()=>{} }={}) {
  const rules=(await store.list(accountId)).filter(r=>ruleDue(r,now(),force));
  let checked=0,accepted=0;
  for(const rule of rules){
    checkpoint(signal);
    const isActive=async()=>{const current=await store.get(accountId,rule.group.id);return !!current?.enabled&&!current.paused&&current.revision===rule.revision;};
    if(!await isActive())continue;
    await store.update(rule,{status:'checking',lastError:null,lastAccepted:0});
    let batchAccepted=0;
    try{
      const result=await runAutoRule(api,rule,{signal,now,isActive,onBatch:async count=>{
        accepted+=count;batchAccepted+=count;
        await store.update(rule,current=>({acceptedTotal:(current.acceptedTotal||0)+count,lastAccepted:batchAccepted}));
        onProgress({group:rule.group,retention:rule.retention,accepted:batchAccepted});
      }});
      checked++;
      await store.update(rule,{status:result.more?'catching-up':'scheduled',lastCheckAt:now(),nextCheckAt:now()+CHECK_INTERVAL_MS,lastError:null});
    }catch(error){
      const stopped=signal?.aborted||error.name==='AbortError';
      const transient=stopped||/TIMEOUT|NETWORK|CONNECTION|DISCONNECT|OFFLINE/i.test(`${error.errorMessage||''} ${error.message||''}`);
      await store.update(rule,{status:transient?'waiting':'attention',paused:!transient,lastCheckAt:now(),nextCheckAt:now()+CHECK_INTERVAL_MS,lastError:stopped?'Check interrupted; will retry when available.':error.errorMessage||error.message||'Check failed'});
      if(signal?.aborted)throw error;
    }
  }
  return{checked,accepted};
}
