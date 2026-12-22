const els = {
  mic: document.getElementById('mic'),
  ring: document.getElementById('ring'),
  pillText: document.getElementById('pillText'),
  pillMeta: document.getElementById('pillMeta'),
  buffer: document.getElementById('buffer'),
  delay: document.getElementById('delay'),
  net: document.getElementById('net'),
  hint: document.getElementById('hint'),
  knob: document.getElementById('knob'),
  knobArc: document.getElementById('knobArc'),
  knobTick: document.getElementById('knobTick'),
  gainReadout: document.getElementById('gainReadout'),
  gainNote: document.getElementById('gainNote'),
  louder: document.getElementById('louder'),
  modeSeg: document.getElementById('modeSeg'),
  weekBars: document.getElementById('weekBars'),
  weekTotal: document.getElementById('weekTotal'),
  todayVal: document.getElementById('todayVal'),
  goalFill: document.getElementById('goalFill'),
  install: document.getElementById('install'),
  installNote: document.getElementById('installNote'),
  radar: document.getElementById('radar'),
  radarCard: document.querySelector('.radar-card'),
  rangeZone: document.getElementById('rangeZone'),
  rangeFill: document.getElementById('rangeFill'),
  rangeNote: document.getElementById('rangeNote'),
};

/* The token arrives in the link once, then stays: an installed app must keep
   working after a reload or a PC restart. */
const urlToken = new URLSearchParams(location.search).get('t') || '';
function readToken() {
  try {
    return urlToken || localStorage.getItem('pm.token') || '';
  } catch {
    return urlToken;
  }
}
const token = readToken();
if (urlToken) {
  try {
    localStorage.setItem('pm.token', urlToken);
  } catch {}
}

const standalone =
  window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installPrompt = null;
let sawInstallPrompt = false;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let ws = null;
let socketReady = null;
let audioCtx = null;
let micStream = null;
let worklet = null;
let running = false;
let targetRate = 48000;
let sentBytes = 0;
let wakeLock = null;
let keepAudio = null;
let keepUrl = null;
let pipVideo = null;
let pipStream = null;
let pipCanvas = null;
let pipCtx = null;
let pipTimer = null;
let reconnectTimer = null;
let pingTimer = null;
let netMs = 0;
let bufferMs = 0;
let jitterMs = 0;
let lastRtt = 0;
/* Link quality from 0 to 1. The radar blip moves toward the rim as it falls. */
let linkTarget = 1;
let radarQ = 1;

/* ---------------- phone diagnostics ----------------
 * Small text messages to the PC log, so the panel can show what happened on
 * the phone (screen off, PiP, audio state, socket close) after the fact.
 */

let lastPacketAt = 0;
let lastPipFail = 0;
let lastWlFail = 0;
const diagQueue = [];

function diagSend(msg) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(msg));
      return;
    } catch {}
  }
  diagQueue.push(msg);
  if (diagQueue.length > 40) diagQueue.shift();
}

function diag(ev, extra = {}) {
  diagSend(Object.assign({ type: 'diag', ev }, extra));
}

function diagState() {
  const track = micStream && micStream.getAudioTracks ? micStream.getAudioTracks()[0] : null;
  return {
    vis: document.visibilityState === 'visible' ? 'v' : 'h',
    pip: document.pictureInPictureElement ? 1 : 0,
    pipApi: document.pictureInPictureEnabled ? 1 : 0,
    ctx: audioCtx ? audioCtx.state : '-',
    keep: keepAudio ? (keepAudio.paused ? 'paused' : 'playing') : '-',
    mic: track ? `${track.readyState}${track.muted ? ':muted' : ''}` : '-',
    wl: wakeLock && !wakeLock.released ? 1 : 0,
    pkt: lastPacketAt ? `${Math.round(performance.now() - lastPacketAt)}ms` : '-',
  };
}

/* ---------------- settings ---------------- */

const settings = Object.assign(
  { gainDb: 0, mode: 'balanced' },
  readJSON('pm.settings.v1', {})
);

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? Object.assign(fallback, JSON.parse(raw)) : fallback;
  } catch {
    return fallback;
  }
}

function saveSettings() {
  try {
    localStorage.setItem('pm.settings.v1', JSON.stringify(settings));
  } catch {}
}

function profileLabel() {
  return `${settings.gainDb > 0 ? '+' : ''}${settings.gainDb} dB · raw · ${settings.mode}`;
}

function pushSettings() {
  saveSettings();
  const msg = {
    gain: Math.pow(10, settings.gainDb / 20),
  };
  if (worklet) worklet.port.postMessage(msg);
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: 'profile', label: profileLabel() }));
    ws.send(JSON.stringify({ type: 'mode', mode: settings.mode }));
  }
  paintSound();
}

/* ---------------- status ---------------- */

