import { OSC_TYPES, PITCH_PATTERNS, PITCH_RATES } from "./state.js";

export const DRUM_SAMPLE_FILES = [
  "./drums/01_kick.wav",
  "./drums/02_snare_soft.wav",
  "./drums/02_snare_hard.wav",
  "./drums/03_closed_hat.wav",
  "./drums/04_open_hat.wav",
  "./drums/05_crash.wav",
  "./drums/06_ride.wav",
  "./drums/07_high_tom.wav",
  "./drums/08_rim.wav",
];

const DRUM_SAMPLE_INDEX_BY_INSTRUMENT = [0, 1, 3, 4, 5, 6, 7, 8];
const DRUM_PAN_BY_INSTRUMENT = [0, 0, -0.25, -0.25, -0.35, 0.35, -0.18, 0.18];
const HARD_SNARE_VELOCITY = 0.6;

function connectDrumVoice(context, gain, output, delaySend, instrument, when) {
  if (typeof context.createStereoPanner !== "function") {
    gain.connect(output);
    if (delaySend) gain.connect(delaySend);
    return;
  }

  const panner = context.createStereoPanner();
  panner.pan.setValueAtTime(DRUM_PAN_BY_INSTRUMENT[instrument] ?? 0, when);
  gain.connect(panner);
  panner.connect(output);
  if (delaySend) panner.connect(delaySend);
}

export class WavDrumEngine {
  constructor(sampleFiles = DRUM_SAMPLE_FILES) {
    this.sampleFiles = sampleFiles;
    this.fileData = new Map();
    this.buffers = new Map();
    this.openHatVoices = new Set();
    this.context = null;
    this.output = null;
    this.delaySend = null;
    this.ready = false;
    this.unavailableFiles = [];
    this.preloadPromise = this.preload();
  }

  async preload() {
    const results = await Promise.all(
      this.sampleFiles.map(async (file, instrument) => {
        try {
          const response = await fetch(file);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return { file, instrument, data: await response.arrayBuffer() };
        } catch (error) {
          return { file, instrument, error };
        }
      }),
    );

    this.unavailableFiles = results
      .filter((result) => result.error)
      .map((result) => result.file);
    if (this.unavailableFiles.length) {
      console.error(
        "[WavDrumEngine] Campioni mancanti o non caricabili; uso FM Kit:",
        this.unavailableFiles,
      );
      return false;
    }

    results.forEach(({ instrument, data }) =>
      this.fileData.set(instrument, data),
    );
    return true;
  }

  async attach(context, output, delaySend) {
    this.context = context;
    this.output = output;
    this.delaySend = delaySend;
    if (!(await this.preloadPromise)) return false;
    return this.decodeSamples();
  }

  async decodeSamples() {
    const decoded = await Promise.all(
      this.sampleFiles.map(async (file, instrument) => {
        try {
          const source = this.fileData.get(instrument);
          if (!source) throw new Error("Sample data is unavailable");
          const buffer = await this.context.decodeAudioData(source.slice(0));
          return { instrument, buffer };
        } catch (error) {
          return { file, instrument, error };
        }
      }),
    );

    this.unavailableFiles = decoded
      .filter((result) => result.error)
      .map((result) => result.file);
    this.fileData.clear();
    if (this.unavailableFiles.length) {
      this.buffers.clear();
      this.ready = false;
      console.error(
        "[WavDrumEngine] Campioni mancanti o non decodificabili; uso FM Kit:",
        this.unavailableFiles,
      );
      return false;
    }

    decoded.forEach(({ instrument, buffer }) =>
      this.buffers.set(instrument, buffer),
    );
    this.ready = true;
    return true;
  }

