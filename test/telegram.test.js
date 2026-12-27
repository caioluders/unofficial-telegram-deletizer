import test from 'node:test';
import assert from 'node:assert/strict';
import { Api } from 'teleproto';
import { createAdapter as createRealAdapter, normalizeMessage, createClient } from '../src/telegram.js';
import { createRequestGate } from '../src/rate-limit.js';

function createAdapter(client, me, onWait) {
  let time = 0;
  const rateGate = createRequestGate({ onWait, now: () => time, wait: async (ms, signal) => { signal?.throwIfAborted(); time += ms; } });
  return createRealAdapter(client, me, onWait, { rateGate });
}

const me = { id: 42n };
const chat = new Api.Chat({ id: 55n, title: 'Basic group', participantsCount: 8, photo: new Api.ChatPhotoEmpty(), date: 1, version: 1 });
test('real Telegram adapter recognizes a basic-group administrator', async () => {
  const api = createAdapter({ invoke: async request => {
    assert.ok(request instanceof Api.messages.GetFullChat);
    assert.equal(request.chatId.toString(), '55');
    assert.ok(request.getBytes().length > 0);
    return { chats: [chat], fullChat: { participants: { participants: [new Api.ChatParticipantAdmin({ userId: 42n, inviterId: 1n, date: 1 })] } } };
  } }, me);
  assert.equal((await api.getGroup('55')).isAdmin, true);
});
test('ordinary members are not treated as admins', async () => {
  const api = createAdapter({ invoke: async () => ({ chats: [chat], fullChat: { participants: { participants: [new Api.ChatParticipant({ userId: 42n, inviterId: 1n, date: 1 })] } } }) }, me);
  assert.equal((await api.getGroup('55')).isAdmin, false);
});
test('deletion sends the real revoke flag and refuses local-only deletion', async () => {
  const api = createAdapter({ invoke: async (request, dc, options) => {
    assert.ok(request instanceof Api.messages.DeleteMessages);
    assert.equal(request.revoke, true); assert.deepEqual(request.id, [9, 7]);
    assert.equal(request.getBytes().readUInt32LE(4) & 1, 1);
    assert.equal(options.abortSignal, undefined);
    assert.equal(options.maxRetryCount, 0);
  } }, me);
  await api.deleteMessages('55', [9, 7], true);
  await assert.rejects(api.deleteMessages('55', [9], false), /everyone/);
});
test('peer normalization separates private chats, basic groups, and supergroups', () => {
  for (const [peerId, expected] of [[new Api.PeerUser({ userId: 55n }), null], [new Api.PeerChannel({ channelId: 55n }), 'channel:55'], [new Api.PeerChat({ chatId: 55n }), '55']]) {
    assert.equal(normalizeMessage(new Api.Message({ id: 1, peerId, date: 1, message: 'Test' })).peerId, expected);
  }
  assert.equal(normalizeMessage(new Api.MessageEmpty({ id: 1 })).kind, 'empty');
});
test('real service/empty constructors preserve the distinction between absent and wrong peers',()=>{
  const empty=normalizeMessage(new Api.MessageEmpty({id:100}));
  assert.equal(empty.kind,'empty');assert.equal(empty.peerType,'missing');assert.equal(empty.date,undefined);
  const privateEmpty=normalizeMessage(new Api.MessageEmpty({id:100,peerId:new Api.PeerUser({userId:55n})}));
  assert.equal(privateEmpty.peerId,null);assert.equal(privateEmpty.peerType,'user');
  const service=normalizeMessage(new Api.MessageService({id:100,peerId:new Api.PeerChat({chatId:55n}),date:100,action:new Api.MessageActionChatEditTitle({title:'PRIVATE TITLE'})}));
  assert.equal(service.kind,'service');assert.equal(service.peerId,'55');assert.equal(service.telegramType,'MessageService');
});
test('group picker excludes broadcast channels, private chats, migrated and left groups', async () => {
  const api = createAdapter({ async *iterDialogs() {
    for (const entity of [chat, new Api.Channel({ id: 66n, title: 'Supergroup' }), new Api.User({ id: 1n }), new Api.Chat({ ...chat, id: 77n, migratedTo: new Api.InputChannel({ channelId: 78n, accessHash: 1n }) }), new Api.Chat({ ...chat, id: 88n, left: true })]) yield { entity };
  } }, me);
  assert.deepEqual((await api.listGroups()).map(g => g.id), ['55']);
});
test('client can be constructed with an explicit WebSocket transport', async () => {
  const client = createClient(12345, 'a'.repeat(32));
  assert.equal(client._transport.webSocket, true);
  await client.disconnect();
});