function setMode(mode, text, hint) {
  document.body.dataset.state = mode;
  els.pillText.textContent = text;
  if (hint) els.hint.textContent = hint;
  paintRange();
  drawRadar(0);
}

function setMeta(text) {
  els.pillMeta.textContent = text;
}

function paintLatency() {
  const total = Math.round(bufferMs + netMs);
  els.buffer.textContent = bufferMs ? `${Math.round(bufferMs)} ms` : '—';
  els.net.textContent = netMs ? `${Math.round(netMs)} ms` : '—';
  els.delay.textContent = running ? `${total} ms` : '—';
  document.body.dataset.delay = total < 40 ? 'low' : total < 90 ? 'ok' : 'high';
  if (running) setMeta(`${Math.round(targetRate / 1000)}k · ${total}ms`);
}

/* ---------------- socket ---------------- */

function connect() {
  if (ws && ws.readyState <= 1) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?t=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';

  socketReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 4000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new Error('closed'));
    });
  });
  socketReady.catch(() => {});

  ws.onopen = () => {
    if (ws && ws.readyState === 1) {
      while (diagQueue.length) ws.send(JSON.stringify(diagQueue.shift()));
      ws.send(JSON.stringify({ type: 'profile', label: profileLabel() }));
      ws.send(JSON.stringify({ type: 'mode', mode: settings.mode }));
    }
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'hello') {
      targetRate = msg.rate || 48000;
      setMeta(`${(targetRate / 1000).toFixed(0)}k`);
    } else if (msg.type === 'stats') {
      bufferMs = msg.bufferMs || 0;
      paintLatency();
    } else if (msg.type === 'pong') {
      const rtt = performance.now() - msg.t;
      netMs = Math.max(0, rtt / 2);
      // Jitter: how much the round trip jumps around. A steady link feels close.
      if (lastRtt) jitterMs = jitterMs * 0.75 + Math.abs(rtt - lastRtt) * 0.25;
      lastRtt = rtt;
      const score = 1 - (rtt - 12) / 150 - jitterMs / 50;
      linkTarget = Math.max(0, Math.min(1, score));
      paintLatency();
      paintRange();
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'net', rtt }));
    } else if (msg.type === 'superseded') {
      setMode('error', 'taken over', 'Another phone connected. Tap to take it back.');
      stop(false);
    }
  };

  ws.onclose = (ev) => {
    ws = null;
    diag('ws:close', { code: ev ? ev.code : 0, reason: (ev && ev.reason) || '' });
    if (running) {
      setMode('starting', 'reconnecting', 'The PC connection dropped. Trying again…');
      scheduleReconnect();
    }
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!running) return;
    connect();
    if (socketReady) {
      socketReady.then(
        () => setMode('live', 'live'),
        () => scheduleReconnect()
      );
    }
  }, 1200);
}

function startPing() {
  stopPing();
  const beat = () => {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'ping', t: performance.now() }));
      ws.send(JSON.stringify(Object.assign({ type: 'diag', ev: 'hb' }, diagState())));
    }
    // Phones drop the screen lock in some modes. Take it again while visible.
    if (running && document.visibilityState === 'visible' && !wakeLock) requestWakeLock();
  };
  beat();
  pingTimer = setInterval(beat, 2000);
}

function stopPing() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
}

/* ---------------- audio ---------------- */

function onPacket(ev) {
  lastPacketAt = performance.now();
  const d = ev.data;
  if (!d || !d.pcm) return;
  const level = Math.min(1, Math.pow((d.level || 0) * 5.5, 0.75));
  if (level > meterTarget) meterTarget = level;
  ensureLoop();

  if (!running || !ws || ws.readyState !== 1) return;
  ws.send(d.pcm);
  sentBytes += d.pcm.byteLength;
}

