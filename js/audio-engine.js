// 오디오 엔진 — Web Audio API 기반 재생 큐, 화자별 패닝, 화자 교대 오버랩, WAV 내보내기
// 신호 흐름: source → gain → panner → analyser → master gain → compressor → destination
// 광고(speakerIndex -1)는 센터에 고정된 AUX 채널로 라우팅한다.

export const DEFAULT_PANS = {
  1: [0],
  2: [-0.35, 0.35],
  3: [-0.5, 0, 0.5],
  4: [-0.6, -0.2, 0.2, 0.6],
  5: [-0.6, -0.3, 0, 0.3, 0.6],
  6: [-0.65, -0.39, -0.13, 0.13, 0.39, 0.65],
};

// ---- 타이밍 상수 ----
const TURN_GAP = 0.45;          // 줄 사이 기본 간격(초) — 사람이 말을 받는 호흡 (화자 교대면 overlap만큼 당김)
const START_LEAD = 0.08;        // 큐가 비어 있을 때 첫 클립 시작 여유(초)
const MIN_LEAD = 0.06;          // 예약 시 현재 시각 대비 최소 여유(초)
const TICK_MS = 40;             // linestart/lineend 판정 틱 간격(ms)
const DEFAULT_OVERLAP_MS = 120; // 화자 교대 겹침 기본값(ms)
const MAX_OVERLAP_MS = 1000;    // 겹침 상한(안전장치)

// ---- 내보내기 상수 ----
const EXPORT_RATE = 44100;
const EXPORT_LEAD_IN = 0.3;
const EXPORT_TAIL = 0.6;
const EXPORT_BLOCK_SEC = 60;                // 이만큼 모일 때마다 블록으로 렌더 (메모리는 블록 몇 개 분량만 사용)
const WAV_MAX_DATA_BYTES = 0xffffffff - 36; // RIFF 크기 한도 ≈ 4GB (스테레오 16bit 44.1kHz로 약 6시간 45분)
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// ---- 마스터 체인 설정 ----
const MASTER_GAIN = 0.9;
const LEVEL_FLOOR_DB = -60;
const LEVEL_DECAY = 0.85;

const AUX_INDEX = -1;

/** 방송용 완만한 컴프레서 설정 */
function applyCompressorSettings(comp) {
  try {
    comp.threshold.value = -18;
    comp.knee.value = 12;
    comp.ratio.value = 3;
    comp.attack.value = 0.01;
    comp.release.value = 0.25;
  } catch (_) {
    // 일부 구현에서 파라미터 설정 실패 시 기본값 사용
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function toFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 인원 수에 대한 기본 팬 배열 (DEFAULT_PANS에 없으면 균등 분산) */
function defaultPansFor(count) {
  if (DEFAULT_PANS[count]) return DEFAULT_PANS[count].slice();
  if (count <= 1) return [0];
  const spread = 0.7;
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(-spread + (2 * spread * i) / (count - 1));
  }
  return out;
}

/** 다양한 입력을 Float32Array로 정규화 */
function toFloat32(audio) {
  if (audio instanceof Float32Array) return audio;
  if (audio instanceof ArrayBuffer) return new Float32Array(audio);
  if (ArrayBuffer.isView(audio)) {
    const out = new Float32Array(audio.length);
    for (let i = 0; i < audio.length; i++) out[i] = Number(audio[i]) || 0;
    return out;
  }
  if (Array.isArray(audio)) return Float32Array.from(audio, (x) => Number(x) || 0);
  throw new TypeError("오디오 데이터 형식이 올바르지 않습니다.");
}

function validateSampleRate(sr) {
  const n = Number(sr);
  if (!Number.isFinite(n) || n < 3000 || n > 384000) {
    throw new RangeError(`지원하지 않는 샘플레이트입니다: ${sr}`);
  }
  return n;
}

/** 모노 AudioBuffer 생성 (클립 고유 샘플레이트 유지 — 재생 시 컨텍스트가 자동 리샘플링) */
function createMonoBuffer(ctx, audio, sampleRate) {
  const len = Math.max(1, audio.length);
  const buffer = ctx.createBuffer(1, len, sampleRate);
  if (audio.length > 0) {
    if (typeof buffer.copyToChannel === "function") {
      buffer.copyToChannel(audio, 0, 0);
    } else {
      buffer.getChannelData(0).set(audio);
    }
  }
  return buffer;
}

/** 스테레오 패너 생성 (StereoPannerNode 미지원 시 통과 노드) */
function createPanner(ctx, pan) {
  if (typeof ctx.createStereoPanner === "function") {
    const p = ctx.createStereoPanner();
    p.pan.value = clamp(pan, -1, 1);
    return { node: p, isStereo: true };
  }
  const g = ctx.createGain();
  return { node: g, isStereo: false };
}

/**
 * 예약 규칙(실시간/내보내기 공통):
 * 다음 시작 = 이전 끝 + turnGap - (화자 교대면 overlap), 이전 시작보다 앞서지 않음
 */
function computeNextStart(prev, speakerIndex, overlapSec) {
  const change = prev.speakerIndex !== speakerIndex;
  let start = prev.endTime + TURN_GAP - (change ? overlapSec : 0);
  if (start < prev.startTime) start = prev.startTime;
  return start;
}

/** 16bit PCM 스테레오 WAV 헤더 (44바이트) */
function wavHeader(dataBytes, sampleRate) {
  const numCh = 2;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const buf = new ArrayBuffer(44);
  const dv = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);          // fmt 청크 크기
  dv.setUint16(20, 1, true);           // PCM
  dv.setUint16(22, numCh, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, "data");
  dv.setUint32(40, dataBytes, true);
  return buf;
}

