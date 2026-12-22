// Synthetic client: sends a 440 Hz tone as Int16 PCM, like the phone page does.
// Usage: node tools/test-client.mjs <url-with-token> [seconds]
const url = process.argv[2];
const seconds = Number(process.argv[3] || 3);
const RATE = 48000;
const BLOCK = 1024;

if (!url) {
  console.error('usage: node tools/test-client.mjs ws://host:port/ws?t=TOKEN [seconds]');
  process.exit(2);
}

const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';

ws.onopen = () => {
  console.log('connected');
  let n = 0;
  const total = Math.floor((seconds * RATE) / BLOCK);
  const timer = setInterval(() => {
    const buf = new Int16Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) {
      buf[i] = Math.round(Math.sin((2 * Math.PI * 440 * (n + i)) / RATE) * 8000);
    }
    n += BLOCK;
    ws.send(buf.buffer);
    if (++sent >= total) {
      clearInterval(timer);
      console.log(`sent ${total} blocks (${seconds}s)`);
      setTimeout(() => ws.close(), 300);
    }
  }, (BLOCK / RATE) * 1000);
  let sent = 0;
};

ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') console.log('server:', ev.data);
};

ws.onerror = (e) => {
  console.error('ws error', e.message || e);
  process.exit(1);
};

ws.onclose = () => {
  console.log('closed');
  process.exit(0);
};