async function start() {
  if (!token) {
    setMode('error', 'no link', 'Open the link or QR code from your PC once, then install this app.');
    shake();
    return;
  }
  setMode('starting', 'starting', 'Allow the microphone when your browser asks.');
  diag('start');
  // Start inside the tap: browsers allow media playback only after a gesture.
  startKeepAlive();
  startPip();
  try {
    connect();
    await socketReady;
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });
    micStream.getAudioTracks().forEach((t) => {
      t.onended = () => diag('mic:ended');
      t.onmute = () => diag('mic:muted');
      t.onunmute = () => diag('mic:unmuted');
    });
    audioCtx = new AudioContext({ sampleRate: targetRate, latencyHint: 'interactive' });
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    audioCtx.onstatechange = () => {
      diag('ctx', { state: audioCtx ? audioCtx.state : '-' });
      if (running && audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    };
    await audioCtx.audioWorklet.addModule('worklet.js');
    worklet = new AudioWorkletNode(audioCtx, 'pocketmic-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    const source = audioCtx.createMediaStreamSource(micStream);
    const mute = audioCtx.createGain();
    mute.gain.value = 0;
    source.connect(worklet);
    worklet.connect(mute);
    mute.connect(audioCtx.destination);
    worklet.port.onmessage = onPacket;
    worklet.port.postMessage('start');
    pushSettings();

    running = true;
    linkTarget = 1;
    lastRtt = 0;
    jitterMs = 0;
    paintRange();
    els.mic.setAttribute('aria-pressed', 'true');
    els.mic.setAttribute('aria-label', 'Stop sending audio');
    setMode('live', 'live', 'Streaming to your PC. Keep the screen on.');
    paintLatency();
    startPing();
    ensureLoop();
    requestWakeLock();
    startKeepAlive();
    startSession();
    buzz(8);
    // The socket can drop while the microphone permission prompt is open.
    if (!ws || ws.readyState > 1) {
      connect();
      scheduleReconnect();
    }
  } catch (err) {
    const denied = err && err.name === 'NotAllowedError';
    setMode(
      'error',
      denied ? 'mic blocked' : 'cannot start',
      denied
        ? 'Your browser blocked the microphone. Allow it in site settings, then tap again.'
        : `Could not start: ${err && err.message ? err.message : 'unknown error'}`
    );
    shake();
    await stop(false);
  }
}

async function stop(updateUi = true) {
  running = false;
  diag('stop');
  meterTarget = 0;
  els.mic.setAttribute('aria-pressed', 'false');
  els.mic.setAttribute('aria-label', 'Start sending audio');
  stopPing();
  endSession();
  stopKeepAlive();
  stopPip();
  if (worklet) {
    try {
      worklet.port.postMessage('stop');
      worklet.port.onmessage = null;
      worklet.disconnect();
    } catch {}
    worklet = null;
  }
  if (audioCtx) {
    try {
      await audioCtx.close();
    } catch {}
    audioCtx = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  releaseWakeLock();
  setMeta('');
  netMs = 0;
  bufferMs = 0;
  jitterMs = 0;
  lastRtt = 0;
  paintRange();
  if (updateUi) {
    setMode('idle', 'waiting', "Tap to send this phone's microphone to the PC.");
    paintLatency();
    ensureLoop();
  }
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) return;
  if (document.visibilityState !== 'visible') return;
  if (wakeLock && !wakeLock.released) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
      diag('wl:release');
    });
  } catch (e) {
    const now = performance.now();
    if (now - lastWlFail > 10000) {
      lastWlFail = now;
      diag('wl:fail', { msg: `${e && e.name}` });
    }
  }
}

function releaseWakeLock() {
  if (wakeLock) {
    try {
      wakeLock.release();
    } catch {}
    wakeLock = null;
  }
}

/* ---------------- screen-off keep-alive ----------------
 * Android Chrome only gives a page a background media session — and keeps
 * its audio, microphone and network alive with the screen off — while an
 * HTMLAudioElement is playing. So while streaming we loop a quiet 10 s file
 * (a real track, not silence) and publish MediaSession details.
 */

function makeQuietWav(seconds = 10, rate = 8000) {
  const n = seconds * rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const tag = (off, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  tag(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  tag(36, 'data');
  dv.setUint32(40, n * 2, true);
  // ±1 LSB: not digital silence, but inaudible.
  for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, i % 40 < 20 ? 1 : -1, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function startKeepAlive() {
  if (!running && document.body.dataset.state !== 'starting') return;
  try {
    if (!keepUrl) keepUrl = makeQuietWav();
    if (!keepAudio) {
      keepAudio = new Audio(keepUrl);
      keepAudio.loop = true;
      keepAudio.preload = 'auto';
      keepAudio.setAttribute('playsinline', '');
      keepAudio.addEventListener('pause', () => diag('keep:pause'));
      keepAudio.addEventListener('ended', () => diag('keep:ended'));
      keepAudio.addEventListener('error', () =>
        diag('keep:error', { code: keepAudio && keepAudio.error ? keepAudio.error.code : 0 })
      );
    }
    if (keepAudio.paused)
      keepAudio.play().catch((e) => diag('keep:playfail', { msg: `${e && e.name}` }));
  } catch {}
  try {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'PocketMic is live',
        artist: 'Phone mic for your PC',
        artwork: [{ src: new URL('icon-192.png', location.href).href, sizes: '192x192', type: 'image/png' }],
      });
      navigator.mediaSession.playbackState = 'playing';
    }
  } catch {}
}

function stopKeepAlive() {
  if (keepAudio) {
    try {
      keepAudio.pause();
      keepAudio.removeAttribute('src');
      keepAudio.load();
    } catch {}
    keepAudio = null;
  }
  try {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
      navigator.mediaSession.metadata = null;
    }
  } catch {}
}