  play(
    instrument,
    velocity,
    when = this.context?.currentTime,
    trackVolume = 1,
    trackCutoff = Infinity,
    trackResonance = 0.707,
    trackTune = 1,
    trackPunch = 0,
    trackSnap = 0.005,
    trackDecay = 0.25,
  ) {
    const sampleIndex =
      instrument === 1 && velocity >= HARD_SNARE_VELOCITY
        ? 2
        : DRUM_SAMPLE_INDEX_BY_INSTRUMENT[instrument];
    if (
      !this.ready ||
      !this.context ||
      !this.output ||
      !this.buffers.has(sampleIndex)
    )
      return false;
    const buffer = this.buffers.get(sampleIndex);
    const startAt = Math.max(this.context.currentTime, when);

    if (instrument === 2) this.chokeOpenHats(startAt);

    const source = this.context.createBufferSource();
    source.buffer = buffer;
    const tune = 0.65 + ((trackTune - 0.5) / 7.5) * 1.55;
    source.playbackRate.setValueAtTime(
      tune * (0.99 + Math.random() * 0.02),
      startAt,
    );

    const filter = this.context.createBiquadFilter();
    filter.type = "lowpass";
    const baseCutoff = Math.min(
      this.context.sampleRate * 0.45,
      trackCutoff,
      700 + velocity * 17300,
    );
    const punchAmount = trackPunch / 500;
    const punchCutoff = Math.min(
      this.context.sampleRate * 0.45,
      baseCutoff * (1 + punchAmount * 0.35),
    );
    filter.frequency.setValueAtTime(punchCutoff, startAt);
    filter.frequency.exponentialRampToValueAtTime(
      Math.max(20, baseCutoff),
      startAt + Math.max(0.02, trackSnap + 0.08),
    );
    filter.Q.setValueAtTime(trackResonance, startAt);

    const gain = this.context.createGain();
    const punchBoost = 1 + punchAmount * 0.45;
    const gainLevel = velocity * velocity * trackVolume * punchBoost;
    gain.gain.setValueAtTime(
      Math.min(1, Math.max(0.0001, gainLevel * 0.08)),
      startAt,
    );
    gain.gain.linearRampToValueAtTime(
      Math.max(0.0001, gainLevel),
      startAt + Math.max(0.001, trackSnap),
    );
    const decayScale = 0.35 + (trackDecay / 1.5) * 1.9;
    const decayDuration = Math.max(
      trackSnap + 0.02,
      Math.min(8, buffer.duration * decayScale),
    );
    gain.gain.exponentialRampToValueAtTime(
      0.0001,
      startAt + decayDuration,
    );
    source.connect(filter);
    filter.connect(gain);
    connectDrumVoice(
      this.context, gain, this.output, this.delaySend, instrument, startAt
    );

    if (instrument === 3) {
      const voice = { source, gain, gainLevel };
      this.openHatVoices.add(voice);
      source.onended = () => this.openHatVoices.delete(voice);
    }

    const maxOffset = Math.max(0, buffer.duration - 0.0001);
    source.start(startAt, Math.min(Math.random() * 0.002, maxOffset));
    source.stop(startAt + decayDuration + 0.02);
    return true;
  }

  chokeOpenHats(when) {
    this.openHatVoices.forEach(({ source, gain, gainLevel }) => {
      const parameter = gain.gain;
      if (typeof parameter.cancelAndHoldAtTime === "function") {
        parameter.cancelAndHoldAtTime(when);
      } else {
        parameter.cancelScheduledValues(when);
        parameter.setValueAtTime(gainLevel, when);
      }
      parameter.linearRampToValueAtTime(0.0001, when + 0.005);
      source.stop(when + 0.005);
    });
    this.openHatVoices.clear();
  }
}

const foldCache = {};
export function foldCurve(a) {
  const k = Math.round(a * 20);
  if (!foldCache[k]) {
    const n = 1024,
      c = new Float32Array(n),
      g = 1 + (k / 20) * 7;
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      c[i] = Math.sin((x * g * Math.PI) / 2);
    }
    foldCache[k] = c;
  }
  return foldCache[k];
}

function makeSoftClipCurve() {
  const n = 2048,
    c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    c[i] = Math.tanh(x * 1.35) / Math.tanh(1.35);
  }
  return c;
}