test('includes a 17-member supergroup and archived groups, sorted by latest message rather than name or pin', async () => {
  const folders = [];
  const supergroup = new Api.Channel({ id: 55n, title: 'Z small group', megagroup: true, accessHash: 123n, participantsCount: 17 });
  const archived = new Api.Chat({ ...chat, id: 77n, title: 'Archived group' });
  const api = createAdapter({ async *iterDialogs({ folder }) {
    folders.push(folder);
    if (folder === 0) {
      yield { entity: chat, message: { date: 100 }, pinned: true };
      yield { entity: supergroup, message: { date: 300 } };
    } else {
      yield { entity: archived, message: { date: 200 } };
      yield { entity: supergroup, message: { date: 300 } };
    }
  } }, me);
  const groups = await api.listGroups();
  assert.deepEqual(folders, [0, 1]);
  assert.deepEqual(groups.map(g => g.id), ['channel:55', '77', '55']);
  assert.equal(groups[0].members, 17);
  assert.equal(groups[0].kind, 'supergroup');
  assert.equal(groups[1].archived, true);
});

test('picker exhausts a large dialog iterator and puts unknown message dates last', async () => {
  const api = createAdapter({ async *iterDialogs({ folder }) {
    if (folder) return;
    yield { entity: new Api.Chat({ ...chat, id: 999n, title: 'A no date' }) };
    for (let i = 1; i <= 240; i++) yield { entity: new Api.Chat({ ...chat, id: BigInt(i) }), message: { date: i } };
  } }, me);
  const groups = await api.listGroups();
  assert.equal(groups.length, 241);
  assert.equal(groups[0].id, '240');
  assert.equal(groups.at(-1).id, '999');
});

function supergroupClient({ creator = false, deleteMessages = true, broadcast = false, legacy = false } = {}) {
  const requests = [];
  const entity = new Api.Channel({ id: 55n, title: 'Small group', megagroup: true, participantsCount: 17,
    creator, broadcast, accessHash: 123n, adminRights: new Api.ChatAdminRights({ deleteMessages }) });
  return {
    requests,
    async *iterDialogs({ folder }) { if (!folder) yield { entity, message: { date: 500 } }; },
    async invoke(request, dc, options) {
      requests.push(request);
      assert.ok(request.getBytes().length > 0);
      if (request instanceof Api.channels.GetFullChannel) return { chats: [entity], fullChat: { participantsCount: 17, migratedFromChatId: legacy ? 100n : undefined } };
      if (request instanceof Api.messages.GetHistory) {
        assert.ok(request.peer instanceof Api.InputPeerChannel);
        assert.equal(request.peer.channelId.toString(), '55');
        assert.equal(request.peer.accessHash.toString(), '123');
        return { messages: [] };
      }
      assert.equal(request.channel.channelId.toString(), '55');
      if (request instanceof Api.channels.GetMessages) return { messages: request.id.map(input => new Api.Message({ id: input.id, peerId: new Api.PeerChannel({ channelId: 55n }), date: 1, message: 'Hi' })) };
      assert.ok(request instanceof Api.channels.DeleteMessages);
      assert.equal(options.maxRetryCount, 0);
      assert.equal(options.abortSignal, undefined);
      return {};
    },
  };
}

test('supergroup uses channel-specific APIs for permissions, verification and deletion', async () => {
  const client = supergroupClient(); const api = createAdapter(client, me);
  await api.listGroups();
  const group = await api.getGroup('channel:55');
  assert.equal(group.members, 17); assert.equal(group.isAdmin, true); assert.equal(group.kind, 'supergroup');
  await api.deleteMessages(group.id, [9, 7], true);
  assert.deepEqual(client.requests.map(r => r.className), ['channels.GetFullChannel', 'channels.DeleteMessages']);
  assert.ok(!client.requests.some(r => r instanceof Api.messages.DeleteMessages));
});

test('supergroup requires delete permission or creator role and reports legacy history', async () => {
  for (const [options, expected] of [[{ deleteMessages: false }, false], [{ deleteMessages: false, creator: true, legacy: true }, true]]) {
    const api = createAdapter(supergroupClient(options), me); await api.listGroups();
    const group = await api.getGroup('channel:55');
    assert.equal(group.isAdmin, expected);
    assert.equal(group.legacyHistory, !!options.legacy);
  }
});