/* ---------------- picture-in-picture keep-alive ----------------
 * Android Chrome stops microphone capture when the page goes hidden (screen
 * off). A live PiP window keeps the page active, so the mic stays on.
 */

function drawPip() {
  const ctx = pipCtx;
  if (!ctx) return;
  const s = 160;
  ctx.fillStyle = '#050708';
  ctx.fillRect(0, 0, s, s);
  const live = running && document.body.dataset.state === 'live';
  const wob = live ? Math.sin(Date.now() / 420) * 3 : 0;
  const r = 30 + wob;
  const glow = ctx.createRadialGradient(80, 80, 4, 80, 80, r * 2);
  glow.addColorStop(0, live ? 'rgba(124,249,211,0.8)' : 'rgba(94,107,105,0.45)');
  glow.addColorStop(0.45, live ? 'rgba(138,216,255,0.3)' : 'rgba(94,107,105,0.1)');
  glow.addColorStop(1, 'rgba(5,7,8,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(80, 80, r * 2, 0, Math.PI * 2);
  ctx.fill();
  const gem = ctx.createLinearGradient(50, 50, 110, 110);
  gem.addColorStop(0, live ? '#7cf9d3' : '#3a4644');
  gem.addColorStop(0.5, live ? '#dff5b0' : '#232d2b');
  gem.addColorStop(1, live ? '#8ad8ff' : '#18201f');
  ctx.fillStyle = gem;
  ctx.beginPath();
  ctx.arc(80, 80, r * 0.62, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#8d9a98';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('PocketMic', 80, 148);
}

function startPip() {
  try {
    if (!document.pictureInPictureEnabled) {
      const now = performance.now();
      if (now - lastPipFail > 4000) {
        lastPipFail = now;
        diag('pip:noapi');
      }
      return;
    }
    if (pipVideo) {
      if (!document.pictureInPictureElement && pipVideo.requestPictureInPicture) {
        pipVideo.requestPictureInPicture().catch(() => {});
      }
      return;
    }
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 160;
    pipCanvas = c;
    pipCtx = c.getContext('2d');
    drawPip();
    pipStream = c.captureStream(10);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.srcObject = pipStream;
    pipVideo = v;
    pipTimer = setInterval(drawPip, 400);
    const ask = () => {
      if (!v.requestPictureInPicture) return;
      if (document.pictureInPictureElement) return;
      v.requestPictureInPicture().catch((e) => {
        const now = performance.now();
        if (now - lastPipFail > 4000) {
          lastPipFail = now;
          diag('pip:fail', { msg: `${e && e.name}: ${e && e.message}` });
        }
      });
    };
    v.addEventListener('enterpictureinpicture', () => {
      diag('pip:enter', { w: v.videoWidth, h: v.videoHeight });
      if (running) setMode('live', 'live', 'Streaming to your PC. You can turn the screen off.');
    });
    v.addEventListener('leavepictureinpicture', () => diag('pip:leave'));
    v.addEventListener('loadedmetadata', ask, { once: true });
    const p = v.play();
    if (p && p.then) p.then(ask, ask);
    else ask();
  } catch {}
}

function stopPip() {
  if (pipTimer) clearInterval(pipTimer);
  pipTimer = null;
  if (document.pictureInPictureElement) {
    try {
      document.exitPictureInPicture().catch(() => {});
    } catch {}
  }
  if (pipVideo) {
    try {
      pipVideo.pause();
      pipVideo.srcObject = null;
    } catch {}
    pipVideo = null;
  }
  if (pipStream) {
    try {
      pipStream.getTracks().forEach((t) => t.stop());
    } catch {}
    pipStream = null;
  }
  pipCanvas = null;
  pipCtx = null;
}

function buzz(ms) {
  try {
    if (navigator.vibrate && !reducedMotion) navigator.vibrate(ms);
  } catch {}
}

els.mic.addEventListener('click', () => {
  if (running) stop();
  else start();
});

function resumeAudio() {
  if (!running) return;
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (keepAudio && keepAudio.paused) keepAudio.play().catch(() => {});
  startPing();
}

document.addEventListener('visibilitychange', () => {
  if (!running) return;
  diag('vis', { state: document.visibilityState });
  if (document.visibilityState === 'visible') {
    if (!ws) {
      connect();
      if (socketReady) {
        socketReady.then(
          () => running && setMode('live', 'live'),
          () => scheduleReconnect()
        );
      }
    }
    resumeAudio();
    requestWakeLock();
  } else {
    // Screen off or app hidden: keep the media session and the link alive.
    startKeepAlive();
  }
});

window.addEventListener('pagehide', () => diag('pagehide'));
window.addEventListener('pageshow', () => diag('pageshow'));
document.addEventListener('freeze', () => diag('freeze'));
document.addEventListener('resume', () => diag('resume'));

window.addEventListener('online', () => {
  if (running && !ws) {
    connect();
    if (socketReady) {
      socketReady.then(
        () => setMode('live', 'live'),
        () => scheduleReconnect()
      );
    }
  }
});

// Any touch wakes the screen lock again if the browser dropped it.
document.addEventListener('pointerdown', () => {
  if (running) {
    requestWakeLock();
    if (keepAudio && keepAudio.paused) keepAudio.play().catch(() => {});
    if (pipVideo && !document.pictureInPictureElement) startPip();
  }
});

/* ---------------- sound controls ---------------- */

const GAIN_MIN = -12;
const GAIN_MAX = 24;

function paintSound() {
  const pct = (settings.gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN);
  const ARC = 2 * Math.PI * 42 * 0.75;
  els.knobArc.style.strokeDasharray = `${ARC}`;
  els.knobArc.style.strokeDashoffset = `${ARC * (1 - pct)}`;
  els.knobTick.style.transform = `rotate(${-135 + 270 * pct}deg)`;
  els.knob.setAttribute('aria-valuenow', String(settings.gainDb));
  els.gainReadout.textContent = `${settings.gainDb > 0 ? '+' : ''}${settings.gainDb} dB`;
  els.gainNote.textContent =
    settings.gainDb >= 18
      ? 'Very loud. The limiter protects the sound.'
      : settings.gainDb > 0
        ? 'Louder in the PC. Watch the ring for clipping.'
        : 'Move the knob up if people say you are quiet.';

  els.modeSeg.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === settings.mode;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.classList.toggle('on', on);
  });
  els.modeSeg.style.setProperty(
    '--i',
    String(settings.mode === 'ultra' ? 0 : settings.mode === 'balanced' ? 1 : 2)
  );
}

