/* PocketMic native UI: same layout and drawing as the browser app, driven by
   the native background microphone service through the Android bridge. */

const A = window.Android;
const els = {
  wordmark: document.getElementById('wordmark'),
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
  radar: document.getElementById('radar'),
  radarCard: document.querySelector('.radar-card'),
  rangeZone: document.getElementById('rangeZone'),
  rangeFill: document.getElementById('rangeFill'),
  rangeNote: document.getElementById('rangeNote'),
};

let st = {
  state: 'idle',
  hint: "Tap to send this phone's microphone to the PC.",
  running: false,
  bufferMs: 0,
  netMs: 0,
  rate: 48000,
  level: 0,
  gainDb: 0,
  mode: 'balanced',
  days: {},
};

function isRunning() {
  return st.state === 'starting' || st.state === 'live';
}

function buzz(ms) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch {}
}

/* ---------------- status ---------------- */

function setMeta(text) {
  els.pillMeta.textContent = text;
}

function paintState() {
  document.body.dataset.state = st.state;
  const label =
    st.state === 'live'
      ? 'live'
      : st.state === 'starting'
        ? 'starting'
        : st.state === 'error'
          ? 'error'
          : 'waiting';
  els.pillText.textContent = label;
  els.hint.textContent = st.hint || '';
}

function paintLatency() {
  const running = isRunning();
  const total = Math.round(st.bufferMs + st.netMs);
  els.buffer.textContent = st.bufferMs ? `${Math.round(st.bufferMs)} ms` : '—';
  els.net.textContent = st.netMs ? `${Math.round(st.netMs)} ms` : '—';
  els.delay.textContent = running ? `${total} ms` : '—';
  document.body.dataset.delay = total < 40 ? 'low' : total < 90 ? 'ok' : 'high';
  if (running) setMeta(`${Math.round(st.rate / 1000)}k · ${total}ms`);
  else setMeta('');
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

let linkTarget = 0;
let radarQ = 1;
let jitterMs = 0;
let lastRtt = 0;

function paintRange() {
  if (!els.radarCard) return;
  const running = isRunning();
  const liveNow = st.state === 'live';
  const rtt = Math.round(st.netMs * 2);
  if (!running) {
    els.radarCard.dataset.zone = 'off';
    els.rangeZone.textContent = '—';
    els.rangeFill.style.width = '0%';
    els.rangeNote.textContent = 'Start audio to see how far you are from the PC.';
    return;
  }
  if (!liveNow) {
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
  const live = st.state === 'live';
  const cx = rW / 2;
  const cy = rH / 2;
  const R = Math.min(rW, rH) / 2 - 3 * rDpr;

  rctx.clearRect(0, 0, rW, rH);

  const disc = rctx.createRadialGradient(cx, cy, R * 0.05, cx, cy, R);
  disc.addColorStop(0, 'rgba(91,240,192,0.07)');
  disc.addColorStop(1, 'rgba(91,240,192,0.01)');
  rctx.fillStyle = disc;
  rctx.beginPath();
  rctx.arc(cx, cy, R, 0, Math.PI * 2);
  rctx.fill();

  rctx.lineWidth = 1 * rDpr;
  for (const f of [0.34, 0.67, 1]) {
    rctx.strokeStyle = f === 1 ? 'rgba(237,241,245,0.1)' : 'rgba(237,241,245,0.06)';
    rctx.beginPath();
    rctx.arc(cx, cy, R * f, 0, Math.PI * 2);
    rctx.stroke();
  }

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

  for (let i = 3; i >= 1; i--) {
    const a = blipAngle - i * 0.14;
    const px = cx + Math.cos(a) * br;
    const py = cy + Math.sin(a) * br;
    rctx.fillStyle = `rgba(${rgb},${0.06 * (4 - i)})`;
    rctx.beginPath();
    rctx.arc(px, py, 1.8 * rDpr, 0, Math.PI * 2);
    rctx.fill();
  }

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
  const live = st.state === 'live';

  g2d.clearRect(0, 0, w, h);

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

  const live = st.state === 'live';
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

/* ---------------- sound controls ---------------- */

const GAIN_MIN = -12;
const GAIN_MAX = 24;

function paintSound() {
  const pct = (st.gainDb - GAIN_MIN) / (GAIN_MAX - GAIN_MIN);
  const ARC = 2 * Math.PI * 42 * 0.75;
  els.knobArc.style.strokeDasharray = `${ARC}`;
  els.knobArc.style.strokeDashoffset = `${ARC * (1 - pct)}`;
  els.knobTick.style.transform = `rotate(${-135 + 270 * pct}deg)`;
  els.knob.setAttribute('aria-valuenow', String(st.gainDb));
  els.gainReadout.textContent = `${st.gainDb > 0 ? '+' : ''}${st.gainDb} dB`;
  els.gainNote.textContent =
    st.gainDb >= 18
      ? 'Very loud. The limiter protects the sound.'
      : st.gainDb > 0
        ? 'Louder in the PC. Watch the ring for clipping.'
        : 'Move the knob up if people say you are quiet.';

  els.modeSeg.querySelectorAll('button').forEach((b) => {
    const on = b.dataset.v === st.mode;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.classList.toggle('on', on);
  });
  els.modeSeg.style.setProperty(
    '--i',
    String(st.mode === 'ultra' ? 0 : st.mode === 'balanced' ? 1 : 2)
  );
}

function setGain(db) {
  const next = Math.max(GAIN_MIN, Math.min(GAIN_MAX, Math.round(db)));
  if (next === st.gainDb) return;
  st.gainDb = next;
  paintSound();
  try {
    A.setGain(next);
  } catch {}
}

let drag = null;
els.knob.addEventListener('pointerdown', (e) => {
  drag = { y: e.clientY, db: st.gainDb };
  try {
    els.knob.setPointerCapture(e.pointerId);
  } catch {}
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
els.knob.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowRight') setGain(st.gainDb + 1);
  if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') setGain(st.gainDb - 1);
});

els.louder.addEventListener('click', () => {
  setGain(st.gainDb + 6);
  try {
    els.louder.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(0.94)' }, { transform: 'scale(1)' }],
      { duration: 180, easing: 'ease-out' }
    );
  } catch {}
});

els.modeSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  st.mode = btn.dataset.v;
  paintSound();
  try {
    A.setMode(st.mode);
  } catch {}
  buzz(6);
});