export function createAudioEngine({
  tracks,
  activeVoices,
  getBpm,
  getPitchBend,
  getActivePage,
  getActiveTrack,
  getJoyY,
  isAudible,
  flashPad,
  initializeMIDI,
}) {
  let ctx = null,
    masterGain = null,
    perfHP = null,
    perfLP = null;
  let delayNode = null,
    delayFb = null,
    destStream = null,
    noiseBuf = null;
  const trkFilters = [],
    trkDlySends = [];
  const wavDrums = new WavDrumEngine();

  function syncTrackChannel(i) {
    if (!ctx || !trkFilters[i]) return;
    const t = tracks[i],
      now = ctx.currentTime;
    const cutAmt = Math.max(120, Math.min(12000, t.cut));
    trkFilters[i].frequency.setTargetAtTime(cutAmt, now, 0.008);
    trkFilters[i].Q.setTargetAtTime(t.res, now, 0.008);
    trkDlySends[i].gain.setTargetAtTime(t.dly, now, 0.008);
  }

  function initAudio() {
    if (ctx) {
      if (ctx.state === "suspended") ctx.resume();
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    try {
      ctx = new AudioCtx({ latencyHint: "interactive", sampleRate: 48000 });
    } catch (e) {
      ctx = new AudioCtx({ latencyHint: "interactive" });
    }
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const nd = noiseBuf.getChannelData(0);
    for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

    masterGain = ctx.createGain();
    masterGain.gain.value = 0.85;
    // Zero-latency analog-style soft limiter (replaces DynamicsCompressorNode's 6ms lookahead delay)
    const limiter = ctx.createWaveShaper();
    limiter.curve = makeSoftClipCurve();
    limiter.oversample = "none";

    delayNode = ctx.createDelay(1.0);
    delayNode.delayTime.value = 0.26;
    delayFb = ctx.createGain();
    delayFb.gain.value = 0.35;
    delayNode.connect(delayFb);
    delayFb.connect(delayNode);

    // Persistent per-track filters & delay sends (eliminates per-note BiquadFilter allocation)
    for (let i = 0; i < 4; i++) {
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = tracks[i].cut;
      f.Q.value = tracks[i].res;
      const d = ctx.createGain();
      d.gain.value = tracks[i].dly;
      f.connect(masterGain);
      f.connect(d);
      d.connect(delayNode);
      trkFilters[i] = f;
      trkDlySends[i] = d;
    }

    // Keep Android AAudio Fast-Path thread awake with inaudible DC/sub-zero carrier
    const keepAlive = ctx.createOscillator();
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0.00001;
    keepAlive.frequency.value = 20;
    keepAlive.connect(silentGain);
    silentGain.connect(ctx.destination);
    keepAlive.start();

    perfHP = ctx.createBiquadFilter();
    perfHP.type = "highpass";
    perfHP.frequency.value = 20;
    perfHP.Q.value = 1;
    perfLP = ctx.createBiquadFilter();
    perfLP.type = "lowpass";
    perfLP.frequency.value = 20000;
    perfLP.Q.value = 1;
    masterGain.connect(perfHP);
    delayNode.connect(perfHP);
    perfHP.connect(perfLP);
    perfLP.connect(limiter);
    limiter.connect(ctx.destination);
    if (ctx.createMediaStreamDestination) {
      destStream = ctx.createMediaStreamDestination();
      limiter.connect(destStream);
    }
    void wavDrums.attach(ctx, masterGain, trkDlySends[3]);
    initializeMIDI();
  }

  function applyPerfFilter() {
    if (!ctx || !perfHP) return;
    const now = ctx.currentTime;
    perfHP.frequency.setTargetAtTime(
      getJoyY() > 0 ? 20 * Math.pow(250, getJoyY()) : 20,
      now,
      0.02,
    );
    perfLP.frequency.setTargetAtTime(
      getJoyY() < 0 ? 20000 * Math.pow(0.01, -getJoyY()) : 20000,
      now,
      0.02,
    );
  }

  function bendLive() {
    activeVoices.forEach((v) => v.bend && v.bend());
  }

  /* ===== Motore FM Zero-Latency su bus traccia pre-allocato ===== */
  function startVoice(tIdx, note, vel = 0.85, autoGateSec = null, when = null) {
    if (!ctx) initAudio();
    else if (ctx.state === "suspended") ctx.resume();
    const t = tracks[tIdx];
    if (!isAudible(tIdx)) return null;
    const now =
      when !== null ? Math.max(ctx.currentTime, when) : ctx.currentTime;
    let freq = 440 * Math.pow(2, (note + getPitchBend() - 69) / 12);
    const cwI = Math.round(t.cw),
      pe = Math.pow(2, (t.pe || 0) / 12);
    const trkOut = trkFilters[tIdx];

    const car = ctx.createOscillator(),
      mod = ctx.createOscillator();
    const modGain = ctx.createGain(),
      env = ctx.createGain();
    const oscs = [car, mod];

    const getCycleInfo = () => {
      const pCount = Math.round(t.psteps || 1);
      const patIntervals = PITCH_PATTERNS[Math.round(t.pscale || 0)].steps;
      const rateDiv =
        PITCH_RATES[Math.round(t.prate !== undefined ? t.prate : 3)].div;
      const stepDurSec = 60 / getBpm() / rateDiv;
      const glideSec = Math.min(stepDurSec * 0.85, t.pglide || 0);
      const pMode = Math.round(t.ploop !== undefined ? t.ploop : 1); // 0=1-SHOT, 1=LOOP, 2=PING-PONG
      const pOffset = Math.round(t.ptrans || 0);
      let cycle = [0];
      if (pCount > 1) {
        const baseSeq = patIntervals.slice(0, pCount).map((st) => st + pOffset);
        cycle =
          pMode === 2 && baseSeq.length > 2
            ? [...baseSeq, ...baseSeq.slice(1, -1).reverse()]
            : baseSeq;
      }
      return { pCount, stepDurSec, glideSec, pMode, cycle };
    };

    const initInfo = getCycleInfo();

    // Track all pitch-modulated oscillators with their harmonic multiplier (1 for carrier, ratio for mod, 0.5 for sub, etc.)
    const pitchTargets = [];
    const registerPitchOsc = (o, mult) => {
      pitchTargets.push({ o, mult });
      const f0 = freq * mult * Math.pow(2, initInfo.cycle[0] / 12);
      o.frequency.setValueAtTime(f0 * pe, now);
      if (pe !== 1)
        o.frequency.exponentialRampToValueAtTime(
          f0,
          now + Math.min(0.09, initInfo.stepDurSec * 0.8),
        );
    };

    car.type = OSC_TYPES[cwI];
    mod.type = OSC_TYPES[Math.round(t.mw)];
    registerPitchOsc(car, 1);
    registerPitchOsc(mod, t.ratio);

    const getModAmt = () => Math.max(1, t.mod * vel);
    let modAmt = getModAmt();
    const modDec = (t.att + t.rel) * (t.mdec || 1);
    modGain.gain.setValueAtTime(modAmt, now);
    modGain.gain.exponentialRampToValueAtTime(1, now + modDec);
    mod.connect(modGain);
    modGain.connect(car.frequency);

    // Always allocate lightweight live-modulatable nodes so turning ANY knob while holding a note morphs it in real time!
    const postOsc = ctx.createGain();
    postOsc.gain.value = t.det > 0.5 ? 0.6 : 1.0;
    car.connect(postOsc);

    const car2 = ctx.createOscillator();
    car2.type = car.type;
    const car2Gain = ctx.createGain();
    car2Gain.gain.value = t.det > 0.5 ? 1.0 : 0.0;
    registerPitchOsc(car2, Math.pow(2, (t.det || 0) / 1200));
    modGain.connect(car2.frequency);
    car2.connect(car2Gain);
    car2Gain.connect(postOsc);
    oscs.push(car2);

    const ws = ctx.createWaveShaper();
    ws.oversample = "none";
    if (t.fold > 0.02) ws.curve = foldCurve(t.fold);
    postOsc.connect(ws);
    ws.connect(env);

    const sub = ctx.createOscillator(),
      sg = ctx.createGain();
    registerPitchOsc(sub, 0.5);
    sg.gain.value = t.sub || 0;
    sub.connect(sg);
    sg.connect(env);
    oscs.push(sub);

    let nz = null,
      ng = null;
    if (noiseBuf) {
      nz = ctx.createBufferSource();
      nz.buffer = noiseBuf;
      nz.loop = true;
      ng = ctx.createGain();
      ng.gain.value = (t.noi || 0) * 0.5;
      nz.connect(ng);
      ng.connect(env);
    }

    const calcPeak = () =>
      t.vol *
      vel *
      (tIdx === 1 ? 0.35 : 0.6) *
      [1, 0.9, 0.55, 0.5][Math.round(t.cw)];
    const peak = calcPeak();
    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(peak, now + t.att);
    env.connect(trkOut);

    oscs.forEach((o) => o.start(now));
    if (nz) nz.start(now);

    // Independent BPM-synced Pitch Articulator (completely decoupled from beat bars/steps; repeats infinitely while held)
    let released = false,
      pitchLoopTimer = null,
      stepCounter = 1;
    let nextStepTime = now + initInfo.stepDurSec;

    const updatePitchCursor = (idxInCycle, totalInCycle) => {
      if (getActivePage() !== 2 || getActiveTrack() !== tIdx) return;
      const curEl = document.getElementById("pitchCursor");
      if (!curEl) return;
      if (released || totalInCycle <= 1) {
        curEl.setAttribute("opacity", "0");
        return;
      }
      const x = ((idxInCycle + 0.5) / totalInCycle) * 220;
      curEl.setAttribute("x1", x.toFixed(1));
      curEl.setAttribute("x2", x.toFixed(1));
      curEl.setAttribute("opacity", "0.9");
    };

    if (initInfo.pCount > 1) {
      updatePitchCursor(0, initInfo.cycle.length);
    }

    const tickPitchArticulator = () => {
      if (released) return;
      const { pCount, stepDurSec, glideSec, pMode, cycle } = getCycleInfo();
      if (pCount <= 1) {
        nextStepTime = ctx.currentTime + 0.02;
        return;
      }

      // Schedule up to 120ms ahead using pure BPM interval (never resets on beat/bar boundaries)
      const lookahead =
        autoGateSec !== null ? now + autoGateSec : ctx.currentTime + 0.12;
      while (nextStepTime <= lookahead) {
        if (pMode === 0 && stepCounter >= cycle.length) {
          if (pitchLoopTimer) {
            clearInterval(pitchLoopTimer);
            pitchLoopTimer = null;
          }
          break;
        }

        const tAt = Math.max(ctx.currentTime, nextStepTime);
        const idxInCycle = stepCounter % cycle.length;
        const semi = cycle[idxInCycle];
        const ratioSemis = Math.pow(2, semi / 12);

        for (let i = 0; i < pitchTargets.length; i++) {
          const { o, mult } = pitchTargets[i];
          const fk = freq * mult * ratioSemis;
          if (glideSec > 0.002) {
            o.frequency.setTargetAtTime(fk, tAt, glideSec * 0.35);
          } else {
            o.frequency.setValueAtTime(fk, tAt);
          }
        }

        const pFmAmt = t.pfm || 0;
        if (pFmAmt > 0.02) {
          modAmt = getModAmt();
          const stepPeak = Math.max(1, modAmt * (0.4 + pFmAmt * 0.8));
          modGain.gain.setValueAtTime(stepPeak, tAt);
          modGain.gain.exponentialRampToValueAtTime(
            1,
            tAt + Math.min(modDec, stepDurSec * 0.85),
          );
        }

        const uiDelay = Math.max(0, (tAt - ctx.currentTime) * 1000);
        const lenSnap = cycle.length;
        setTimeout(() => updatePitchCursor(idxInCycle, lenSnap), uiDelay);

        stepCounter++;
        nextStepTime += stepDurSec;
      }
    };

    tickPitchArticulator();
    pitchLoopTimer = setInterval(tickPitchArticulator, 25);

    const release = (atTime = ctx.currentTime) => {
      if (released) return;
      released = true;
      if (pitchLoopTimer) {
        clearInterval(pitchLoopTimer);
        pitchLoopTimer = null;
      }
      updatePitchCursor(0, 1);
      const relDur = Math.max(0.03, t.rel);
      env.gain.cancelScheduledValues(atTime);
      env.gain.setValueAtTime(Math.max(0.0005, env.gain.value), atTime);
      env.gain.exponentialRampToValueAtTime(0.0001, atTime + relDur);
      const stopAt = atTime + relDur + 0.04;
      oscs.forEach((o) => {
        try {
          o.stop(stopAt);
        } catch (e) {}
      });
      if (nz) {
        try {
          nz.stop(stopAt);
        } catch (e) {}
      }
    };

    const syncLive = () => {
      if (released || !ctx) return;
      const tNow = ctx.currentTime;
      const curCw = OSC_TYPES[Math.round(t.cw)];
      const curMw = OSC_TYPES[Math.round(t.mw)];
      if (car.type !== curCw) car.type = curCw;
      if (car2.type !== curCw) car2.type = curCw;
      if (mod.type !== curMw) mod.type = curMw;

      // Update harmonic ratio & detune multipliers on live pitchTargets
      pitchTargets[1].mult = t.ratio;
      pitchTargets[2].mult = Math.pow(2, (t.det || 0) / 1200);
      const curSemi =
        getCycleInfo().cycle[(stepCounter - 1) % getCycleInfo().cycle.length] ||
        0;
      const curSemiRatio = Math.pow(2, curSemi / 12);
      for (let i = 0; i < pitchTargets.length; i++) {
        const { o, mult } = pitchTargets[i];
        o.frequency.setTargetAtTime(freq * mult * curSemiRatio, tNow, 0.01);
      }

      // Live FM Mod depth, Fold, Detune mix, Sub, Noise, and Master Volume
      modAmt = getModAmt();
      modGain.gain.cancelScheduledValues(tNow);
      modGain.gain.setTargetAtTime(modAmt, tNow, 0.012);

      postOsc.gain.setTargetAtTime(t.det > 0.5 ? 0.6 : 1.0, tNow, 0.01);
      car2Gain.gain.setTargetAtTime(t.det > 0.5 ? 1.0 : 0.0, tNow, 0.01);
      ws.curve = t.fold > 0.02 ? foldCurve(t.fold) : null;
      sg.gain.setTargetAtTime(t.sub || 0, tNow, 0.01);
      if (ng) ng.gain.setTargetAtTime((t.noi || 0) * 0.5, tNow, 0.01);
      if (tNow > now + t.att) {
        env.gain.cancelScheduledValues(tNow);
        env.gain.setTargetAtTime(Math.max(0.001, calcPeak()), tNow, 0.012);
      }
    };

    const bend = () => {
      if (released || !ctx) return;
      freq = 440 * Math.pow(2, (note + getPitchBend() - 69) / 12);
      const tNow = ctx.currentTime,
        cyc = getCycleInfo().cycle;
      const cr = Math.pow(2, (cyc[(stepCounter - 1) % cyc.length] || 0) / 12);
      pitchTargets.forEach(({ o, mult }) =>
        o.frequency.setTargetAtTime(freq * mult * cr, tNow, 0.01),
      );
    };

    if (autoGateSec !== null) release(now + autoGateSec);
    return { release, syncLive, bend, note, tIdx };
  }

  /* ===== Drum Kit modulato da K1-K8 ===== */
  function triggerDrum(pIdx, vel = 0.9, when = null) {
    if (!ctx) initAudio();
    else if (ctx.state === "suspended") ctx.resume();
    const t = tracks[3];
    if (!isAudible(3)) return;
    const now =
      when !== null ? Math.max(ctx.currentTime, when) : ctx.currentTime;
    const delayMs = Math.max(0, (now - ctx.currentTime) * 1000);
    if (delayMs > 4) setTimeout(() => flashPad(pIdx), delayMs);
    else requestAnimationFrame(() => flashPad(pIdx));
    if (wavDrums.play(
      pIdx,
      vel,
      now,
      t.vol,
      t.cut,
      t.res,
      t.ratio,
      t.mod,
      t.att,
      t.rel,
    )) return;
    const vol = t.vol * vel;

    // K1 ratio (0.5..8 -> tune 0.5x..2.2x), K2 mod (punch), K3 att (snap), K4 rel (decay scale), K5 cut, K6 res, K7 dly
    const tune = 0.65 + ((t.ratio - 0.5) / 7.5) * 1.55;
    const punch = 1 + (t.mod / 500) * 1.3;
    const decScale = 0.35 + (t.rel / 1.5) * 1.9;
    const cutFreq = t.cut;
    const qVal = t.res;

    const routeDrum = gain => connectDrumVoice(
      ctx, gain, masterGain, trkDlySends[3], pIdx, now
    );

    if (pIdx === 0) {
      const dur = 0.32 * decScale;
      const o = ctx.createOscillator(),
        g = ctx.createGain();
      o.frequency.setValueAtTime(145 * tune * punch, now);
      o.frequency.exponentialRampToValueAtTime(
        36 * tune,
        now + 0.12 * decScale,
      );
      g.gain.setValueAtTime(vol, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      o.connect(g);
      routeDrum(g);
      o.start(now);
      o.stop(now + dur + 0.03);
    } else if (pIdx === 1 || pIdx === 4) {
      const dur = 0.22 * decScale;
      const n = ctx.createBufferSource();
      n.buffer = noiseBuf;
      n.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = pIdx === 1 ? "highpass" : "bandpass";
      f.frequency.value = Math.min(10000, (pIdx === 1 ? 900 : 1400) * tune);
      f.Q.value = qVal;
      const g = ctx.createGain();
      g.gain.setValueAtTime(vol * 0.75, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      n.connect(f);
      f.connect(g);
      routeDrum(g);
      n.start(now);
      n.stop(now + dur + 0.02);
    } else if (pIdx === 2 || pIdx === 3) {
      const dur = (pIdx === 2 ? 0.06 : 0.28) * decScale;
      const n = ctx.createBufferSource();
      n.buffer = noiseBuf;
      n.loop = true;
      const f = ctx.createBiquadFilter();
      f.type = "highpass";
      f.frequency.value = Math.min(12000, Math.max(2500, cutFreq));
      f.Q.value = qVal;
      const g = ctx.createGain();
      g.gain.setValueAtTime(vol * 0.45, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      n.connect(f);
      f.connect(g);
      routeDrum(g);
      n.start(now);
      n.stop(now + dur + 0.02);
    } else {
      const dur = 0.18 * decScale;
      const bf = (pIdx === 5 ? 110 : pIdx === 6 ? 175 : 520) * tune;
      const o = ctx.createOscillator();
      o.type = pIdx === 7 ? "triangle" : "sine";
      const g = ctx.createGain();
      o.frequency.setValueAtTime(bf * punch, now);
      o.frequency.exponentialRampToValueAtTime(bf * 0.5, now + 0.14 * decScale);
      g.gain.setValueAtTime(vol * 0.7, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + dur);
      o.connect(g);
      routeDrum(g);
      o.start(now);
      o.stop(now + dur + 0.02);
    }
  }

  return {
    initAudio,
    syncTrackChannel,
    applyPerfFilter,
    bendLive,
    startVoice,
    triggerDrum,
    get ctx() {
      return ctx;
    },
    get destStream() {
      return destStream;
    },
  };
}