let lastBuzz = 0;
function tickBuzz() {
  const now = performance.now();
  if (now - lastBuzz > 90) {
    lastBuzz = now;
    buzz(4);
  }
}

function setGain(db) {
  const next = Math.max(GAIN_MIN, Math.min(GAIN_MAX, Math.round(db)));
  if (next === settings.gainDb) return;
  settings.gainDb = next;
  pushSettings();
  tickBuzz();
}

let drag = null;
els.knob.addEventListener('pointerdown', (e) => {
  drag = { y: e.clientY, db: settings.gainDb };
  els.knob.setPointerCapture(e.pointerId);
  els.knob.classList.add('dragging');
});
els.knob.addEventListener('pointermove', (e) => {
  if (!drag) return;
  setGain(drag.db + (drag.y - e.clientY) * 0.28);
});
els.knob.addEventListener('pointerup', () => {
  drag = null;
  els.knob.classList.remove('dragging');
});
els.knob.addEventListener('pointercancel', () => {
  drag = null;
  els.knob.classList.remove('dragging');
});
els.knob.addEventListener('wheel', (e) => {
  e.preventDefault();
  setGain(settings.gainDb + (e.deltaY < 0 ? 1 : -1));
});
els.knob.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') setGain(settings.gainDb + 1);
  if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') setGain(settings.gainDb - 1);
});

els.louder.addEventListener('click', () => {
  setGain(settings.gainDb + 6);
  els.louder.animate(
    [{ transform: 'scale(1)' }, { transform: 'scale(0.94)' }, { transform: 'scale(1)' }],
    { duration: 180, easing: 'ease-out' }
  );
});

els.modeSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  settings.mode = btn.dataset.v;
  pushSettings();
  buzz(6);
});

/* ---------------- usage calendar ---------------- */

const DAYS_KEY = 'pm.days.v1';
const DAILY_GOAL_MIN = 30;
let sessionStart = 0;
let sessionTick = null;

function pad(n) {
  return String(n).padStart(2, '0');
}

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function loadDays() {
  try {
    return JSON.parse(localStorage.getItem(DAYS_KEY)) || {};
  } catch {
    return {};
  }
}

function addSeconds(sec) {
  if (sec <= 0) return;
  const days = loadDays();
  const k = dayKey();
  days[k] = (days[k] || 0) + sec;
  try {
    localStorage.setItem(DAYS_KEY, JSON.stringify(days));
  } catch {}
  paintWeek();
}

function startSession() {
  sessionStart = Date.now();
  if (sessionTick) clearInterval(sessionTick);
  sessionTick = setInterval(() => {
    if (!running || !sessionStart) return;
    const now = Date.now();
    const sec = (now - sessionStart) / 1000;
    if (sec >= 5) {
      addSeconds(Math.round(sec));
      sessionStart = now;
    }
  }, 5000);
}

function endSession() {
  if (sessionTick) clearInterval(sessionTick);
  sessionTick = null;
  if (sessionStart) {
    addSeconds(Math.round((Date.now() - sessionStart) / 1000));
    sessionStart = 0;
  }
}

