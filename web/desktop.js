const $ = (id) => document.getElementById(id);
const els = {
  select: $('deviceSelect'),
  scope: $('scope'),
  buffer: $('buffer'),
  rate: $('rate'),
  drops: $('drops'),
  delay: $('delay'),
  profile: $('profile'),
  pill: $('pill'),
  pillText: $('pillText'),
  pillMeta: $('pillMeta'),
  url: $('url'),
  copy: $('copy'),
  openSetup: $('openSetup'),
  version: $('version'),
  virtualState: $('virtualState'),
  virtualBtn: $('virtualBtn'),
  virtualHint: $('virtualHint'),
  setupLink: $('setupLink'),
  checkUpdate: $('checkUpdate'),
  updateBar: $('updateBar'),
  updateText: $('updateText'),
  updateBtn: $('updateBtn'),
};

let updating = false;

/* State-changing calls carry a header that another web page cannot send
   (the browser must ask this server first, and it does not allow that). */
function post(url) {
  return fetch(url, { method: 'POST', headers: { 'X-PocketMic': '1' } });
}

let deviceList = [];
let lastUrl = '';
let setupUrl = '';
let switching = false;
let liveSince = 0;
let online = false;

/* Names that look like the playback side of a virtual cable. */
const CABLE_HINTS = [
  'cable input',
  'vb-audio',
  'voicemeeter input',
  'voice meeter input',
  'virtual audio cable',
  'virtual cable',
  'blackhole',
  'soundflower',
];

function isCable(name) {
  const low = String(name || '').toLowerCase();
  return CABLE_HINTS.some((h) => low.includes(h));
}

function cableDevice() {
  return deviceList.find(isCable) || '';
}

/* ---------- level scope ---------- */

const sctx = els.scope.getContext('2d');
const HISTORY = 110;
const hist = new Array(HISTORY).fill(0);

let meter = 0;
let meterTarget = 0;
let raf = 0;
let lastT = 0;
let sincePush = 0;

function drawScope() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = els.scope.clientWidth;
  const h = els.scope.clientHeight;
  if (!w || !h) return;
  if (els.scope.width !== Math.round(w * dpr) || els.scope.height !== Math.round(h * dpr)) {
    els.scope.width = Math.round(w * dpr);
    els.scope.height = Math.round(h * dpr);
  }
  const H = els.scope.height;
  const W = els.scope.width;

  sctx.clearRect(0, 0, W, H);

  // Guides
  sctx.strokeStyle = 'rgba(27,31,38,0.9)';
  sctx.lineWidth = 1;
  for (const frac of [0.25, 0.5, 0.75]) {
    sctx.beginPath();
    sctx.moveTo(0, Math.round(H * frac) + 0.5);
    sctx.lineTo(W, Math.round(H * frac) + 0.5);
    sctx.stroke();
  }

  const step = W / HISTORY;
  const top = 6 * dpr;

  // Filled history
  sctx.beginPath();
  sctx.moveTo(0, H);
  for (let i = 0; i < HISTORY; i++) {
    const v = Math.min(1, hist[i] * 1.1);
    sctx.lineTo(i * step, H - v * (H - top));
  }
  sctx.lineTo(W, H);
  sctx.closePath();
  const grad = sctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, 'rgba(91,240,192,0.50)');
  grad.addColorStop(1, 'rgba(91,240,192,0.02)');
  sctx.fillStyle = grad;
  sctx.fill();

  // Line on top of the fill
  sctx.beginPath();
  for (let i = 0; i < HISTORY; i++) {
    const v = Math.min(1, hist[i] * 1.1);
    const x = i * step;
    const y = H - v * (H - top);
    if (i === 0) sctx.moveTo(x, y);
    else sctx.lineTo(x, y);
  }
  sctx.strokeStyle = online ? 'rgba(91,240,192,0.85)' : 'rgba(134,143,155,0.35)';
  sctx.lineWidth = 1.4 * dpr;
  sctx.stroke();
}

function pushLevel(value) {
  hist.push(Math.max(0, Math.min(1, value)));
  hist.shift();
}