test('unknown channel reference never falls back to account-wide message deletion', async () => {
  let calls = 0;
  const api = createAdapter({ invoke: async () => calls++ }, me);
  await assert.rejects(api.deleteMessages('channel:55', [1], true), /access information/);
  await assert.rejects(api.deleteMessages('channel:55', [1], false), /everyone/);
  assert.equal(calls, 0);
});

test('real dialog iterator paces RPC pages, not individual buffered groups', async () => {
  const client = createClient(12345, 'a'.repeat(32));
  let time = 0;
  const requests = [];
  client.invoke = async request => {
    assert.ok(request instanceof Api.messages.GetDialogs);
    requests.push({ time, folder: request.folderId, offset: request.offsetId });
    const ids = request.folderId ? [] : request.offsetId ? [101] : Array.from({ length: 100 }, (_, i) => i + 1);
    return new Api.messages.DialogsSlice({ count: request.folderId ? 0 : 101, users: [], messages: [],
      chats: ids.map(id => new Api.Chat({ ...chat, id: BigInt(id) })),
      dialogs: ids.map(id => new Api.Dialog({ peer: new Api.PeerChat({ chatId: BigInt(id) }), topMessage: id })),
    });
  };
  const rateGate = createRequestGate({ now: () => time, wait: async ms => { time += ms; } });
  const api = createRealAdapter(client, me, undefined, { rateGate });
  try {
    assert.equal((await api.listGroups()).length, 101);
    assert.deepEqual(requests, [
      { time: 0, folder: 0, offset: 0 },
      { time: 1000, folder: 0, offset: 100 },
      { time: 2000, folder: 1, offset: 0 },
    ]);
  } finally { await client.disconnect(); }
});

test('sender search is scoped to the chosen peer and InputPeerSelf with real serialized bounds', async () => {
  const api = createAdapter({ invoke: async request => {
    assert.ok(request instanceof Api.messages.Search); assert.ok(request.peer instanceof Api.InputPeerChat);
    assert.equal(request.peer.chatId.toString(),'55'); assert.ok(request.fromId instanceof Api.InputPeerSelf);
    assert.ok(request.filter instanceof Api.InputMessagesFilterEmpty); assert.equal(request.maxId,101); assert.equal(request.offsetId,90);
    assert.equal(request.minId,10);assert.equal(request.minDate,100);assert.equal(request.maxDate,200);
    assert.ok(request.getBytes().length>0);
    return {count:4,inexact:true,messages:[new Api.Message({id:80,peerId:new Api.PeerChat({chatId:55n}),fromId:new Api.PeerUser({userId:42n}),date:1,message:'own'})]};
  } }, me);
  const result=await api.searchMessages('55',{mine:true,maxId:101,offsetId:90,minId:10,minDate:100,maxDate:200});
  assert.equal(result.messages[0].senderId,'42');assert.equal(result.count,4);assert.equal(result.inexact,true);
});