const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function paintWeek() {
  const days = loadDays();
  const today = new Date();
  const rows = [];
  let total = 0;
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = dayKey(d);
    const min = Math.round((days[key] || 0) / 60);
    total += (days[key] || 0) / 60;
    rows.push({ key, min, letter: DAY_LETTERS[d.getDay()], today: i === 0 });
  }
  const peak = Math.max(DAILY_GOAL_MIN, ...rows.map((r) => r.min));
  els.weekBars.innerHTML = rows
    .map(
      (r, i) =>
        `<div class="day${r.today ? ' today' : ''}" title="${r.key}: ${r.min} min">
           <div class="bar-track"><i style="--h:${Math.max(4, (r.min / peak) * 100)}%;--d:${i * 40}ms;${r.min ? '' : 'opacity:.25'}"></i></div>
           <span>${r.letter}</span>
         </div>`
    )
    .join('');
  els.weekTotal.textContent = `${Math.round(total)} min`;
  const todayMin = rows[rows.length - 1].min;
  els.todayVal.textContent = `${todayMin} / ${DAILY_GOAL_MIN} min`;
  els.goalFill.style.width = `${Math.min(100, (todayMin / DAILY_GOAL_MIN) * 100)}%`;
}

/* ---------------- link range ---------------- */

const ZONE_LABEL = {
  close: 'strong',
  near: 'good',
  fair: 'fair',
  far: 'weak',
  edge: 'edge',
};

const ZONE_NOTE = {
  close: 'Strong link. Move around freely.',
  near: 'Good link. Walk further and the blip drifts out.',
  fair: 'Link is dropping. Move a little closer.',
  far: 'Weak link. Audio may stutter. Move closer.',
  edge: 'At the edge. The PC may lose the audio.',
};

function rangeZone(rtt) {
  if (rtt < 18) return 'close';
  if (rtt < 40) return 'near';
  if (rtt < 80) return 'fair';
  if (rtt < 130) return 'far';
  return 'edge';
}

function paintRange() {
  if (!els.radarCard) return;
  const liveNow = running && document.body.dataset.state === 'live';
  const rtt = Math.round(netMs * 2);
  if (!running) {
    els.radarCard.dataset.zone = 'off';
    els.rangeZone.textContent = '—';
    els.rangeFill.style.width = '0%';
    els.rangeNote.textContent = 'Start audio to see how far you are from the PC.';
    return;
  }
  if (!liveNow) {
    // Streaming was asked for, but the PC link is gone.
    els.radarCard.dataset.zone = 'edge';
    els.rangeZone.textContent = 'no signal';
    els.rangeFill.style.width = '0%';
    els.rangeNote.textContent = 'The PC link dropped. Move closer; it reconnects by itself.';
    return;
  }
  const zone = rangeZone(rtt);
  els.radarCard.dataset.zone = zone;
  els.rangeZone.textContent = ZONE_LABEL[zone];
  els.rangeFill.style.width = `${Math.round(Math.max(0, Math.min(1, linkTarget)) * 100)}%`;
  els.rangeNote.textContent = `${ZONE_NOTE[zone]} · ${rtt} ms round trip`;
}

/* ---------------- radar ---------------- */

const rcanvas = els.radar;
const rctx = rcanvas ? rcanvas.getContext('2d') : null;
const rDpr = Math.min(window.devicePixelRatio || 1, 2);
let rW = 0;
let rH = 0;
let radarAngle = 0;
let blipAngle = -Math.PI / 2;

function sizeRadar() {
  if (!rcanvas || !rctx) return;
  const rect = rcanvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (rcanvas.width !== w * rDpr || rcanvas.height !== h * rDpr) {
    rcanvas.width = w * rDpr;
    rcanvas.height = h * rDpr;
  }
  rW = rcanvas.width;
  rH = rcanvas.height;
  drawRadar(0);
}

