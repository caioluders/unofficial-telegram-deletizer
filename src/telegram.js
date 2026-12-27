import { Api, TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { WebSocketTransport } from 'teleproto/network';
import { checkpoint } from './util.js';
import { sortGroups } from './groups.js';
import { createRequestGate, HISTORY_REQUEST_GAP_MS } from './rate-limit.js';

export function createClient(apiId, apiHash, session = '') {
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
    transport: new WebSocketTransport(),
    connectionRetries: 3, reconnectRetries: 3, requestRetries: 3,
    floodSleepThreshold: 0, autoReconnect: true,
    deviceModel: 'Unofficial Telegram Deletizer · Chromium', appVersion: '3.2.1',
    langCode: 'en', systemLangCode: 'en',
  });
  client.setLogLevel('none');
  return client;
}

export function normalizeMessage(message) {
  const kind = message instanceof Api.MessageEmpty ? 'empty'
    : message instanceof Api.MessageService ? 'service'
      : message instanceof Api.Message ? 'message' : 'unsupported';
  return {
    id: message.id, kind,
    telegramType: message.className || 'unknown',
    peerType: message.peerId == null ? 'missing' : message.peerId instanceof Api.PeerChat ? 'chat'
      : message.peerId instanceof Api.PeerChannel ? 'channel' : message.peerId instanceof Api.PeerUser ? 'user' : 'unsupported',
    peerId: message.peerId instanceof Api.PeerChat ? message.peerId.chatId.toString()
      : message.peerId instanceof Api.PeerChannel ? `channel:${message.peerId.channelId}` : null,
    senderId: message.fromId instanceof Api.PeerUser ? message.fromId.userId.toString() : null,
    date: message.date, text: message.message?.slice(0, 180),
  };
}

