import QRCode from 'qrcode';
import { boot } from './app.js';
import { createClient, createAdapter, revokeSession } from './telegram.js';

boot({ createClient, createAdapter, revokeSession,
  renderQR: (canvas, uri) => QRCode.toCanvas(canvas, uri, {
    width: 210, margin: 2, errorCorrectionLevel: 'M',
    color: { dark: '#0c1017', light: '#ffffff' },
  }),
});
