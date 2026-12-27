// Real browser-library smoke test, built only into a temporary test extension.
import { Api } from 'teleproto';
import { hash, randomBytes } from 'teleproto/platform/crypto/index';
import { gzip, gunzip } from 'teleproto/platform/compression/index';
import QRCode from 'qrcode';
import { createClient } from '../src/telegram.js';

const client = createClient(12345, 'a'.repeat(32));
const bytes = new TextEncoder().encode('abc');
const request = new Api.messages.DeleteMessages({ id: [1], revoke: true });
await QRCode.toCanvas(document.getElementById('qr'), 'tg://login?token=test', { width: 210 });
globalThis.libraryResult = {
  webSocket: client._transport.webSocket,
  hash: hash('sha256', bytes).toString('hex'),
  randomLength: randomBytes(32).length,
  compressionRoundtrip: gunzip(gzip(bytes)).toString(),
  revoke: (request.getBytes().readUInt32LE(4) & 1) === 1,
};
await client.disconnect();