/** 렌더된 블록(AudioBuffer) → 16bit PCM 스테레오 인터리브(리틀 엔디언) ArrayBuffer */
function pcm16Interleaved(audioBuffer) {
  const frames = audioBuffer.length;
  const left = audioBuffer.getChannelData(0);
  const right = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : left;
  const out = new ArrayBuffer(frames * 4);
  const conv = (x) => {
    const s = x > 1 ? 1 : x < -1 ? -1 : x || 0;
    return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  };
  if (LITTLE_ENDIAN) {
    const pcm = new Int16Array(out);
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      pcm[j] = conv(left[i]);
      pcm[j + 1] = conv(right[i]);
    }
  } else {
    const dv = new DataView(out);
    for (let i = 0, off = 0; i < frames; i++, off += 4) {
      dv.setInt16(off, conv(left[i]), true);
      dv.setInt16(off + 2, conv(right[i]), true);
    }
  }
  return out;
}

/** OfflineAudioContext 렌더 (프로미스/콜백 방식 모두 지원) */
function renderOffline(offline) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (buf) => {
      if (!settled) {
        settled = true;
        resolve(buf);
      }
    };
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    offline.oncomplete = (e) => done(e.renderedBuffer);
    try {
      const p = offline.startRendering();
      if (p && typeof p.then === "function") p.then(done, fail);
    } catch (err) {
      fail(err);
    }
  });
}

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    this._ctx = null;
    this._master = null;
    this._compressor = null;
    this._masterAnalyser = null;

    // 채널 구성(그래프와 독립적으로 보관 → 내보내기에도 사용)
    this._count = 0;
    this._pans = [];
    this._gains = [];
    this._mutes = [];
    this._aux = { pan: 0, gain: 1, muted: false };

    // 실제 노드
    this._channels = [];      // [{ input, panner, analyser, buf, isStereo }]
    this._auxChannel = null;

    this._overlapSec = DEFAULT_OVERLAP_MS / 1000;

    this._scheduled = [];     // 아직 끝나지 않은 예약 클립
    this._timeline = [];      // 예약 순서 전체 기록
    this._last = null;        // 마지막 예약 { startTime, endTime, speakerIndex }
    this._state = "idle";
    this._gen = 0;            // stop/reset 세대 토큰(틱 중 재진입 보호)
    this._tickTimer = null;
    this._pendingDrain = false;

    this._levelState = { master: 0, aux: 0, channels: [] };

    // 출력 경로: "direct"(AudioContext.destination) 또는 "element"(MediaStream → 숨은 <audio>, 모바일용)
    this._outputPref = "direct";
    this._outputMode = "direct";
    this._streamDest = null;
    this._outEl = null;
  }

  // ===================== 컨텍스트 =====================

  /** AudioContext 생성/resume (사용자 제스처에서 호출) */
  async unlock() {
    // iOS 사파리 등: 재생용 오디오 세션을 요청하면 무음 스위치를 켜도 소리가 난다 (지원 브라우저만)
    try {
      const nav = globalThis.navigator;
      if (nav && nav.audioSession && nav.audioSession.type !== "playback") nav.audioSession.type = "playback";
    } catch (_) { /* 미지원 */ }
    const ctx = this._ensureContext();
    // <audio> 출력은 사용자 제스처 안에서 바로 재생을 시작해야 하므로 await보다 먼저 호출한다
    const elementPlay = this._state !== "paused" ? this._playOutputElement() : null;
    if (this._state !== "paused" && ctx.state !== "running" && ctx.state !== "closed") {
      try {
        await ctx.resume();
      } catch (err) {
        console.warn("[AudioEngine] resume 실패:", err);
      }
    }
    if (elementPlay) await elementPlay;
    return ctx;
  }

  /**
   * 출력 경로 선택. "element"면 MediaStream → 숨은 <audio>로 내보내 모바일에서
   * 무음 스위치 영향과 화면 꺼짐 시 중단을 줄인다. 재생이 막히면 자동으로 "direct"로 돌아간다.
   */
  setOutputMode(mode) {
    this._outputPref = mode === "element" ? "element" : "direct";
    if (this._ctx && this._ctx.state !== "closed") this._connectOutput();
  }

  /** 실제로 쓰고 있는 출력 경로 ("direct" | "element") */
  get outputMode() {
    return this._outputMode;
  }

  /** 화면이 다시 켜졌을 때 등: 운영체제가 멈춘 오디오를 다시 깨운다 (일시정지 상태면 그대로) */
  wake() {
    if (!this._ctx || this._state === "paused") return;
    if (this._ctx.state !== "running" && this._ctx.state !== "closed") {
      this._ctx.resume().catch(() => { /* 다음 사용자 조작 때 다시 시도 */ });
    }
    if (this._scheduled.length > 0) this._playOutputElement();
  }

  _connectOutput() {
    const ctx = this._ctx;
    if (!ctx || !this._compressor) return;
    const wantElement = this._outputPref === "element"
      && typeof ctx.createMediaStreamDestination === "function"
      && typeof document !== "undefined";
    if (wantElement && !this._streamDest) {
      try {
        this._streamDest = ctx.createMediaStreamDestination();
      } catch (_) {
        this._streamDest = null;
      }
    }
    // 기존 출력 연결만 끊는다 (레벨 측정용 분석기 탭은 유지)
    try { this._compressor.disconnect(ctx.destination); } catch (_) { /* 연결 안 됨 */ }
    if (this._streamDest) {
      try { this._compressor.disconnect(this._streamDest); } catch (_) { /* 연결 안 됨 */ }
    }
    if (wantElement && this._streamDest) {
      this._compressor.connect(this._streamDest);
      this._outputMode = "element";
    } else {
      this._compressor.connect(ctx.destination);
      this._outputMode = "direct";
      if (this._outEl) {
        try { this._outEl.pause(); } catch (_) { /* 무시 */ }
      }
    }
  }

  _ensureOutputElement() {
    if (this._outEl) return this._outEl;
    if (!this._streamDest || typeof document === "undefined") return null;
    const el = document.createElement("audio");
    el.setAttribute("playsinline", "");
    el.playsInline = true;
    el.preload = "auto";
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    el.srcObject = this._streamDest.stream;
    (document.body || document.documentElement).appendChild(el);
    this._outEl = el;
    return el;
  }

  /** element 출력이면 숨은 <audio>를 재생 상태로 (실패하면 기본 출력으로 전환) → Promise<boolean> */
  _playOutputElement() {
    if (this._outputMode !== "element") return Promise.resolve(true);
    const el = this._ensureOutputElement();
    if (!el) {
      this._fallbackToDirect("출력 요소를 만들 수 없습니다");
      return Promise.resolve(false);
    }
    if (!el.paused) return Promise.resolve(true);
    let p;
    try {
      p = el.play();
    } catch (err) {
      this._fallbackToDirect(err);
      return Promise.resolve(false);
    }
    return Promise.resolve(p).then(
      () => true,
      (err) => {
        this._fallbackToDirect(err);
        return false;
      },
    );
  }

  _fallbackToDirect(reason) {
    if (this._outputMode !== "element") return;
    console.warn("[AudioEngine] <audio> 출력을 쓸 수 없어 기본 출력으로 전환합니다:", reason);
    this._outputPref = "direct";
    this._connectOutput();
    this._emit("outputchange", { mode: this._outputMode, reason: String((reason && reason.message) || reason || "") });
  }

  _ensureContext() {
    if (this._ctx && this._ctx.state !== "closed") return this._ctx;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) throw new Error("이 브라우저는 Web Audio API를 지원하지 않습니다.");
    let ctx;
    try {
      ctx = new Ctor({ latencyHint: "playback" });
    } catch (_) {
      ctx = new Ctor();
    }
    this._ctx = ctx;
    this._channels = [];
    this._auxChannel = null;

    this._master = ctx.createGain();
    this._master.gain.value = MASTER_GAIN;
    this._compressor = ctx.createDynamicsCompressor();
    applyCompressorSettings(this._compressor);
    this._masterAnalyser = ctx.createAnalyser();
    this._masterAnalyser.fftSize = 1024;
    this._masterAnalyser.smoothingTimeConstant = 0.3;

    this._master.connect(this._compressor);
    this._streamDest = null; // 새 컨텍스트에는 새 MediaStream 출력이 필요
    if (this._outEl) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
      this._outEl.remove();
      this._outEl = null;
    }
    this._connectOutput(); // destination 또는 MediaStream(<audio>)
    this._compressor.connect(this._masterAnalyser); // 레벨 측정용 탭
    this._masterBuf = this._makeAnalyserBuffer(this._masterAnalyser);

    if (this._count < 1) this._applyConfig(1, null);
    this._buildChannels();
    return ctx;
  }

  _makeAnalyserBuffer(analyser) {
    return typeof analyser.getFloatTimeDomainData === "function"
      ? new Float32Array(analyser.fftSize)
      : new Uint8Array(analyser.fftSize);
  }

  // ===================== 채널 =====================

  _applyConfig(count, pans) {
    const n = clamp(Math.floor(toFiniteNumber(count, 1)), 1, 8);
    const defaults = defaultPansFor(n);
    const src = Array.isArray(pans) ? pans : defaults;
    this._count = n;
    this._pans = [];
    for (let i = 0; i < n; i++) {
      this._pans.push(clamp(toFiniteNumber(src[i], defaults[i] || 0), -1, 1));
    }
    this._gains = new Array(n).fill(1);
    this._mutes = new Array(n).fill(false);
    this._aux = { pan: 0, gain: 1, muted: false };
    this._levelState = { master: 0, aux: 0, channels: new Array(n).fill(0) };
  }

  /** 화자별 체인 + AUX 체인 구성 (새 회차마다 재호출 가능) */
  setupChannels(count, pans = DEFAULT_PANS[count]) {
    // 이전 그래프에 연결된 소스는 끊기므로 먼저 정리
    if (this._scheduled.length > 0) this.stop();
    this._applyConfig(count, pans);
    if (this._ctx && this._ctx.state !== "closed") this._buildChannels();
  }

  _teardownChannels() {
    const all = this._channels.slice();
    if (this._auxChannel) all.push(this._auxChannel);
    for (const ch of all) {
      for (const node of [ch.input, ch.panner, ch.analyser]) {
        try { node.disconnect(); } catch (_) { /* 이미 해제됨 */ }
      }
    }
    this._channels = [];
    this._auxChannel = null;
  }

  _createChannel(pan, gain, muted) {
    const ctx = this._ctx;
    const input = ctx.createGain();
    input.gain.value = muted ? 0 : gain;
    const { node: panner, isStereo } = createPanner(ctx, pan);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.3;
    input.connect(panner);
    panner.connect(analyser);
    analyser.connect(this._master);
    return { input, panner, analyser, isStereo, buf: this._makeAnalyserBuffer(analyser) };
  }

  _buildChannels() {
    this._teardownChannels();
    for (let i = 0; i < this._count; i++) {
      this._channels.push(this._createChannel(this._pans[i], this._gains[i], this._mutes[i]));
    }
    this._auxChannel = this._createChannel(this._aux.pan, this._aux.gain, this._aux.muted);
  }

  /** speakerIndex → 실제 채널 인덱스 (-1 또는 범위 밖은 AUX) */
  _resolveIndex(speakerIndex, count = this._count) {
    const i = Number(speakerIndex);
    if (!Number.isInteger(i) || i < 0 || i >= count) return AUX_INDEX;
    return i;
  }

  _channelNode(index) {
    return index === AUX_INDEX ? this._auxChannel : this._channels[index] || this._auxChannel;
  }

  _settingsFor(index) {
    if (index === AUX_INDEX) return this._aux;
    return { pan: this._pans[index], gain: this._gains[index], muted: this._mutes[index] };
  }

  setPan(i, pan) {
    const idx = this._resolveIndex(i);
    const value = clamp(toFiniteNumber(pan, 0), -1, 1);
    if (idx === AUX_INDEX) this._aux.pan = value;
    else this._pans[idx] = value;
    const ch = this._channelNode(idx);
    if (ch && ch.isStereo && this._ctx) {
      try {
        ch.panner.pan.setTargetAtTime(value, this._ctx.currentTime, 0.02);
      } catch (_) {
        ch.panner.pan.value = value;
      }
    }
  }

  setGain(i, gain) {
    const idx = this._resolveIndex(i);
    const value = clamp(toFiniteNumber(gain, 1), 0, 2);
    if (idx === AUX_INDEX) this._aux.gain = value;
    else this._gains[idx] = value;
    this._applyChannelGain(idx);
  }

  setMute(i, muted) {
    const idx = this._resolveIndex(i);
    const value = !!muted;
    if (idx === AUX_INDEX) this._aux.muted = value;
    else this._mutes[idx] = value;
    this._applyChannelGain(idx);
  }

  _applyChannelGain(idx) {
    const ch = this._channelNode(idx);
    if (!ch || !this._ctx) return;
    const s = this._settingsFor(idx);
    const target = s.muted ? 0 : s.gain;
    try {
      ch.input.gain.setTargetAtTime(target, this._ctx.currentTime, 0.02);
    } catch (_) {
      ch.input.gain.value = target;
    }
  }

  setOverlap(ms) {
    const v = clamp(toFiniteNumber(ms, DEFAULT_OVERLAP_MS), 0, MAX_OVERLAP_MS);
    this._overlapSec = v / 1000;
  }

  // ===================== 예약 =====================

  /** 끊김 없이 예약 → { startTime, duration } */
  enqueue({ id, speakerIndex, audio, sampleRate, meta } = {}) {
    const data = toFloat32(audio);
    const sr = validateSampleRate(sampleRate);
    const ctx = this._ensureContext();
    const idx = this._resolveIndex(speakerIndex);
    const spk = idx === AUX_INDEX ? AUX_INDEX : idx;

    const buffer = createMonoBuffer(ctx, data, sr);
    const duration = data.length / sr;
    const now = ctx.currentTime;

    const queueEmpty = !this._last || this._scheduled.length === 0 || this._last.endTime <= now;
    let startTime;
    if (queueEmpty) {
      startTime = now + START_LEAD;
    } else {
      startTime = computeNextStart(this._last, spk, this._overlapSec);
      if (startTime < now + MIN_LEAD) startTime = now + MIN_LEAD;
    }
    const endTime = startTime + duration;

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const ch = this._channelNode(idx);
    source.connect(ch.input);
    source.onended = () => {
      try { source.disconnect(); } catch (_) { /* 무시 */ }
    };
    try {
      source.start(startTime);
    } catch (err) {
      try { source.disconnect(); } catch (_) { /* 무시 */ }
      throw err;
    }

    const clip = {
      id,
      speakerIndex: spk,
      meta,
      source,
      startTime,
      endTime,
      started: false,
      ended: false,
    };
    this._scheduled.push(clip);
    this._timeline.push({ id, speakerIndex: spk, audio: data, sampleRate: sr, meta });
    this._last = { startTime, endTime, speakerIndex: spk };
    this._pendingDrain = true;

    if (this._state === "idle") this._setState("playing");
    // element 출력이 정지 뒤 멈춰 있으면 다시 재생 (한 번 허용된 요소라 제스처 없이도 재생 가능)
    if (this._state !== "paused") this._playOutputElement();
    this._startTicker();
    return { startTime, duration };
  }

  _startTicker() {
    if (this._tickTimer !== null) return;
    this._tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  _stopTicker() {
    if (this._tickTimer !== null) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
  }

  _emit(type, detail) {
    try {
      this.dispatchEvent(new CustomEvent(type, { detail }));
    } catch (err) {
      console.error(`[AudioEngine] ${type} 이벤트 처리 중 오류:`, err);
    }
  }

  _tick() {
    const ctx = this._ctx;
    if (!ctx) {
      this._stopTicker();
      return;
    }
    const now = ctx.currentTime;
    const gen = this._gen;
    const snapshot = this._scheduled.slice();
    for (const clip of snapshot) {
      if (this._gen !== gen) return; // 핸들러에서 stop/reset 호출됨
      if (!clip.started && now >= clip.startTime) {
        clip.started = true;
        this._emit("linestart", { id: clip.id, speakerIndex: clip.speakerIndex, meta: clip.meta });
        if (this._gen !== gen) return;
      }
      if (clip.started && !clip.ended && now >= clip.endTime) {
        clip.ended = true;
        this._emit("lineend", { id: clip.id, speakerIndex: clip.speakerIndex, meta: clip.meta });
        if (this._gen !== gen) return;
      }
    }
    this._scheduled = this._scheduled.filter((c) => !c.ended);

    if (this._scheduled.length === 0) {
      this._stopTicker();
      if (this._pendingDrain) {
        this._pendingDrain = false;
        if (this._state === "playing") this._setState("idle");
        this._emit("drain", {});
      }
    }
  }

  _setState(next) {
    if (this._state === next) return;
    this._state = next;
    this._emit("statechange", { state: next });
  }

  // ===================== 트랜스포트 =====================

  pause() {
    if (!this._ctx || this._state === "paused") return Promise.resolve();
    this._setState("paused");
    if (this._outEl) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
    }
    return this._ctx.suspend().catch((err) => {
      console.warn("[AudioEngine] suspend 실패:", err);
    });
  }

  resume() {
    if (!this._ctx) return Promise.resolve();
    if (this._state === "paused") {
      this._setState(this._scheduled.length > 0 ? "playing" : "idle");
    }
    this._playOutputElement();
    // iOS는 전화 등으로 끊기면 "interrupted" 상태가 되므로 running이 아니면 모두 재개를 시도
    if (this._ctx.state !== "running" && this._ctx.state !== "closed") {
      return this._ctx.resume().catch((err) => {
        console.warn("[AudioEngine] resume 실패:", err);
      });
    }
    return Promise.resolve();
  }

  /** 예약 전부 중단 (타임라인은 유지) */
  stop() {
    this._gen++;
    this._stopTicker();
    for (const clip of this._scheduled) {
      clip.source.onended = null;
      try { clip.source.stop(); } catch (_) { /* 이미 정지됨 */ }
      try { clip.source.disconnect(); } catch (_) { /* 무시 */ }
    }
    this._scheduled = [];
    this._last = null;
    this._pendingDrain = false;
    if (this._ctx && this._ctx.state === "suspended" && this._state === "paused") {
      this._ctx.resume().catch(() => { /* 무시 */ });
    }
    this._setState("idle");
  }

  /**
   * 방송/재생이 끝났을 때 호출: 숨은 <audio>를 멈춰 잠금 화면의 '재생 중' 표시를 끈다.
   * (재생 도중 버퍼가 잠깐 비는 것만으로는 멈추지 않는다 — 화면이 꺼진 동안 페이지가 정지되지 않게)
   */
  idleOutput() {
    if (this._outEl && this._scheduled.length === 0) {
      try { this._outEl.pause(); } catch (_) { /* 무시 */ }
    }
  }

  /** stop + 타임라인 비움 */
  reset() {
    this.stop();
    this._timeline = [];
  }

  get state() {
    return this._state;
  }

  get bufferedSeconds() {
    if (!this._ctx || this._scheduled.length === 0) return 0;
    const now = this._ctx.currentTime;
    let maxEnd = 0;
    for (const c of this._scheduled) {
      if (!c.ended && c.endTime > maxEnd) maxEnd = c.endTime;
    }
    return Math.max(0, maxEnd - now);
  }

  get pendingCount() {
    let n = 0;
    for (const c of this._scheduled) if (!c.ended) n++;
    return n;
  }

  get timeline() {
    return this._timeline.map((c) => ({
      id: c.id,
      speakerIndex: c.speakerIndex,
      audio: c.audio,
      sampleRate: c.sampleRate,
      meta: c.meta,
    }));
  }

  /** 타임라인에서 그 클립의 음성 참조를 지운다 (긴 회차 메모리 절약 — 예약·재생에는 영향 없음) */
  releaseClip(id) {
    for (const c of this._timeline) {
      if (c.id === id) c.audio = null;
    }
  }

  // ===================== 레벨 미터 =====================

  _measure(analyser, buf) {
    if (!analyser || !buf) return 0;
    let sum = 0;
    if (buf instanceof Float32Array) {
      analyser.getFloatTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    } else {
      analyser.getByteTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
    }
    const rms = Math.sqrt(sum / buf.length);
    if (rms <= 1e-6) return 0;
    const db = 20 * Math.log10(rms);
    return clamp((db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB, 0, 1);
  }

  /** { master, aux, channels } — RMS를 dB 스케일로 0..1 매핑 (감쇠 스무딩 포함) */
  getLevels() {
    const n = this._count;
    if (!this._ctx || this._ctx.state === "closed") {
      return { master: 0, aux: 0, channels: new Array(n).fill(0) };
    }
    const st = this._levelState;
    if (!Array.isArray(st.channels) || st.channels.length !== n) st.channels = new Array(n).fill(0);
    const smooth = (prev, next) => Math.max(next, prev * LEVEL_DECAY);
    try {
      st.master = smooth(st.master, this._measure(this._masterAnalyser, this._masterBuf));
      st.aux = smooth(st.aux, this._auxChannel ? this._measure(this._auxChannel.analyser, this._auxChannel.buf) : 0);
      for (let i = 0; i < n; i++) {
        const ch = this._channels[i];
        st.channels[i] = smooth(st.channels[i], ch ? this._measure(ch.analyser, ch.buf) : 0);
      }
    } catch (_) {
      // 측정 실패 시 이전 값 유지
    }
    return { master: st.master, aux: st.aux, channels: st.channels.slice() };
  }

  // ===================== WAV 내보내기 =====================

  /**
   * 스테레오 16bit 44.1kHz WAV Blob.
   * 클립을 차례로 받으며(getClip이 있으면 i번째 클립을 비동기로 — 지연 합성) 실시간과 같은 규칙으로 시작 시각을 매기고,
   * 약 60초가 모일 때마다 클립 사이 무음 한가운데서 끊어 그 블록만 오프라인 렌더해 PCM 조각으로 쌓는다.
   * 마지막에 WAV 헤더를 앞에 붙인다 → 긴 회차도 메모리는 블록 몇 개 분량만 쓴다.
   */
  async exportWav({ clips = this.timeline, getClip, clipCount, onProgress } = {}) {
    const OfflineCtor = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!OfflineCtor) throw new Error("이 브라우저는 오프라인 오디오 렌더링을 지원하지 않습니다.");
    const lazy = typeof getClip === "function";
    const list = lazy ? null : Array.isArray(clips) ? clips.filter((c) => c && c.audio) : [];
    const total = lazy ? Math.max(0, Math.floor(toFiniteNumber(clipCount, 0))) : list.length;
    if (total === 0) throw new Error("내보낼 오디오가 없습니다.");

    // 채널 구성: setupChannels가 없었다면 클립의 화자 수로 추정 (목록을 미리 알 때만)
    let count = this._count;
    let pans = this._pans.slice();
    let gains = this._gains.slice();
    let mutes = this._mutes.slice();
    if (list) {
      const maxSpk = list.reduce((m, c) => Math.max(m, Number.isInteger(c.speakerIndex) ? c.speakerIndex : -1), -1);
      if (count < maxSpk + 1 && this._timeline.length === 0 && this._scheduled.length === 0 && count <= 1) {
        count = clamp(maxSpk + 1, 1, 8);
        pans = defaultPansFor(count);
        gains = new Array(count).fill(1);
        mutes = new Array(count).fill(false);
      }
    }
    const mix = { count, pans, gains, mutes, aux: { ...this._aux } };
    const overlapSec = this._overlapSec;

    const parts = [];        // 블록별 PCM Blob 조각
    let dataBytes = 0;
    let block = [];          // 현재 블록의 클립 { data, sr, idx, startTime }
    let blockStart = 0;      // 현재 블록 시작(초, 전체 타임라인 기준)
    let prev = null;         // 직전 클립 { startTime, endTime, speakerIndex } — 예약 규칙용
    let maxEnd = 0;          // 지금까지 클립 끝 중 가장 늦은 시각
    let used = 0;

    const flush = async (endTime) => {
      const startFrame = Math.round(blockStart * EXPORT_RATE);
      const endFrame = Math.max(startFrame + 1, Math.round(endTime * EXPORT_RATE));
      const bytes = (endFrame - startFrame) * 4;
      if (dataBytes + bytes > WAV_MAX_DATA_BYTES) {
        throw new Error("내보내기 길이가 WAV 파일 한도(약 6시간 45분)를 넘습니다.");
      }
      const rendered = await this._renderBlock(OfflineCtor, mix, block, startFrame, endFrame - startFrame);
      parts.push(new Blob([pcm16Interleaved(rendered)]));
      dataBytes += bytes;
      block = [];
      blockStart = endFrame / EXPORT_RATE;
    };

    for (let i = 0; i < total; i++) {
      const c = lazy ? await getClip(i) : list[i];
      if (typeof onProgress === "function") {
        try { onProgress({ done: i + 1, total }); } catch (_) { /* 표시 오류 무시 */ }
      }
      if (!c || !c.audio) continue;
      const data = toFloat32(c.audio);
      if (data.length === 0) continue;
      const sr = validateSampleRate(c.sampleRate);
      const idx = this._resolveIndex(c.speakerIndex, count);
      const startTime = prev ? computeNextStart(prev, idx, overlapSec) : EXPORT_LEAD_IN;
      const endTime = startTime + data.length / sr;
      // 블록이 충분히 길고 앞 클립들과 사이에 무음이 있으면 그 한가운데서 끊는다
      if (block.length > 0 && maxEnd - blockStart >= EXPORT_BLOCK_SEC && startTime > maxEnd) {
        await flush((maxEnd + startTime) / 2);
      }
      block.push({ data, sr, idx, startTime });
      used += 1;
      prev = { startTime, endTime, speakerIndex: idx };
      if (endTime > maxEnd) maxEnd = endTime;
    }
    if (used === 0) throw new Error("내보낼 오디오가 없습니다.");
    await flush(maxEnd + EXPORT_TAIL);
    return new Blob([wavHeader(dataBytes, EXPORT_RATE), ...parts], { type: "audio/wav" });
  }

  /** 블록 하나를 오프라인 렌더 (실시간과 동일한 팬/게인/뮤트/컴프레서) */
  async _renderBlock(OfflineCtor, mix, block, startFrame, frames) {
    let offline;
    try {
      offline = new OfflineCtor({ numberOfChannels: 2, length: frames, sampleRate: EXPORT_RATE });
    } catch (_) {
      offline = new OfflineCtor(2, frames, EXPORT_RATE);
    }
    const master = offline.createGain();
    master.gain.value = MASTER_GAIN;
    const comp = offline.createDynamicsCompressor();
    applyCompressorSettings(comp);
    master.connect(comp);
    comp.connect(offline.destination);

    const makeChain = (pan, gain, muted) => {
      const input = offline.createGain();
      input.gain.value = muted ? 0 : gain;
      const { node } = createPanner(offline, pan);
      input.connect(node);
      node.connect(master);
      return input;
    };
    const inputs = [];
    for (let i = 0; i < mix.count; i++) {
      inputs.push(makeChain(toFiniteNumber(mix.pans[i], 0), toFiniteNumber(mix.gains[i], 1), !!mix.mutes[i]));
    }
    const auxInput = makeChain(mix.aux.pan, mix.aux.gain, mix.aux.muted);

    const offset = startFrame / EXPORT_RATE;
    for (const p of block) {
      const src = offline.createBufferSource();
      src.buffer = createMonoBuffer(offline, p.data, p.sr);
      src.connect(p.idx === AUX_INDEX ? auxInput : inputs[p.idx] || auxInput);
      src.start(Math.max(0, p.startTime - offset));
    }
    const rendered = await renderOffline(offline);
    if (!rendered) throw new Error("오디오 렌더링에 실패했습니다.");
    return rendered;
  }
}