export function createAdapter(client, me, onWait = () => {}, { rateGate } = {}) {
  const accountId = me.id.toString();
  const rateKey = `rate-limit:${accountId}`;
  const rateStore = globalThis.chrome?.storage?.local;
  const gate = rateGate ?? createRequestGate({
    onWait,
    loadState: async () => rateStore ? (await rateStore.get(rateKey))[rateKey] : undefined,
    saveState: async state => { if (rateStore) await rateStore.set({ [rateKey]: state }); },
  });
  const channels = new Map();
  const privatePeers = new Map(), privateChats = new Map();
  const isPerson = user => user instanceof Api.User && !user.bot && !user.deleted && !user.self && user.id.toString() !== accountId && !user.min && user.accessHash != null;
  const personInfo = user => ({ id:`user:${user.id}`, kind:"private", accountId, title:[user.firstName,user.lastName].filter(Boolean).join(" ") || user.username || `User ${user.id}`, username:user.username || "" });
  const privatePeer = id => {
    if (!/^user:[1-9]\d*$/.test(id) || !privatePeers.has(id) || id === `user:${accountId}`) throw new Error("Private chat access is missing. Refresh chats.");
    return privatePeers.get(id);
  };
  const isSupergroup = chat => chat instanceof Api.Channel && (chat.megagroup || chat.gigagroup) && !chat.broadcast;
  const parseId = id => {
    const match = /^(channel:)?([1-9]\d*)$/.exec(id);
    if (!match) throw new Error('Invalid group ID.');
    return { kind: match[1] ? 'supergroup' : 'basic', value: BigInt(match[2]) };
  };
  const rememberChannel = chat => {
    if (isSupergroup(chat) && chat.accessHash != null) {
      channels.set(`channel:${chat.id}`, new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash }));
    }
  };
  const getChannel = id => {
    const channel = channels.get(id);
    if (!channel) throw new Error('Group access information is missing. Refresh groups and preview again.');
    return channel;
  };
  const invoke = (request, signal, destructive = false, dcId) => gate.run(() => {
    checkpoint(signal);
    return client.invoke(request, dcId, {
      // Await an in-flight deletion's reply even after Stop; it cannot be undone.
      abortSignal: destructive ? undefined : signal,
      maxRetryCount: 0, floodSleepThreshold: 0, timeout: 45000,
    });
  }, { signal, lane: (request instanceof Api.messages.GetHistory || request instanceof Api.messages.Search) ? 'history' : 'default',
    minGapMs: (request instanceof Api.messages.GetHistory || request instanceof Api.messages.Search) ? HISTORY_REQUEST_GAP_MS : undefined });
  const getPeer = id => {
    if(id.startsWith('user:'))return privatePeer(id);
    const parsed = parseId(id);
    if (parsed.kind === 'basic') return new Api.InputPeerChat({ chatId: parsed.value });
    const channel = getChannel(id);
    return new Api.InputPeerChannel({ channelId: channel.channelId, accessHash: channel.accessHash });
  };
  return {
    getPrivateChats: () => sortGroups([...privateChats.values()]),
    async getPrivateChat(id, signal) {
      const peer = privatePeer(id);
      const result = await invoke(new Api.users.GetUsers({ id:[new Api.InputUser({userId:peer.userId,accessHash:peer.accessHash})] }), signal);
      const user = Array.isArray(result) && result.find(u=>u instanceof Api.User && `user:${u.id}`===id);
      if (!isPerson(user)) throw new Error('The selected person is unavailable, a bot, or your own account.');
      privatePeers.set(id,new Api.InputPeerUser({userId:user.id,accessHash:user.accessHash}));
      return personInfo(user);
    },
    async searchMessages(groupId, { mine = false, maxId = 0, minId = 0, minDate = 0, maxDate = 0, offsetId = 0, limit = 100 } = {}, signal) {
      if ( !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(maxId) || maxId < 0 || maxId > 2147483647 ||
          !Number.isSafeInteger(offsetId) || offsetId < 0 || offsetId >= 2147483647) throw new Error('Invalid search scope.');
      if (![minId, minDate, maxDate].every(n => Number.isSafeInteger(n) && n >= 0 && n < 2147483647)) throw new Error('Invalid search date or ID bounds.');
      const result = await invoke(new Api.messages.Search({ peer: getPeer(groupId), q: '',
        fromId: mine ? new Api.InputPeerSelf() : undefined, filter: new Api.InputMessagesFilterEmpty(), minDate, maxDate,
        offsetId, addOffset: 0, limit, maxId, minId, hash: BigInt(0) }), signal);
      if (!Array.isArray(result.messages)) throw new Error('Unexpected search response.');
      const messages = result.messages.map(message => {
        const normalized = normalizeMessage(message);
        if(groupId.startsWith('user:') && message.peerId instanceof Api.PeerUser) {
          normalized.peerId=`user:${message.peerId.userId}`;
          // Private messages may omit from_id; Telegram's out flag then identifies
          // the sender. An explicit foreign sender is never overridden.
          if(message.fromId==null)normalized.senderId=message.out===true?accountId:message.peerId.userId.toString();
        }
        return normalized;
      });
      const hasCount = Number.isSafeInteger(result.count) && result.count >= 0;
      const lowerBound = !hasCount && messages.length === limit;
      return { messages, count: hasCount ? result.count : messages.length, lowerBound,
        inexact: !!result.inexact || lowerBound };
    },
    async listGroups(signal) {
      const groups = new Map();
      privateChats.clear(); privatePeers.clear();
      // Read both folders explicitly, exhaust pagination, and deduplicate peers.
      // Pinned chats must not override chronological last-message ordering.
      // The iterator can issue several RPC pages internally. Pace those RPCs,
      // not each locally buffered dialog returned by iterator.next().
      const dialogClient = Object.create(client);
      dialogClient.invoke = request => invoke(request, signal);
      for (const folder of [0, 1]) {
        const iterator = dialogClient.iterDialogs({ folder })[Symbol.asyncIterator]();
        for (;;) {
          checkpoint(signal);
          const { value: dialog, done } = await iterator.next();
          checkpoint(signal);
          if (done) break;
          const chat = dialog.entity;
          if(isPerson(chat)) {
            const person={...personInfo(chat),archived:folder===1 || !!dialog.archived,lastMessageAt:Number(dialog.message?.date ?? dialog.date)||0};
            privatePeers.set(person.id,new Api.InputPeerUser({userId:chat.id,accessHash:chat.accessHash}));
            if(!privateChats.has(person.id) || person.lastMessageAt>=privateChats.get(person.id).lastMessageAt)privateChats.set(person.id,person);
          }
          if (!(chat instanceof Api.Chat || isSupergroup(chat)) || chat.migratedTo || chat.left || chat.deactivated) continue;
          const kind = isSupergroup(chat) ? 'supergroup' : 'basic';
          const id = kind === 'supergroup' ? `channel:${chat.id}` : chat.id.toString();
          rememberChannel(chat);
          const lastMessageAt = Number(dialog.message?.date ?? dialog.date) || 0;
          const role = chat.min ? 'unknown' : chat.creator ? 'owner' : chat.adminRights ? 'admin' : 'member';
          const group = { id, title: chat.title, kind, role, members: chat.participantsCount,
            archived: folder === 1 || !!dialog.archived, lastMessageAt };
          const previous = groups.get(id);
          if (!previous || group.lastMessageAt >= previous.lastMessageAt) groups.set(id, group);
        }
      }
      return sortGroups([...groups.values()]);
    },
    async getGroup(id, signal) {
      const parsed = parseId(id);
      if (parsed.kind === 'supergroup') {
        const result = await invoke(new Api.channels.GetFullChannel({ channel: getChannel(id) }), signal);
        const chat = result.chats.find(chat => isSupergroup(chat) && chat.id.toString() === parsed.value.toString());
        if (!chat) throw new Error('The selected supergroup is unavailable or is a broadcast channel.');
        rememberChannel(chat);
        return {
          id, title: chat.title, kind: 'supergroup', accountId,
          role: chat.creator ? 'owner' : chat.adminRights ? 'admin' : 'member',
          isAdmin: !!(chat.creator || chat.adminRights?.deleteMessages),
          canDeleteOwnHistory: !!(chat.megagroup && !chat.monoforum && (chat.creator || chat.adminRights?.deleteMessages)),
          migrated: false, left: !!chat.left, deactivated: !!chat.deactivated,
          members: result.fullChat.participantsCount ?? chat.participantsCount,
          legacyHistory: !!result.fullChat.migratedFromChatId,
        };
      }
      const result = await invoke(new Api.messages.GetFullChat({ chatId: parsed.value }), signal);
      const chat = result.chats.find(chat => chat instanceof Api.Chat && chat.id.toString() === id);
      if (!chat) throw new Error('The selected basic group is unavailable.');
      const participant = result.fullChat.participants?.participants?.find(p => p.userId.toString() === accountId);
      const creator = !!chat.creator || participant instanceof Api.ChatParticipantCreator;
      const isAdmin = creator || participant instanceof Api.ChatParticipantAdmin;
      return {
        id, title: chat.title, kind: 'basic', accountId, isAdmin, role: creator ? 'owner' : isAdmin ? 'admin' : 'member',
        migrated: !!chat.migratedTo, left: !!chat.left, deactivated: !!chat.deactivated,
        members: chat.participantsCount,
      };
    },
    async clearOwnHistory(groupId, expectedAccountId, signal) {
      if (expectedAccountId !== accountId) throw new Error('The signed-in account changed. Review again.');
      if (parseId(groupId).kind !== 'supergroup') throw new Error('Bulk sender deletion is available only for supergroups.');
      const result = await invoke(new Api.channels.DeleteParticipantHistory({
        channel: getChannel(groupId), participant: new Api.InputPeerSelf(),
      }), signal, true);
      return { remaining: result.offset };
    },
    async deleteMessages(groupId, ids, revoke, signal) {
      if (revoke !== true) throw new Error('Deletion for everyone is required.');
      if(!Array.isArray(ids)||!ids.length||ids.length>100||ids.some(id=>!Number.isSafeInteger(id)||id<=0||id>=2147483647)||new Set(ids).size!==ids.length)throw new Error('Invalid deletion IDs.');
      if(groupId.startsWith('user:')) {
        privatePeer(groupId);
        return invoke(new Api.messages.DeleteMessages({id:ids,revoke:true}),signal,true);
      }
      const parsed = parseId(groupId);
      // Channel message IDs are scoped to that channel. Never use the basic-group
      // delete method for them: the same integers can identify private messages.
      const request = parsed.kind === 'supergroup'
        ? new Api.channels.DeleteMessages({ channel: getChannel(groupId), id: ids })
        : new Api.messages.DeleteMessages({ id: ids, revoke: true });
      return invoke(request, signal, true);
    },
  };
}

export async function revokeSession(client) {
  await client.invoke(new Api.auth.LogOut(), undefined, { timeout: 15000, maxRetryCount: 0 });
  await client.disconnect();
}