function meterLoop(t) {
  raf = 0;
  const dt = lastT ? Math.min(0.05, (t - lastT) / 1000) : 0;
  lastT = t;

  const k = meterTarget > meter ? 1 - Math.pow(0.0004, dt) : 1 - Math.pow(0.02, dt);
  meter += (meterTarget - meter) * k;
  meterTarget *= Math.pow(0.6, dt * 6);

  sincePush += dt;
  if (sincePush >= 0.09) {
    sincePush = 0;
    pushLevel(meter);
    drawScope();
  }

  if (meter > 0.004 || meterTarget > 0.004) {
    raf = requestAnimationFrame(meterLoop);
  } else {
    meter = 0;
    lastT = 0;
  }
}

function kickMeter() {
  if (!raf) raf = requestAnimationFrame(meterLoop);
}

/* ---------- devices ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function renderDevices(current) {
  if (!deviceList.length) return;
  const names = deviceList.slice();
  if (current && !names.includes(current)) names.unshift(current);
  els.select.innerHTML = names
    .map(
      (n) =>
        `<option value="${escapeHtml(n)}"${n === current ? ' selected' : ''}>${escapeHtml(n)}</option>`
    )
    .join('');
}

async function loadDevices(current = '') {
  try {
    const res = await fetch('/api/devices', { cache: 'no-store' });
    if (!res.ok) throw new Error(await res.text());
    deviceList = await res.json();
    renderDevices(current || els.select.value);
  } catch {
    if (!deviceList.length) els.select.innerHTML = '<option value="">no audio devices found</option>';
  }
}

els.select.addEventListener('change', async () => {
  switching = true;
  try {
    const res = await post(`/api/device?name=${encodeURIComponent(els.select.value)}`);
    applyStatus(await res.json());
  } catch {}
  switching = false;
});

els.select.addEventListener('focus', () => loadDevices(els.select.value));

/* ---------- virtual mic ---------- */

function paintVirtual(s) {
  const current = s.device || '';
  const mics = s.virtual_mics || [];
  const cable = cableDevice();
  if (current && isCable(current)) {
    els.virtualState.textContent = `Sending to ${current}`;
    els.virtualBtn.hidden = true;
    els.virtualHint.textContent = mics.length
      ? `In Discord, Zoom or OBS pick ${mics.map((m) => `\u201c${m}\u201d`).join(' or ')} as the microphone.`
      : 'In Discord, Zoom or OBS pick the matching virtual microphone (CABLE Output).';
    return;
  }
  if (cable) {
    els.virtualState.textContent = `Virtual cable ready: ${cable}`;
    els.virtualBtn.hidden = false;
    els.virtualHint.textContent =
      'One click sends the phone here. Then pick the virtual microphone as the mic in your app.';
    return;
  }
  els.virtualBtn.hidden = true;
  els.virtualState.textContent = 'No virtual cable installed';
  els.virtualHint.innerHTML =
    'Install the free <a href="https://vb-audio.com/Cable/" target="_blank" rel="noreferrer">VB-CABLE</a> driver, restart, then this card finds it.';
}

els.virtualBtn.addEventListener('click', async () => {
  const cable = cableDevice();
  if (!cable) return;
  switching = true;
  try {
    const res = await post(`/api/device?name=${encodeURIComponent(cable)}`);
    applyStatus(await res.json());
  } catch {}
  switching = false;
});

/* ---------- updates ---------- */

function paintUpdate(s) {
  if (s.update_available) {
    els.updateBar.hidden = false;
    els.updateText.textContent = `Version ${s.latest_version} is ready. Your phone app updates from this PC too.`;
    els.updateBtn.hidden = false;
    els.updateBtn.disabled = updating;
    return;
  }
  if (s.update_checking) {
    els.updateBar.hidden = false;
    els.updateText.textContent = 'Checking for updates…';
    els.updateBtn.hidden = true;
    return;
  }
  els.updateBar.hidden = true;
  els.updateBtn.hidden = false;
}