function drawRadar(dt) {
  if (!rctx || !rW) return;
  const live = running && document.body.dataset.state === 'live';
  const cx = rW / 2;
  const cy = rH / 2;
  const R = Math.min(rW, rH) / 2 - 3 * rDpr;

  rctx.clearRect(0, 0, rW, rH);

  // Glass disc
  const disc = rctx.createRadialGradient(cx, cy, R * 0.05, cx, cy, R);
  disc.addColorStop(0, 'rgba(91,240,192,0.07)');
  disc.addColorStop(1, 'rgba(91,240,192,0.01)');
  rctx.fillStyle = disc;
  rctx.beginPath();
  rctx.arc(cx, cy, R, 0, Math.PI * 2);
  rctx.fill();

  // Rings at 1/3 and 2/3 of the way
  rctx.lineWidth = 1 * rDpr;
  for (const f of [0.34, 0.67, 1]) {
    rctx.strokeStyle = f === 1 ? 'rgba(237,241,245,0.1)' : 'rgba(237,241,245,0.06)';
    rctx.beginPath();
    rctx.arc(cx, cy, R * f, 0, Math.PI * 2);
    rctx.stroke();
  }

  // Spokes
  rctx.strokeStyle = 'rgba(237,241,245,0.05)';
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    rctx.beginPath();
    rctx.moveTo(cx + Math.cos(a) * R * 0.34, cy + Math.sin(a) * R * 0.34);
    rctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
    rctx.stroke();
  }

  if (live) {
    radarAngle = (radarAngle + dt * 1.15) % (Math.PI * 2);
    blipAngle += dt * 0.22;
    radarQ += (linkTarget - radarQ) * (1 - Math.pow(0.0025, Math.max(dt, 0.001)));
  }

  // Sweep
  if (live && rctx.createConicGradient) {
    const sweep = rctx.createConicGradient(radarAngle, cx, cy);
    sweep.addColorStop(0, 'rgba(91,240,192,0.20)');
    sweep.addColorStop(0.2, 'rgba(91,240,192,0.03)');
    sweep.addColorStop(0.26, 'rgba(91,240,192,0)');
    sweep.addColorStop(1, 'rgba(91,240,192,0)');
    rctx.fillStyle = sweep;
    rctx.beginPath();
    rctx.arc(cx, cy, R, 0, Math.PI * 2);
    rctx.fill();
  }

  const q = Math.max(0, Math.min(1, radarQ));
  const br = R * (0.18 + 0.82 * (1 - q));
  const zone = els.radarCard ? els.radarCard.dataset.zone : 'off';
  const warm = zone === 'far' || zone === 'edge';
  const rgb = warm ? '255,176,32' : '91,240,192';
  const bx = cx + Math.cos(blipAngle) * br;
  const by = cy + Math.sin(blipAngle) * br;

  // Ring at the current range
  if (live) {
    rctx.save();
    rctx.setLineDash([2 * rDpr, 3 * rDpr]);
    rctx.strokeStyle = `rgba(${rgb},0.22)`;
    rctx.lineWidth = 1 * rDpr;
    rctx.beginPath();
    rctx.arc(cx, cy, br, 0, Math.PI * 2);
    rctx.stroke();
    rctx.restore();
  }

  // Trail behind the blip
  for (let i = 3; i >= 1; i--) {
    const a = blipAngle - i * 0.14;
    const px = cx + Math.cos(a) * br;
    const py = cy + Math.sin(a) * br;
    rctx.fillStyle = `rgba(${rgb},${0.06 * (4 - i)})`;
    rctx.beginPath();
    rctx.arc(px, py, 1.8 * rDpr, 0, Math.PI * 2);
    rctx.fill();
  }

  // Blip
  const glow = rctx.createRadialGradient(bx, by, 0, bx, by, 9 * rDpr);
  glow.addColorStop(0, `rgba(${rgb},${live ? 0.5 : 0.18})`);
  glow.addColorStop(1, `rgba(${rgb},0)`);
  rctx.fillStyle = glow;
  rctx.beginPath();
  rctx.arc(bx, by, 9 * rDpr, 0, Math.PI * 2);
  rctx.fill();

  rctx.fillStyle = live ? `rgba(${rgb},0.95)` : 'rgba(134,143,155,0.5)';
  rctx.beginPath();
  rctx.arc(bx, by, 2.1 * rDpr, 0, Math.PI * 2);
  rctx.fill();

  // The PC sits in the middle
  rctx.fillStyle = 'rgba(237,241,245,0.55)';
  rctx.beginPath();
  rctx.arc(cx, cy, 1.6 * rDpr, 0, Math.PI * 2);
  rctx.fill();
}

/* ---------------- ring ---------------- */

const canvas = els.ring;
const g2d = canvas.getContext('2d');
const dpr = Math.min(window.devicePixelRatio || 1, 2);

let meter = 0;
let meterTarget = 0;
let raf = 0;
let lastT = 0;

function sizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  draw();
}