/* ---------------- usage calendar ---------------- */

const DAILY_GOAL_MIN = 30;

function pad(n) {
  return String(n).padStart(2, '0');
}

function dayKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function paintWeek() {
  const days = st.days || {};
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
        `<div class="day${r.today ? ' today' : ''}">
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

/* ---------------- controls ---------------- */

els.mic.addEventListener('click', () => {
  buzz(8);
  try {
    if (isRunning()) A.stop();
    else A.start();
  } catch {}
});

els.wordmark.addEventListener('click', () => {
  try {
    A.openSetup();
  } catch {}
});

/* ---------------- poll the native service ---------------- */

let paintedDays = '';
let paintedSound = '';

function poll() {
  let s;
  try {
    s = JSON.parse(A.getState());
  } catch {
    return;
  }
  if (!s || !s.state) return;

  const prevState = st.state;
  const prevRtt = Math.round(st.netMs * 2);
  st = Object.assign(st, s);

  const rtt = Math.round(st.netMs * 2);
  if (st.state === 'live') {
    if (rtt !== prevRtt && prevRtt > 0) {
      if (lastRtt) jitterMs = jitterMs * 0.75 + Math.abs(rtt - lastRtt) * 0.25;
      lastRtt = rtt;
      const score = 1 - (rtt - 12) / 150 - jitterMs / 50;
      linkTarget = Math.max(0, Math.min(1, score));
    }
    if (prevState !== 'live') {
      linkTarget = 1;
      radarQ = 1;
      lastRtt = 0;
      jitterMs = 0;
    }
  } else {
    linkTarget = 0;
    lastRtt = 0;
    jitterMs = 0;
  }

  if (typeof st.level === 'number' && st.level > 0) {
    const lv = Math.min(1, Math.pow(st.level * 5.5, 0.75));
    if (lv > meterTarget) meterTarget = lv;
  }

  paintState();
  paintLatency();
  paintRange();
  const soundKey = `${st.gainDb}|${st.mode}`;
  if (!drag && soundKey !== paintedSound) {
    paintedSound = soundKey;
    paintSound();
  }
  const daysKey = `${dayKey()}|${JSON.stringify(st.days || {})}`;
  if (daysKey !== paintedDays) {
    paintedDays = daysKey;
    paintWeek();
  }
  ensureLoop();
  if (prevState !== st.state) drawRadar(0);
}

window.addEventListener('resize', () => {
  sizeCanvas();
  sizeRadar();
});
if (window.ResizeObserver) {
  new ResizeObserver(() => {
    sizeCanvas();
    sizeRadar();
  }).observe(document.body);
}

paintSound();
paintWeek();
paintLatency();
paintRange();
sizeCanvas();
sizeRadar();
poll();
setInterval(poll, 80);