test('picker labels owner, admin and member from existing dialog data without extra permission requests',async()=>{
  const entities=[
    new Api.Chat({...chat,id:1n,creator:true}),
    new Api.Chat({...chat,id:2n,adminRights:new Api.ChatAdminRights({inviteUsers:true})}),
    new Api.Chat({...chat,id:3n}),
    new Api.Channel({id:4n,title:'Owned',megagroup:true,creator:true}),
    new Api.Channel({id:5n,title:'Admin without delete permission',megagroup:true,adminRights:new Api.ChatAdminRights({inviteUsers:true})}),
    new Api.Channel({id:6n,title:'Member',megagroup:true}),
    new Api.Channel({id:7n,title:'Partial peer',megagroup:true,min:true}),
  ];
  const api=createAdapter({async *iterDialogs({folder}){if(!folder)for(const entity of entities)yield{entity};},invoke:async()=>{throw new Error('No additional requests for role labels');}},me);
  const roles=Object.fromEntries((await api.listGroups()).map(g=>[g.id,g.role]));
  assert.deepEqual(roles,{'1':'owner','2':'admin','3':'member','channel:4':'owner','channel:5':'admin','channel:6':'member','channel:7':'unknown'});
});
test('bulk own deletion serializes only InputPeerSelf and the exact channel, with no cutoff or ban',async()=>{
 const entity=new Api.Channel({id:55n,accessHash:123n,megagroup:true,title:'Supergroup',adminRights:new Api.ChatAdminRights({deleteMessages:true})});
 const requests=[];
 const api=createAdapter({async *iterDialogs({folder}){if(!folder)yield{entity};},async invoke(request,dc,options){
  requests.push(request);
  if(request instanceof Api.channels.GetFullChannel)return{chats:[entity],fullChat:{}};
  assert.ok(request instanceof Api.channels.DeleteParticipantHistory);
  assert.ok(request.participant instanceof Api.InputPeerSelf);
  assert.equal(request.channel.channelId.toString(),'55');assert.equal(request.channel.accessHash.toString(),'123');
  assert.equal(request.maxId,undefined);assert.equal(request.getBytes().length,28);
  assert.equal(options.abortSignal,undefined);assert.equal(options.maxRetryCount,0);return{offset:25};
 }},me);
 await api.listGroups();assert.equal((await api.getGroup('channel:55')).canDeleteOwnHistory,true);
 assert.deepEqual(await api.clearOwnHistory('channel:55','42'),{remaining:25});
 const count=requests.length;
 await assert.rejects(api.clearOwnHistory('channel:55','7'),/account changed/);
 await assert.rejects(api.clearOwnHistory('55','42'),/supergroups/);
 await assert.rejects(api.clearOwnHistory('channel:99','42'),/access information/);
 assert.equal(requests.length,count);
});
test('bulk own capability requires regular megagroup and deletion admin rights or creator',async()=>{
 for(const [flags,expected] of [[{megagroup:true},false],[{megagroup:true,creator:true},true],[{megagroup:true,monoforum:true,creator:true},false],[{gigagroup:true,creator:true},false]]){
  const entity=new Api.Channel({id:55n,accessHash:123n,title:'Group',...flags});
  const api=createAdapter({async *iterDialogs({folder}){if(!folder)yield{entity};},invoke:async()=>({chats:[entity],fullChat:{}})},me);
  await api.listGroups();assert.equal((await api.getGroup('channel:55')).canDeleteOwnHistory,expected);
 }
});

test('private sender search derives omitted sender only from out and keeps peer/sender scope for batched revoke',async()=>{
 const person=new Api.User({id:77n,accessHash:123n,firstName:'Person'}),requests=[];
 const api=createAdapter({async *iterDialogs({folder}){if(!folder)yield{entity:person};},invoke:async request=>{
  requests.push(request);assert.ok(request.getBytes().length);
  if(request instanceof Api.messages.Search){assert.ok(request.peer instanceof Api.InputPeerUser);assert.ok(request.fromId instanceof Api.InputPeerSelf);assert.equal(request.maxDate,200);return{messages:[
   new Api.Message({id:3,out:true,peerId:new Api.PeerUser({userId:77n}),date:100,message:'Mine'}),
   new Api.Message({id:2,peerId:new Api.PeerUser({userId:77n}),date:100,message:'Theirs'}),
   new Api.Message({id:1,out:true,fromId:new Api.PeerUser({userId:88n}),peerId:new Api.PeerUser({userId:77n}),date:100,message:'Mismatch'})]};}
  assert.ok(request instanceof Api.messages.DeleteMessages);assert.equal(request.revoke,true);assert.deepEqual(request.id,[3]);return{};
 }},me);
 await api.listGroups();const result=await api.searchMessages('user:77',{mine:true,minDate:50,maxDate:200});
 assert.deepEqual(result.messages.map(m=>m.senderId),['42','77','88']);assert.ok(result.messages.every(m=>m.peerId==='user:77'));
 await api.deleteMessages('user:77',[3],true);await assert.rejects(api.deleteMessages('user:99',[3],true));await assert.rejects(api.deleteMessages('user:77',[3,3],true));
 assert.equal(requests.length,2);
});

test('private chats reuse dialog listing and exclude bots and your own account', async () => {
  const person = new Api.User({ id: 77n, accessHash: 123n, firstName: 'Person' }), calls = [];
  const api = createAdapter({
    async *iterDialogs({ folder }) {
      if (folder) return;
      for (const entity of [person, new Api.User({ id: 42n, accessHash: 1n }), new Api.User({ id: 88n, accessHash: 1n, bot: true }), chat]) yield { entity, message: { date: 100 } };
    },
    invoke: async request => { calls.push(request); assert.ok(request instanceof Api.users.GetUsers); return [person]; },
  }, me);
  await api.listGroups();
  assert.deepEqual(api.getPrivateChats().map(p => p.id), ['user:77']);
  assert.equal(calls.length, 0);
  assert.equal((await api.getPrivateChat('user:77')).title, 'Person');
  await assert.rejects(api.getPrivateChat('user:88'));
  assert.equal(calls.length, 1);
});