function draw() {
  const w = canvas.width;
  const h = canvas.height;
  if (!w || !h) return;
  const cx = w / 2;
  const cy = h / 2;
  const R = w * 0.4;
  const live = running && document.body.dataset.state === 'live';

  g2d.clearRect(0, 0, w, h);

  // Gauge ticks: 60 marks around the ring, every fifth longer and brighter.
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const major = i % 5 === 0;
    const r1 = R + (major ? 9 : 11) * dpr;
    const r2 = R + (major ? 19 : 15) * dpr;
    g2d.strokeStyle =
      live && major
        ? 'rgba(124,249,211,0.36)'
        : major
          ? 'rgba(238,243,242,0.17)'
          : 'rgba(238,243,242,0.08)';
    g2d.lineWidth = (major ? 1.4 : 1) * dpr;
    g2d.beginPath();
    g2d.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
    g2d.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
    g2d.stroke();
  }

  g2d.lineWidth = 1.5 * dpr;
  g2d.strokeStyle = 'rgba(238,243,242,0.08)';
  g2d.beginPath();
  g2d.arc(cx, cy, R, 0, Math.PI * 2);
  g2d.stroke();

  if (!live && meter < 0.005) return;

  if (live) {
    const glow = g2d.createRadialGradient(cx, cy, R * 0.45, cx, cy, R * 1.3);
    glow.addColorStop(0, 'rgba(91,240,192,0)');
    glow.addColorStop(0.55, `rgba(91,240,192,${0.05 + meter * 0.13})`);
    glow.addColorStop(1, 'rgba(91,240,192,0)');
    g2d.fillStyle = glow;
    g2d.beginPath();
    g2d.arc(cx, cy, R * 1.3, 0, Math.PI * 2);
    g2d.fill();
  }

  const lit = Math.min(1, meter);
  if (lit > 0.004) {
    const start = -Math.PI / 2;
    g2d.lineWidth = 4 * dpr;
    g2d.lineCap = 'round';
    g2d.strokeStyle = live ? 'rgba(91,240,192,0.95)' : 'rgba(141,154,152,0.55)';
    g2d.shadowColor = 'rgba(91,240,192,0.6)';
    g2d.shadowBlur = live ? 16 * dpr : 0;
    g2d.beginPath();
    g2d.arc(cx, cy, R, start, start + Math.PI * 2 * lit);
    g2d.stroke();
    g2d.shadowBlur = 0;
  }
}

function frame(t) {
  raf = 0;
  const dt = lastT ? Math.min(0.05, (t - lastT) / 1000) : 0;
  lastT = t;

  const k = meterTarget > meter ? 1 - Math.pow(0.0005, dt) : 1 - Math.pow(0.02, dt);
  meter += (meterTarget - meter) * k;
  meterTarget *= Math.pow(0.55, dt * 6);

  draw();
  drawRadar(dt);

  const live = running && document.body.dataset.state === 'live';
  if (live || meter > 0.006) {
    raf = requestAnimationFrame(frame);
  } else {
    lastT = 0;
    meter = 0;
    draw();
  }
}

function ensureLoop() {
  if (!raf) raf = requestAnimationFrame(frame);
}

function shake() {
  if (reducedMotion) return;
  els.mic.animate(
    [
      { transform: 'translateX(0)' },
      { transform: 'translateX(-4px)' },
      { transform: 'translateX(4px)' },
      { transform: 'translateX(-2px)' },
      { transform: 'translateX(0)' },
    ],
    { duration: 180, easing: 'ease-out' }
  );
}

window.addEventListener('resize', sizeCanvas);
new ResizeObserver(sizeCanvas).observe(canvas);

window.addEventListener('resize', sizeRadar);
if (rcanvas) new ResizeObserver(sizeRadar).observe(rcanvas);

/* ---------------- install to home screen ---------------- */

function showInstall(note) {
  if (standalone) return;
  els.install.hidden = false;
  if (note) els.installNote.textContent = note;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  sawInstallPrompt = true;
  showInstall('Tap to add it to your home screen');
});

/* Chrome offers no prompt when it does not trust the page. Say why, plainly. */
setTimeout(() => {
  if (sawInstallPrompt || standalone) return;
  showInstall(isIOS ? 'Share → Add to Home Screen' : 'First trust your PC, then install');
}, 2500);

window.addEventListener('appinstalled', () => {
  installPrompt = null;
  els.install.hidden = true;
  buzz(12);
});

els.install.addEventListener('click', async () => {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null;
    prompt.prompt();
    try {
      await prompt.userChoice;
    } catch {}
    els.install.hidden = true;
    buzz(8);
    return;
  }
  if (isIOS) {
    els.installNote.textContent = 'Share → Add to Home Screen';
  } else {
    // Android: explain the certificate step instead of leaving a dead end.
    location.href = 'install-help';
    return;
  }
  els.install.animate(
    [{ transform: 'scale(1)' }, { transform: 'scale(0.985)' }, { transform: 'scale(1)' }],
    { duration: 200, easing: 'ease-out' }
  );
});

/* ---------------- boot ---------------- */

paintSound();
paintWeek();
paintLatency();
paintRange();
linkTarget = 0;
sizeCanvas();
sizeRadar();

if (token) {
  connect();
  setMode('idle', 'waiting', "Tap to send this phone's microphone to the PC.");
} else {
  setMode('error', 'no link', 'Open the link or QR code from your PC once, then install this app.');
}

if (!standalone && (isIOS || window.isSecureContext)) {
  showInstall(isIOS ? 'Share → Add to Home Screen' : 'Tap to add it to your home screen');
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
