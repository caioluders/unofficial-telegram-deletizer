// Check the real MTProto library in an MV3 worker without opening a connection.
import { Api } from 'teleproto';
import { hash, randomBytes } from 'teleproto/platform/crypto/index';
import { gzip, gunzip } from 'teleproto/platform/compression/index';
import { createClient } from '../src/telegram.js';
const client=createClient(12345,'a'.repeat(32));
const bytes=new TextEncoder().encode('abc');
const request=new Api.messages.Search({peer:new Api.InputPeerChat({chatId:55n}),fromId:new Api.InputPeerSelf(),q:'',filter:new Api.InputMessagesFilterEmpty(),minDate:100,maxDate:200,minId:50,maxId:0,offsetId:0,addOffset:0,limit:100,hash:0n});
globalThis.libraryWorkerResult={webSocket:client._transport.webSocket,hash:hash('sha256',bytes).toString('hex'),randomLength:randomBytes(32).length,compressionRoundtrip:gunzip(gzip(bytes)).toString(),serialized:request.getBytes().length>0};
void client.disconnect();