els.checkUpdate.addEventListener('click', async () => {
  if (els.checkUpdate.disabled) return;
  els.checkUpdate.disabled = true;
  els.checkUpdate.textContent = 'Checking…';
  let label = 'Up to date';
  try {
    const res = await post('/api/check-update');
    const s = await res.json();
    applyStatus(s);
    if (s.update_available) label = 'Update ready';
    else if (s.update_error) label = 'Check failed';
  } catch {
    label = 'Check failed';
  }
  els.checkUpdate.textContent = label;
  setTimeout(() => {
    els.checkUpdate.disabled = false;
    els.checkUpdate.textContent = 'Check for updates';
  }, 2600);
});

els.updateBtn.addEventListener('click', async () => {
  if (updating) return;
  updating = true;
  els.updateBtn.disabled = true;
  els.updateBtn.textContent = 'Updating…';
  try {
    const res = await post('/api/update');
    if (!res.ok) throw new Error('failed');
    const j = await res.json().catch(() => ({}));
    if (j.opened) {
      updating = false;
      els.updateBtn.disabled = false;
      els.updateBtn.textContent = 'Release page opened';
      return;
    }
    // Windows: the app exits and the installer starts the new version.
    els.updateBtn.hidden = true;
    els.updateText.textContent = 'Installing the update. PocketMic restarts by itself.';
  } catch {
    updating = false;
    els.updateBtn.disabled = false;
    els.updateBtn.textContent = 'Update failed';
  }
});

els.openSetup.addEventListener('click', () => {
  if (setupUrl) window.open(setupUrl, '_blank', 'noreferrer');
});

els.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(lastUrl);
    els.copy.textContent = 'Copied';
    setTimeout(() => (els.copy.textContent = 'Copy link'), 1200);
  } catch {
    els.copy.textContent = 'Copy failed';
    setTimeout(() => (els.copy.textContent = 'Copy link'), 1600);
  }
});

/* ---------- status ---------- */

function setStatus(state, text, meta) {
  document.body.dataset.state = state;
  els.pillText.textContent = text;
  els.pillMeta.textContent = meta || '';
}

function elapsed(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function applyStatus(s) {
  if (s.version) els.version.textContent = `v${s.version}`;
  paintUpdate(s);
  if (s.url && s.url !== lastUrl) {
    lastUrl = s.url;
    els.url.textContent = s.url;
  }
  if (s.setup_url && s.setup_url !== setupUrl) {
    setupUrl = s.setup_url;
    els.setupLink.href = setupUrl;
    els.setupLink.textContent = setupUrl;
  }

  online = !!s.online;
  meterTarget = Math.max(meterTarget, Math.min(1, s.peak || 0));
  kickMeter();

  paintVirtual(s);

  els.buffer.textContent = `${Math.round(s.buffer_ms || 0)} ms`;
  els.rate.textContent = s.sample_rate ? `${(s.sample_rate / 1000).toFixed(1)} kHz` : '—';
  els.drops.textContent = String(s.underruns || 0);
  els.drops.style.color = s.underruns > 0 ? 'var(--warn)' : '';

  const delay = Math.round(s.latency_ms || 0);
  els.delay.textContent = online ? `${delay} ms` : '—';
  els.delay.style.color = !online ? '' : delay > 90 ? 'var(--warn)' : 'var(--signal)';
  if (els.profile) els.profile.textContent = s.profile ? `Phone: ${s.profile}` : '';

  if (online) {
    if (!liveSince) liveSince = Date.now();
    const unstable = s.underruns > 0 || s.buffer_ms > 250;
    setStatus(
      unstable ? 'starting' : 'live',
      unstable ? 'unstable' : 'live',
      `${elapsed(Date.now() - liveSince)} · ${s.clients} phone`
    );
  } else {
    liveSince = 0;
    setStatus('idle', 'waiting for phone');
    pushLevel(0);
    drawScope();
  }

  if (!switching) {
    const current = s.device || '';
    if (els.select.value !== current) renderDevices(current);
  }
}

async function tick() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    applyStatus(await res.json());
  } catch {
    setStatus('error', 'PC service stopped');
  }
}

window.addEventListener('resize', drawScope);
loadDevices().then(tick);
drawScope();
setInterval(tick, 700);
