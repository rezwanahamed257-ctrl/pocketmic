/*
 * PocketMic capture worklet.
 *
 * Plain microphone capture: level gain, a soft limiter that stops hard
 * clipping, and a sample-accurate resample to 48 kHz. No noise suppression,
 * no gate, no EQ. The PC gets the microphone as it is.
 */

const TARGET_RATE = 48000;
const HOP_MS = 10; // one network packet

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

class PocketMicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rate = sampleRate;
    this.running = false;
    this.H = Math.round((this.rate * HOP_MS) / 1000);
    this.settings = { gain: 1 };

    this.hopBuf = new Float32Array(this.H);
    this.hopFill = 0;

    // Output: resample + packet.
    this.pcm = new Int16Array(Math.round((TARGET_RATE * HOP_MS) / 1000));
    this.pcmFill = 0;
    this.carry = new Float32Array(0);
    this.work = new Float32Array(this.H * 3);
    this.srcPos = 0;
    this.step = this.rate / TARGET_RATE;
    this.levelSum = 0;
    this.levelN = 0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (d === 'start') {
        this.running = true;
        this.reset();
      } else if (d === 'stop') {
        this.running = false;
      } else if (d && typeof d === 'object') {
        if (typeof d.gain === 'number' && isFinite(d.gain)) this.settings.gain = d.gain;
      }
    };
  }

  reset() {
    this.hopBuf.fill(0);
    this.hopFill = 0;
    this.pcmFill = 0;
    this.carry = new Float32Array(0);
    this.srcPos = 0;
    this.levelSum = 0;
    this.levelN = 0;
  }

  /* -------- one 10 ms hop: gain and a soft safety limit -------- */

  processHop(hop) {
    const gain = this.settings.gain;
    for (let i = 0; i < hop.length; i++) {
      let y = hop[i] * gain;
      // Linear below 0.85, then a smooth knee into 1.0. No hard clip.
      const mag = y < 0 ? -y : y;
      if (mag > 0.85) {
        const lim = 0.85 + 0.15 * Math.tanh((mag - 0.85) / 0.15);
        y = y < 0 ? -lim : lim;
      }
      hop[i] = y;
      this.levelSum += y * y;
      this.levelN++;
    }

    this.resample(hop);
  }

  /* -------- keep every input sample, at any device rate -------- */

  resample(hop) {
    const out = this.pcm;

    if (this.step === 1) {
      for (let i = 0; i < hop.length && this.pcmFill < out.length; i++) {
        out[this.pcmFill++] = clamp(hop[i], -1, 1) * 32767;
      }
    } else {
      const carry = this.carry;
      const total = carry.length + hop.length;
      if (this.work.length < total) this.work = new Float32Array(total * 2);
      const work = this.work;
      work.set(carry, 0);
      work.set(hop, carry.length);

      let pos = this.srcPos;
      while (pos + 1 < total && this.pcmFill < out.length) {
        const i0 = Math.floor(pos);
        const f = pos - i0;
        const v = clamp(work[i0] + (work[i0 + 1] - work[i0]) * f, -1, 1);
        out[this.pcmFill++] = v * 32767;
        pos += this.step;
      }

      // Keep the samples the next hop needs, so nothing is dropped.
      const keep = Math.floor(pos);
      this.carry = work.slice(keep, total);
      this.srcPos = pos - keep;
    }

    if (this.pcmFill >= out.length) {
      const block = out.buffer.slice(0);
      const level = this.levelN ? Math.sqrt(this.levelSum / this.levelN) : 0;
      this.levelSum = 0;
      this.levelN = 0;
      this.pcmFill = 0;
      this.port.postMessage({ pcm: block, level }, [block]);
    }
  }

  process(inputs) {
    if (!this.running) return true;
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch) return true;

    for (let i = 0; i < ch.length; i++) {
      this.hopBuf[this.hopFill++] = ch[i];
      if (this.hopFill >= this.H) {
        this.hopFill = 0;
        this.processHop(this.hopBuf);
      }
    }
    return true;
  }
}

registerProcessor('pocketmic-capture', PocketMicCapture);
