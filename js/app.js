import { GAS_URL } from "./config.js";
import { GasClient, GasError } from "./gas-client.js";
import { TTSManager } from "./tts-manager.js";
import { AudioEngine } from "./audio-engine.js";

/* =========================================================================
 * ON AIR DESK — 앱 오케스트레이션
 *  - 제작(LIVE): gas.start → gas.turn 반복 → TTS 합성 → 오디오 예약 (파이프라이닝 + 백프레셔)
 *  - 재사용(LIVE 연출): start 응답의 기존 대본을 라이브처럼 재생 (Claude 호출 없음)
 *  - 다시 듣기(REPLAY): gas.load → 순차 합성/재생, WAV 내보내기
 * 신뢰할 수 없는 문자열(LLM/시트)은 textContent/createElement로만 DOM에 넣는다.
 * ========================================================================= */

/* ===== 공통 상수 (명세 4.1) ===== */
const LANGUAGE_LABELS = Object.freeze({
  en: "영어", ko: "한국어", ja: "일본어", ar: "아랍어", bg: "불가리아어", cs: "체코어",
  da: "덴마크어", de: "독일어", el: "그리스어", es: "스페인어", et: "에스토니아어",
  fi: "핀란드어", fr: "프랑스어", hi: "힌디어", hr: "크로아티아어", hu: "헝가리어",
  id: "인도네시아어", it: "이탈리아어", lt: "리투아니아어", lv: "라트비아어", nl: "네덜란드어",
  pl: "폴란드어", pt: "포르투갈어", ro: "루마니아어", ru: "러시아어", sk: "슬로바키아어",
  sl: "슬로베니아어", sv: "스웨덴어", tr: "튀르키예어", uk: "우크라이나어", vi: "베트남어",
});

const TONE_LABELS = Object.freeze({
  friendly: "친근한 대화",
  debate: "진지한 토론",
  playful: "유쾌한 수다",
  interview: "심층 인터뷰",
  news: "뉴스 브리핑",
});

const VOICES = Object.freeze(["M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5"]);
const VOICE_LABELS = Object.freeze({
  M1: "남성 1", M2: "남성 2", M3: "남성 3", M4: "남성 4", M5: "남성 5",
  F1: "여성 1", F2: "여성 2", F3: "여성 3", F4: "여성 4", F5: "여성 5",
});

const ROLES = Object.freeze(["진행자", "공동 진행자", "전문가", "게스트", "비평가", "일반인"]);

const LEVELS = Object.freeze(["top", "high", "mid", "low"]);
const LEVEL_LABELS = Object.freeze({ top: "최상", high: "상", mid: "중", low: "하" });

const DEFAULT_MODELS = Object.freeze({
  top: { model: "claude-fable-5-2", effort: "medium", label: "Fable 5.2" },
  high: { model: "claude-opus-5-5", effort: "medium", label: "Opus 5.5" },
  mid: { model: "claude-sonnet-5-5", effort: "medium", label: "Sonnet 5.5" },
  low: { model: "claude-haiku-5-5", effort: "low", label: "Haiku 5.5" },
  director: { model: "claude-opus-5-5", effort: "low", label: "Opus 5.5" },
});

const DEFAULT_CAST = Object.freeze([
  Object.freeze({ name: "지훈", role: "진행자", persona: "차분하고 재치 있는 메인 진행자", level: "mid", voice: "M1" }),
  Object.freeze({ name: "서연", role: "전문가", persona: "주제를 깊이 연구해 온 전문가", level: "top", voice: "F1" }),
  Object.freeze({ name: "민수", role: "게스트", persona: "호기심 많은 청취자 대표", level: "low", voice: "M2" }),
  Object.freeze({ name: "하은", role: "비평가", persona: "날카로운 질문을 던지는 비평가", level: "high", voice: "F2" }),
]);
const DEFAULT_COUNT = 3;

const DEFAULT_SETTINGS = Object.freeze({
  language: "ko",
  tone: "friendly",
  targetTurns: 28,
  ttsSpeed: 1.05,
  ttsSteps: "auto",
  overlapMs: 120,
  prefillSeconds: 210,
  webSearch: true,
  adsEnabled: true,
  adBreaks: "auto",
  reuseEnabled: true,
  reuseThreshold: 0.85,
});

const STORAGE_KEYS = Object.freeze({ conn: "onair.conn", cast: "onair.cast", topic: "onair.topic" });

const EXPR_LABELS = Object.freeze({ laugh: "웃음", sigh: "한숨", breath: "숨" });

const STATUS_LABELS = Object.freeze({
  planning: "기획 중",
  live: "진행 중",
  complete: "완료",
  stopped: "중단",
  error: "오류",
});

// 백프레셔 / 타이밍 (첫 구간을 넉넉히 받은 뒤에도 그만큼 앞서 가도록 여유를 둔다)
const BUFFER_LIMIT_SEC = 90;
const MAX_UNPLAYED_LINES = 8;
const BACKPRESSURE_POLL_MS = 300;
// 첫 구간 일괄 생성(prefill) 요청이 일시 오류로 실패했을 때 다시 시도하는 횟수
const PREFILL_RETRIES = 1;
const TURN_RETRIES = 2;
const LOG_LIMIT = 200;
const TOAST_MS = 4200;
const TOPIC_MAX = 500;

// 서버가 명확히 판정한(재시도해도 결과가 같은) 에러 코드
const DEFINITIVE_CODES = new Set([
  "BAD_REQUEST", "UNAUTHORIZED", "LOCKED", "NOT_CONFIGURED", "NOT_FOUND",
  "SEQ_MISMATCH", "EPISODE_CLOSED", "REFUSED",
]);

const CONFIG_GAS_URL = typeof GAS_URL === "string" ? GAS_URL.trim() : "";

/* ===== 상태 ===== */
const dom = {};
let gas = null;
let tts = null;
let audio = null;

let runCounter = 0;
let programCounter = 0;

const state = {
  mode: "standby",            // standby | live | replay
  conn: { gasUrl: "", pin: "" },
  cast: { count: DEFAULT_COUNT, speakers: DEFAULT_CAST.map((s) => ({ ...s })) },
  settings: { ...DEFAULT_SETTINGS },
  settingsFromSheet: false,
  models: cloneModels(DEFAULT_MODELS),
  connected: false,
  connecting: false,
  starting: false,
  exporting: false,
  exportStatus: "",
  run: null,                  // 진행 중인 실행(라이브/재사용/다시 듣기)
  program: null,              // 화면에 표시 중인 회차
  idleStatus: "대기",
  stripMode: "edit",          // edit | locked | voice
  stripSource: "user",        // "user" 또는 program.uid
  stripEls: [],
  stripFills: [],
  stripLevels: [],
  library: { loaded: false, loading: false, episodes: [], selectedId: "", stale: false },
  tts: { initPromise: null, ready: false, failed: false, backend: "" },
  autoFollow: true,
  programmaticScrollUntil: 0,
  toastTimer: 0,
  lastBufferPaint: 0,
};

/* ===== 유틸 ===== */
function cloneModels(src) {
  const out = {};
  for (const k of Object.keys(src)) out[k] = { ...src[k] };
  return out;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// 실행이 중단되면 일찍 깨어나는 대기
async function abortableSleep(ms, run) {
  const end = performance.now() + ms;
  while (isRunActive(run)) {
    const left = end - performance.now();
    if (left <= 0) return;
    await sleep(Math.min(100, left));
  }
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function toInt(v, def) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Math.trunc(Number(v));
  return def;
}

function toNumber(v, def) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return def;
}

function toBool(v, def) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "예", "on"].includes(s)) return true;
    if (["false", "0", "no", "n", "아니오", "off"].includes(s)) return false;
  }
  return def;
}

function str(v, max, def) {
  if (typeof v === "string") return v.slice(0, max);
  if (typeof v === "number" && Number.isFinite(v)) return String(v).slice(0, max);
  return def;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatNumber(n) {
  const v = toNumber(n, 0);
  try {
    return Math.max(0, Math.round(v)).toLocaleString("ko-KR");
  } catch {
    return String(Math.max(0, Math.round(v)));
  }
}

function langLabel(code) {
  return LANGUAGE_LABELS[code] || (code ? String(code) : "—");
}

function prefersReducedMotion() {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function stripTags(text) {
  return String(text || "").replace(/<[^>]*>/g, "");
}

function hasSpeakableText(entry) {
  return stripTags(entry && entry.line ? entry.line.text : "").replace(/\s+/g, "").length > 0;
}

// 재생 길이 추정 (백프레셔용, 대략값)
function estimateSeconds(text, lang) {
  const chars = stripTags(text).replace(/\s+/g, "").length;
  const cps = lang === "ko" || lang === "ja" ? 7 : 15;
  const speed = toNumber(state.settings.ttsSpeed, 1) || 1;
  return chars / cps / speed + 0.4;
}

function isCancelled(err) {
  return !!err && err.name === "CancelledError";
}

function isTransientError(err) {
  if (!(err instanceof GasError)) return true; // 네트워크/예기치 못한 오류
  if (err.code === "CLAUDE_ERROR" || err.code === "BAD_RESPONSE" || err.code === "INTERNAL") return true;
  return !DEFINITIVE_CODES.has(err.code);
}

function describeError(err) {
  if (!err) return "알 수 없는 오류";
  if (err instanceof GasError) {
    switch (err.code) {
      case "UNAUTHORIZED": return "PIN이 올바르지 않습니다.";
      case "LOCKED": return "PIN 실패가 너무 많아 잠겼습니다. 10분 후 다시 시도하세요.";
      case "NOT_CONFIGURED": return `GAS 설정이 완료되지 않았습니다. ${err.message || ""}`.trim();
      case "REFUSED": return "Claude가 이 요청에 대한 응답을 거절했습니다. 주제나 캐릭터를 바꿔 보세요.";
      case "NOT_FOUND": return err.message || "요청한 회차를 찾을 수 없습니다.";
      case "BAD_RESPONSE": return err.message || "GAS 응답 형식이 올바르지 않습니다.";
      default: return `${err.message || "요청 실패"} [${err.code}]`;
    }
  }
  if (isCancelled(err)) return "취소되었습니다.";
  if (err.name === "AbortError") return "요청 시간이 초과되었습니다.";
  return err.message ? String(err.message) : String(err);
}

function readStorage(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || raw === undefined) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 저장 불가(사파리 개인정보 모드 등) — 무시 */
  }
}

function effectiveUrl() {
  return CONFIG_GAS_URL || state.conn.gasUrl || "";
}

function isValidUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/* ===== 로그 / 토스트 / 힌트 ===== */
function addLog(level, message) {
  const lvl = level === "error" || level === "warn" ? level : "info";
  try {
    const fn = lvl === "error" ? console.error : lvl === "warn" ? console.warn : console.info;
    fn("[ON AIR]", message);
  } catch { /* noop */ }
  if (!dom.logPanel) return;
  const entry = el("div", `log-entry log-${lvl}`);
  const d = new Date();
  entry.append(
    el("span", "log-time", `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`),
    el("span", "log-msg", String(message)),
  );
  dom.logPanel.append(entry);
  while (dom.logPanel.childElementCount > LOG_LIMIT) dom.logPanel.firstElementChild.remove();
  dom.logPanel.scrollTop = dom.logPanel.scrollHeight;
}

function showToast(message, type = "info") {
  const t = dom.toast;
  if (!t) return;
  t.textContent = String(message);
  t.dataset.type = type;
  t.classList.toggle("is-error", type === "error");
  t.classList.toggle("is-warn", type === "warn");
  t.hidden = false;
  t.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    t.classList.remove("is-visible");
    t.hidden = true;
  }, type === "error" ? TOAST_MS + 2000 : TOAST_MS);
}

function reportError(err, prefix) {
  const msg = describeError(err);
  const full = prefix ? `${prefix}: ${msg}` : msg;
  addLog("error", full);
  showToast(full, "error");
}

function setHint(text, warn = false) {
  if (!dom.briefHint) return;
  dom.briefHint.textContent = text;
  dom.briefHint.classList.toggle("is-warn", !!warn);
}

/* ===== 설정 정규화 ===== */
function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== "object") return s;
  if (typeof raw.language === "string" && raw.language.trim()) s.language = raw.language.trim();
  if (typeof raw.tone === "string" && TONE_LABELS[raw.tone]) s.tone = raw.tone;
  const tt = toInt(raw.targetTurns, NaN);
  if (Number.isFinite(tt) && tt >= 8 && tt <= 80) s.targetTurns = tt;
  const sp = toNumber(raw.ttsSpeed, NaN);
  if (Number.isFinite(sp) && sp >= 0.85 && sp <= 1.35) s.ttsSpeed = sp;
  if (raw.ttsSteps === "auto") s.ttsSteps = "auto";
  else {
    const st = toInt(raw.ttsSteps, NaN);
    if ([5, 8, 12].includes(st)) s.ttsSteps = st;
  }
  const ov = toNumber(raw.overlapMs, NaN);
  if (Number.isFinite(ov) && ov >= 0 && ov <= 400) s.overlapMs = ov;
  const pf = toNumber(raw.prefillSeconds, NaN);
  if (Number.isFinite(pf) && pf >= 0 && pf <= 300) s.prefillSeconds = Math.round(pf);
  s.webSearch = toBool(raw.webSearch, DEFAULT_SETTINGS.webSearch);
  s.adsEnabled = toBool(raw.adsEnabled, DEFAULT_SETTINGS.adsEnabled);
  if (raw.adBreaks === "auto") s.adBreaks = "auto";
  else {
    const ab = toInt(raw.adBreaks, NaN);
    if (Number.isFinite(ab) && ab >= 0 && ab <= 3) s.adBreaks = ab;
  }
  s.reuseEnabled = toBool(raw.reuseEnabled, DEFAULT_SETTINGS.reuseEnabled);
  const rt = toNumber(raw.reuseThreshold, NaN);
  if (Number.isFinite(rt) && rt >= 0 && rt <= 1) s.reuseThreshold = rt;
  return s;
}

function autoBreakCount(turns) {
  if (turns <= 36) return 1;
  if (turns <= 64) return 2;
  return 3;
}

function adsLabel(s) {
  if (!s.adsEnabled) return "끔";
  if (s.adBreaks === "auto") return `켬 · 자동(${autoBreakCount(s.targetTurns)}회)`;
  if (s.adBreaks === 0) return "끔 (0회)";
  return `켬 · ${s.adBreaks}회`;
}

// 초 → "약 3분 30초" (첫 구간 표시용)
function durationLabel(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m === 0) return `약 ${s}초`;
  return s ? `약 ${m}분 ${s}초` : `약 ${m}분`;
}

function prefillLabel(s) {
  return s.prefillSeconds > 0 ? `${durationLabel(s.prefillSeconds)} 먼저 생성` : "끔";
}

function renderStudioInfo() {
  if (!dom.studioInfo) return;
  const s = state.settings;
  const rows = [
    ["언어", langLabel(s.language)],
    ["톤", TONE_LABELS[s.tone] || s.tone],
    ["길이", `${s.targetTurns}턴`],
    ["첫 구간", prefillLabel(s)],
    ["웹 검색", s.webSearch ? "켬 · 기획 때 자료 조사" : "끔"],
    ["광고", adsLabel(s)],
    ["재사용", s.reuseEnabled ? `켬 · 기준 ${s.reuseThreshold}` : "끔"],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const row = el("div", "info-row");
    row.append(el("dt", "", k), el("dd", "", v));
    frag.append(row);
  }
  dom.studioInfo.replaceChildren(frag);
  dom.studioInfo.title = state.settingsFromSheet
    ? "시트 Settings 탭 값 (운영자 설정)"
    : "기본값 — 접속하면 시트 Settings 값으로 갱신됩니다";
}

function applyModels(models) {
  if (!models || typeof models !== "object") return;
  for (const key of [...LEVELS, "director"]) {
    const m = models[key];
    if (m && typeof m === "object") {
      state.models[key] = {
        model: typeof m.model === "string" && m.model ? m.model : state.models[key].model,
        effort: typeof m.effort === "string" && m.effort ? m.effort : state.models[key].effort,
        label: typeof m.label === "string" && m.label ? m.label : state.models[key].label,
      };
    }
  }
}

function levelModelLabel(level) {
  const m = state.models[level];
  return (m && m.label) || (DEFAULT_MODELS[level] && DEFAULT_MODELS[level].label) || String(level || "");
}

function modelLabelFor(modelId) {
  if (!modelId) return "";
  for (const key of [...LEVELS, "director"]) {
    const m = state.models[key];
    if (m && m.model === modelId && m.label) return m.label;
  }
  const match = /^claude-([a-z]+)-(\d+)-(\d+)/i.exec(String(modelId));
  if (match) {
    const family = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
    return `${family} ${match[2]}.${match[3]}`;
  }
  return String(modelId);
}

/* ===== 출연진 ===== */
function normalizeSpeaker(raw, fallback, { keepEmptyName = false } = {}) {
  const fb = fallback || DEFAULT_CAST[0];
  const s = raw && typeof raw === "object" ? raw : {};
  let name = str(s.name, 20, fb.name);
  if (!keepEmptyName && !name.trim()) name = fb.name;
  return {
    name,
    role: str(s.role, 20, fb.role),
    persona: str(s.persona, 200, fb.persona),
    level: LEVELS.includes(s.level) ? s.level : fb.level,
    voice: VOICES.includes(s.voice) ? s.voice : fb.voice,
  };
}

function normalizeEpisodeSpeakers(list) {
  const arr = Array.isArray(list) ? list.slice(0, 4) : [];
  return arr.map((s, i) =>
    normalizeSpeaker(s, {
      name: `화자 ${i + 1}`,
      role: "",
      persona: "",
      level: "mid",
      voice: DEFAULT_CAST[i % DEFAULT_CAST.length].voice,
    }),
  );
}

function computeHostIndex(speakers) {
  const list = Array.isArray(speakers) ? speakers : [];
  let idx = list.findIndex((s) => s && String(s.role || "").trim() === "진행자");
  if (idx < 0) idx = list.findIndex((s) => s && String(s.role || "").trim() === "공동 진행자");
  return idx < 0 ? 0 : idx;
}

function userSpeakers() {
  return state.cast.speakers.slice(0, state.cast.count);
}

function saveCast() {
  writeStorage(STORAGE_KEYS.cast, { count: state.cast.count, speakers: state.cast.speakers });
}

/* ===== 상태 복원 ===== */
function restoreState() {
  const conn = readStorage(STORAGE_KEYS.conn);
  if (conn && typeof conn === "object") {
    state.conn.gasUrl = typeof conn.gasUrl === "string" ? conn.gasUrl.trim() : "";
    state.conn.pin = typeof conn.pin === "string" ? conn.pin : "";
  }
  const cast = readStorage(STORAGE_KEYS.cast);
  if (cast && typeof cast === "object") {
    const count = toInt(cast.count, DEFAULT_COUNT);
    state.cast.count = [2, 3, 4].includes(count) ? count : DEFAULT_COUNT;
    const list = Array.isArray(cast.speakers) ? cast.speakers : [];
    state.cast.speakers = DEFAULT_CAST.map((fb, i) => normalizeSpeaker(list[i], fb));
  }
  try {
    const topic = localStorage.getItem(STORAGE_KEYS.topic);
    if (typeof topic === "string" && dom.inputTopic) dom.inputTopic.value = topic.slice(0, TOPIC_MAX);
  } catch { /* noop */ }
}

/* ===== 스트립 ===== */
function buildStrip(speaker, index, mode) {
  const strip = el("div", "strip");
  strip.dataset.index = String(index);
  strip.style.setProperty("--ch-color", `var(--ch-${index})`);
  if (mode === "locked") strip.classList.add("is-locked");

  const head = el("div", "strip-head");
  head.append(el("span", "strip-ch", `CH ${index + 1}`), el("span", "strip-lamp"));

  const nameLabel = el("label", "field");
  const nameInput = el("input", "strip-name");
  nameInput.type = "text";
  nameInput.maxLength = 20;
  nameInput.value = speaker.name;
  nameInput.autocomplete = "off";
  nameInput.spellcheck = false;
  nameLabel.append(el("span", "field-label", "이름"), nameInput);

  const roleLabel = el("label", "field");
  const roleSelect = el("select", "strip-role");
  const roles = ROLES.slice();
  if (speaker.role && !roles.includes(speaker.role)) roles.push(speaker.role);
  if (!speaker.role) {
    const empty = el("option", "", "—");
    empty.value = "";
    roleSelect.append(empty);
  }
  for (const r of roles) {
    const opt = el("option", "", r);
    opt.value = r;
    roleSelect.append(opt);
  }
  roleSelect.value = speaker.role || "";
  roleLabel.append(el("span", "field-label", "역할"), roleSelect);

  const personaLabel = el("label", "field");
  const persona = el("textarea", "strip-persona");
  persona.rows = 2;
  persona.maxLength = 200;
  persona.value = speaker.persona;
  personaLabel.append(el("span", "field-label", "캐릭터"), persona);

  const levelField = el("div", "field");
  const seg = el("div", "seg strip-level");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", `CH ${index + 1} 수준`);
  for (const lv of LEVELS) {
    const b = el("button", "", LEVEL_LABELS[lv]);
    b.type = "button";
    b.dataset.level = lv;
    const active = speaker.level === lv;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
    seg.append(b);
  }
  levelField.append(el("span", "field-label", "수준"), seg, el("span", "strip-model", levelModelLabel(speaker.level)));

  const voiceLabel = el("label", "field");
  const voiceSelect = el("select", "strip-voice");
  for (const v of VOICES) {
    const opt = el("option", "", VOICE_LABELS[v]);
    opt.value = v;
    voiceSelect.append(opt);
  }
  voiceSelect.value = VOICES.includes(speaker.voice) ? speaker.voice : "M1";
  voiceLabel.append(el("span", "field-label", "보이스"), voiceSelect);

  const meter = el("div", "strip-meter");
  const fill = el("div", "strip-meter-fill");
  fill.style.setProperty("--level", "0");
  meter.append(fill);

  strip.append(head, nameLabel, roleLabel, personaLabel, levelField, voiceLabel, meter);

  // 잠금 처리
  const lockAll = mode === "locked";
  const voiceOnly = mode === "voice";
  nameInput.disabled = lockAll || voiceOnly;
  roleSelect.disabled = lockAll || voiceOnly;
  persona.disabled = lockAll || voiceOnly;
  for (const b of seg.querySelectorAll("button")) b.disabled = lockAll || voiceOnly;
  voiceSelect.disabled = lockAll;

  return { strip, fill };
}

function renderStrips(speakers, mode, source) {
  state.stripMode = mode;
  state.stripSource = source;
  const frag = document.createDocumentFragment();
  state.stripEls = [];
  state.stripFills = [];
  state.stripLevels = [];
  speakers.forEach((sp, i) => {
    const { strip, fill } = buildStrip(sp, i, mode);
    state.stripEls.push(strip);
    state.stripFills.push(fill);
    state.stripLevels.push(0);
    frag.append(strip);
  });
  dom.channelStrips.replaceChildren(frag);
}

function refreshStrips() {
  const run = state.run;
  if (run && run.program) {
    renderStrips(run.program.speakers, "locked", run.program.uid);
  } else if (run || state.starting) {
    renderStrips(userSpeakers(), "locked", "user");
  } else if (state.mode === "replay" && state.program) {
    renderStrips(state.program.speakers, "voice", state.program.uid);
  } else {
    renderStrips(userSpeakers(), "edit", "user");
  }
}

function stripEl(index) {
  return state.stripEls[index] || null;
}

function clearStripThinking() {
  for (const s of state.stripEls) s.classList.remove("is-thinking");
}

function renderSeg() {
  if (!dom.segSpeakers) return;
  for (const b of dom.segSpeakers.querySelectorAll("button[data-count]")) {
    const active = toInt(b.dataset.count, 0) === state.cast.count;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
  }
}

function onStripInput(e) {
  if (state.stripMode !== "edit") return;
  const target = e.target;
  const strip = target.closest(".strip");
  if (!strip) return;
  const idx = toInt(strip.dataset.index, -1);
  const sp = state.cast.speakers[idx];
  if (!sp) return;
  if (target.classList.contains("strip-name")) sp.name = target.value.slice(0, 20);
  else if (target.classList.contains("strip-persona")) sp.persona = target.value.slice(0, 200);
  else return;
  saveCast();
}

function onStripChange(e) {
  const target = e.target;
  const strip = target.closest(".strip");
  if (!strip) return;
  const idx = toInt(strip.dataset.index, -1);

  if (state.stripMode === "voice") {
    // 다시 듣기: 보이스만 변경 가능
    if (!target.classList.contains("strip-voice")) return;
    const program = state.program;
    if (!program || !program.speakers[idx] || !VOICES.includes(target.value)) return;
    program.speakers[idx].voice = target.value;
    addLog("info", `${program.speakers[idx].name} 보이스를 ${VOICE_LABELS[target.value]}(으)로 변경했습니다.`);
    return;
  }
  if (state.stripMode !== "edit") return;
  const sp = state.cast.speakers[idx];
  if (!sp) return;
  if (target.classList.contains("strip-role")) sp.role = String(target.value).slice(0, 20);
  else if (target.classList.contains("strip-voice") && VOICES.includes(target.value)) sp.voice = target.value;
  else return;
  saveCast();
}

function onStripClick(e) {
  const btn = e.target.closest("button[data-level]");
  if (!btn || state.stripMode !== "edit") return;
  const strip = btn.closest(".strip");
  if (!strip) return;
  const idx = toInt(strip.dataset.index, -1);
  const sp = state.cast.speakers[idx];
  const level = btn.dataset.level;
  if (!sp || !LEVELS.includes(level)) return;
  sp.level = level;
  for (const b of strip.querySelectorAll("button[data-level]")) {
    const active = b.dataset.level === level;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-pressed", String(active));
  }
  const label = strip.querySelector(".strip-model");
  if (label) label.textContent = levelModelLabel(level);
  saveCast();
}

function refreshStripModelLabels() {
  for (const strip of state.stripEls) {
    const active = strip.querySelector("button[data-level].is-active");
    const label = strip.querySelector(".strip-model");
    if (active && label) label.textContent = levelModelLabel(active.dataset.level);
  }
}

/* ===== 헤더 표시 ===== */
function tickClock() {
  if (!dom.clock) return;
  const d = new Date();
  dom.clock.textContent = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  try {
    dom.clock.dateTime = d.toISOString();
  } catch { /* noop */ }
}

function setTokenMeter(t) {
  const src = t && typeof t === "object" ? t : {};
  const inT = toNumber(src.inputTokens, 0);
  const outT = toNumber(src.outputTokens, 0);
  const cr = toNumber(src.cacheReadTokens, 0);
  const cw = toNumber(src.cacheWriteTokens, 0);
  if (dom.tokenIn) dom.tokenIn.textContent = formatNumber(inT);
  if (dom.tokenOut) dom.tokenOut.textContent = formatNumber(outT);
  if (dom.tokenCache) {
    dom.tokenCache.textContent = formatNumber(cr);
    dom.tokenCache.title = `캐시 읽기 ${formatNumber(cr)} · 캐시 쓰기 ${formatNumber(cw)}`;
  }
}

function setConnected(ok) {
  state.connected = !!ok;
  if (dom.btnConnect) {
    dom.btnConnect.classList.toggle("is-connected", !!ok);
    dom.btnConnect.title = ok ? "GAS 연결됨 — 접속 설정 열기" : "GAS 접속 설정";
  }
}

function renderModeBadge() {
  const m = state.mode;
  if (!dom.programMode) return;
  dom.programMode.textContent = m === "live" ? "LIVE" : m === "replay" ? "REPLAY" : "STANDBY";
  dom.programMode.classList.toggle("is-live", m === "live");
  dom.programMode.classList.toggle("is-replay", m === "replay");
}

function renderLamps() {
  const live = !!state.run && audio && audio.state !== "paused";
  if (dom.onairLamp) dom.onairLamp.classList.toggle("is-live", live);
}

function setAdLamp(on) {
  if (dom.adLamp) dom.adLamp.classList.toggle("is-live", !!on);
}

function renderStatus() {
  let text;
  if (state.exporting) text = state.exportStatus || "WAV 내보내는 중…";
  else if (state.run) {
    text = state.run.statusText || "진행 중";
    if (audio && audio.state === "paused") text = `일시정지 · ${text}`;
  } else if (state.starting) text = "준비 중…";
  else text = state.idleStatus || "대기";
  if (dom.transportStatus) dom.transportStatus.textContent = text;
}

function updateTransport() {
  const run = state.run;
  const paused = !!audio && audio.state === "paused";
  const busy = state.starting || state.exporting;
  const program = state.program;
  const canReplay = !run && !busy && state.mode === "replay" && !!program && program.entries.length > 0;
  dom.btnPlay.disabled = !((run && paused) || canReplay);
  dom.btnPause.disabled = !(run && run.program && !paused);
  dom.btnStop.disabled = !run;
  dom.btnExport.disabled = !!run || busy || !program || program.entries.length === 0;
}

function applyInputLocks() {
  const busy = !!state.run || state.starting || state.exporting;
  if (dom.inputTopic) dom.inputTopic.disabled = busy;
  if (dom.btnOnAir) dom.btnOnAir.disabled = busy;
  if (dom.segSpeakers) {
    for (const b of dom.segSpeakers.querySelectorAll("button[data-count]")) b.disabled = busy;
  }
  if (dom.briefForm) dom.briefForm.setAttribute("aria-busy", String(busy));
}

function updateAll() {
  renderModeBadge();
  renderLamps();
  updateTransport();
  applyInputLocks();
  renderStatus();
}

function setTurnCounter(current, total) {
  if (dom.turnCounter) dom.turnCounter.textContent = `${Math.max(0, current)} / ${Math.max(0, total)}`;
}

/* ===== 프로그램 영역 ===== */
function setProgramHeader(title, topic) {
  if (dom.programTitle) dom.programTitle.textContent = title || "제목 없음";
  if (dom.programTopic) dom.programTopic.textContent = topic || "";
}

function renderOutline(outline) {
  const frag = document.createDocumentFragment();
  (Array.isArray(outline) ? outline : []).forEach((item, i) => {
    const li = el("li", "outline-item", typeof item === "string" ? item : String(item ?? ""));
    li.dataset.index = String(i);
    frag.append(li);
  });
  dom.outlineList.replaceChildren(frag);
}

function setCurrentBeat(index) {
  const items = dom.outlineList.querySelectorAll(".outline-item");
  items.forEach((li, i) => {
    const cur = i === index;
    li.classList.toggle("is-current", cur);
    if (cur) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  });
}

function clearProgramView() {
  dom.transcript.replaceChildren();
  dom.outlineList.replaceChildren();
  setTurnCounter(0, 0);
  state.autoFollow = true;
  setAdLamp(false);
}

function computeBeat(talkIndex, totalTalk, outlineLen) {
  if (outlineLen <= 0) return -1;
  if (talkIndex <= 0) return 0;
  if (talkIndex >= totalTalk - 3) return outlineLen - 1;
  const span = Math.max(1, totalTalk - 4);
  return clamp(Math.floor(((talkIndex - 1) / span) * outlineLen), 0, outlineLen - 1);
}

function assignBeats(lines, outlineLen) {
  const totalTalk = lines.filter((l) => l.kind === "talk").length;
  let talk = 0;
  let last = outlineLen > 0 ? 0 : -1;
  return lines.map((l) => {
    if (l.kind === "talk") {
      last = computeBeat(talk, totalTalk, outlineLen);
      talk += 1;
    }
    return last;
  });
}

/* ===== 회차/줄 모델 ===== */
function normalizeEpisode(raw) {
  const ep = raw && typeof raw === "object" ? raw : {};
  const speakers = normalizeEpisodeSpeakers(ep.speakers);
  const hostIdx = toInt(ep.hostIndex, computeHostIndex(speakers));
  return {
    id: typeof ep.id === "string" ? ep.id : String(ep.id ?? ""),
    createdAt: ep.createdAt || "",
    status: typeof ep.status === "string" ? ep.status : "",
    title: typeof ep.title === "string" && ep.title.trim() ? ep.title : "제목 없음",
    topic: typeof ep.topic === "string" ? ep.topic : "",
    language: typeof ep.language === "string" && ep.language ? ep.language : state.settings.language,
    tone: typeof ep.tone === "string" ? ep.tone : "",
    targetTurns: toInt(ep.targetTurns, state.settings.targetTurns),
    plannedLines: toInt(ep.plannedLines, 0),
    hostIndex: hostIdx >= 0 && hostIdx < speakers.length ? hostIdx : 0,
    speakers,
    outline: Array.isArray(ep.outline) ? ep.outline.map((o) => String(o ?? "")) : [],
    research: Array.isArray(ep.research) ? ep.research.map((r) => String(r ?? "").trim()).filter(Boolean) : [],
    lineCount: toInt(ep.lineCount, 0),
    totals: ep.totals && typeof ep.totals === "object" ? ep.totals : null,
  };
}

function normalizeLine(raw, fallbackSeq) {
  const l = raw && typeof raw === "object" ? raw : {};
  const kind = ["talk", "break", "ad"].includes(l.kind) ? l.kind : "talk";
  return {
    seq: toInt(l.seq, fallbackSeq),
    kind,
    speakerIndex: toInt(l.speakerIndex, kind === "ad" ? -1 : 0),
    speakerName: typeof l.speakerName === "string" ? l.speakerName : String(l.speakerName ?? ""),
    level: typeof l.level === "string" ? l.level : "",
    model: typeof l.model === "string" ? l.model : "",
    text: typeof l.text === "string" ? l.text : String(l.text ?? ""),
    nextSpeaker: toInt(l.nextSpeaker, -1),
    voice: VOICES.includes(l.voice) ? l.voice : "",
    adSlot: typeof l.adSlot === "string" ? l.adSlot : "",
    adId: typeof l.adId === "string" ? l.adId : "",
  };
}

function createProgram(kind, episodeRaw) {
  const episode = normalizeEpisode(episodeRaw);
  return {
    uid: ++programCounter,
    kind,
    episode,
    speakers: episode.speakers.map((s) => ({ ...s })),
    lang: episode.language,
    hostIndex: episode.hostIndex,
    plannedLines: episode.plannedLines,
    entries: [],
    bySeq: new Map(),
  };
}

function resolveVoice(program, line) {
  if (VOICES.includes(line.voice)) return line.voice;
  const sp = program.speakers;
  const idx = line.speakerIndex;
  if (idx >= 0 && sp[idx] && VOICES.includes(sp[idx].voice)) return sp[idx].voice;
  const host = sp[program.hostIndex];
  if (host && VOICES.includes(host.voice)) return host.voice;
  return sp[0] && VOICES.includes(sp[0].voice) ? sp[0].voice : "M1";
}

function channelFor(program, line) {
  const idx = line.speakerIndex;
  return Number.isInteger(idx) && idx >= 0 && idx < program.speakers.length ? idx : -1;
}

function colorVarFor(line) {
  if (line.kind === "ad") return "var(--ch-ad)";
  const idx = line.speakerIndex;
  return idx >= 0 && idx <= 3 ? `var(--ch-${idx})` : "var(--ch-ad)";
}

function fillLineText(p, text) {
  p.replaceChildren();
  const src = String(text || "");
  const re = /<(laugh|sigh|breath)>/gi;
  let last = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) p.append(document.createTextNode(src.slice(last, m.index)));
    p.append(el("span", "tag-expr", EXPR_LABELS[m[1].toLowerCase()] || m[1]));
    last = re.lastIndex;
  }
  if (last < src.length) p.append(document.createTextNode(src.slice(last)));
}

function lineModelText(line) {
  if (line.kind === "ad" && !line.model) return line.speakerIndex < 0 ? "광고 원고" : "진행자 낭독";
  return modelLabelFor(line.model) || (line.level ? levelModelLabel(line.level) : "");
}

function createLineElement(program, line) {
  const div = el("div", "line");
  if (line.kind === "ad") div.classList.add("is-ad");
  if (line.kind === "break") div.classList.add("is-break");
  div.dataset.seq = String(line.seq);
  div.dataset.speaker = String(line.speakerIndex);
  div.style.setProperty("--ch-color", colorVarFor(line));

  const meta = el("div", "line-meta");
  meta.append(el("span", "line-seq", `#${pad2(line.seq + 1)}`));
  let name = line.speakerName;
  if (!name && line.speakerIndex >= 0 && program.speakers[line.speakerIndex]) name = program.speakers[line.speakerIndex].name;
  meta.append(el("span", "line-speaker", name || (line.kind === "ad" ? "광고" : "—")));
  const modelText = lineModelText(line);
  if (modelText) meta.append(el("span", "line-model", modelText));
  if (line.kind === "ad") meta.append(el("span", "line-badge", "광고"));
  else if (line.kind === "break") meta.append(el("span", "line-badge", "BREAK"));

  const p = el("p", "line-text");
  fillLineText(p, line.text);
  div.append(meta, p);
  return div;
}

const ENTRY_STATUS_CLASSES = ["is-pending", "is-ready", "is-playing", "is-done", "is-error"];

function setEntryStatus(entry, status) {
  entry.status = status;
  if (!entry.el) return;
  entry.el.classList.remove(...ENTRY_STATUS_CLASSES);
  if (status && status !== "idle") entry.el.classList.add(`is-${status}`);
}

function appendEntry(program, line) {
  const node = createLineElement(program, line);
  const entry = {
    seq: line.seq,
    line,
    el: node,
    status: "idle",
    audio: null,
    sampleRate: 0,
    duration: 0,
    voiceUsed: "",
    synthPromise: null,
    synthVoice: "",
    runToken: 0,
    beat: -1,
  };
  program.entries.push(entry);
  program.bySeq.set(line.seq, entry);
  dom.transcript.append(node);
  return entry;
}

/* ===== 자동 스크롤 ===== */
function playingElement() {
  return dom.transcript.querySelector(".line.is-playing");
}

function isElementVisibleIn(container, node) {
  if (!node) return false;
  const c = container.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  return r.bottom > c.top && r.top < c.bottom;
}

function onTranscriptScroll() {
  if (performance.now() < state.programmaticScrollUntil) return;
  const t = dom.transcript;
  const nearBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
  // 사용자가 위로 스크롤하면 추적을 멈추고, 다시 재생 줄/바닥으로 돌아오면 재개
  state.autoFollow = nearBottom || isElementVisibleIn(t, playingElement());
}

function scrollToNode(node) {
  if (!state.autoFollow || !node) return;
  // 대본 박스 안에서만 스크롤한다 (scrollIntoView는 페이지 전체까지 움직여 헤더·램프가 화면 밖으로 밀려난다)
  const t = dom.transcript;
  if (!t || !t.contains(node)) return;
  const pad = 8;
  const c = t.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  let delta = 0;
  if (r.top < c.top + pad || r.height > c.height - 2 * pad) delta = r.top - c.top - pad; // 위로 벗어남 / 박스보다 큰 줄 → 줄 머리에 맞춤
  else if (r.bottom > c.bottom - pad) delta = r.bottom - c.bottom + pad; // 아래로 벗어남
  if (Math.abs(delta) < 1) return;
  state.programmaticScrollUntil = performance.now() + 900;
  const top = t.scrollTop + delta;
  if (typeof t.scrollTo === "function") {
    t.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  } else {
    t.scrollTop = top;
  }
}

function followNewest(node) {
  if (!playingElement()) scrollToNode(node);
}

/* ===== TTS ===== */
function startPreload() {
  if (!tts) return null;
  if (state.tts.initPromise) return state.tts.initPromise;
  state.tts.failed = false;
  if (!state.tts.ready && dom.engineStatus) dom.engineStatus.textContent = "음성 모델 준비 중…";
  let p;
  try {
    p = Promise.resolve(tts.init({ backend: "auto" }));
  } catch (err) {
    p = Promise.reject(err);
  }
  state.tts.initPromise = p;
  p.then(
    (info) => onTTSReady(info),
    (err) => {
      state.tts.failed = true;
      state.tts.initPromise = null;
      if (dom.engineStatus) dom.engineStatus.textContent = "음성 엔진 오류";
      if (dom.engineBadge) dom.engineBadge.textContent = "—";
      reportError(err, "음성 엔진 초기화 실패");
    },
  );
  return p;
}

async function ensureTTSReady() {
  if (!tts) throw new Error("이 브라우저에서는 음성 엔진을 사용할 수 없습니다.");
  const p = startPreload();
  if (!p) throw new Error("음성 엔진을 초기화할 수 없습니다.");
  await p;
}

function onTTSReady(info) {
  const backend = info && info.backend ? info.backend : tts && tts.backend;
  const sr = (info && info.sampleRate) || (tts && tts.sampleRate) || 44100;
  if (state.tts.ready && state.tts.backend === backend) return;
  state.tts.ready = true;
  state.tts.backend = backend || "";
  if (dom.engineBadge) dom.engineBadge.textContent = backend === "webgpu" ? "WebGPU" : backend === "wasm" ? "WASM" : "—";
  if (dom.engineStatus) dom.engineStatus.textContent = `준비됨 · ${(sr / 1000).toFixed(1)}kHz`;
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = "100%";
  addLog("info", `음성 엔진 준비 완료 (${backend === "webgpu" ? "WebGPU" : "WASM"})`);
}

function onTTSProgress(e) {
  if (state.tts.ready) return; // 준비 후 보이스 지연 로딩 진행률은 표시하지 않음
  const d = e.detail || {};
  let pct = toNumber(d.percent, NaN);
  if (!Number.isFinite(pct)) {
    const total = toNumber(d.overallTotal, 0);
    pct = total > 0 ? (toNumber(d.overallLoaded, 0) / total) * 100 : 0;
  }
  pct = clamp(pct, 0, 100);
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = `${pct.toFixed(1)}%`;
  if (dom.engineProgress) dom.engineProgress.setAttribute("aria-valuenow", String(Math.round(pct)));
  if (dom.engineStatus) {
    dom.engineStatus.textContent = d.stage === "compile"
      ? "모델 준비 중…"
      : `모델 다운로드 ${Math.floor(pct)}%`;
  }
}

function cancelTTSPending() {
  try {
    if (tts) tts.cancelPending();
  } catch { /* noop */ }
}

// 줄 오디오 확보: 같은 보이스로 합성된 결과가 있으면 재사용
function ensureAudio(program, entry) {
  const voice = resolveVoice(program, entry.line);
  if (entry.audio && entry.voiceUsed === voice) {
    return Promise.resolve({ audio: entry.audio, sampleRate: entry.sampleRate, duration: entry.duration });
  }
  if (entry.synthPromise && entry.synthVoice === voice) return entry.synthPromise;
  const text = entry.line.text;
  const lang = program.lang || state.settings.language;
  const p = (async () => {
    await ensureTTSReady();
    const res = await tts.synthesize(text, {
      voice,
      lang,
      speed: state.settings.ttsSpeed,
      steps: state.settings.ttsSteps,
    });
    if (!res || !(res.audio instanceof Float32Array) || res.audio.length === 0) {
      throw new Error("합성 결과가 비어 있습니다.");
    }
    const sampleRate = toNumber(res.sampleRate, 44100) || 44100;
    const duration = toNumber(res.duration, res.audio.length / sampleRate);
    entry.audio = res.audio;
    entry.sampleRate = sampleRate;
    entry.duration = duration;
    entry.voiceUsed = voice;
    return { audio: res.audio, sampleRate, duration };
  })();
  entry.synthPromise = p;
  entry.synthVoice = voice;
  const clear = () => {
    if (entry.synthPromise === p) entry.synthPromise = null;
  };
  p.then(clear, clear);
  return p;
}

function hasFreshAudio(program, entry) {
  return !!entry.audio && entry.voiceUsed === resolveVoice(program, entry.line);
}

/* ===== 실행(run) 관리 ===== */
function createRun(kind) {
  return {
    token: ++runCounter,
    kind,
    program: null,
    episodeId: "",
    aborted: false,
    chain: Promise.resolve(),
    placeholder: null,
    finishSent: false,
    generationDone: false,
    synthErrors: 0,
    statusText: "",
    lastEnqueueAt: 0,
    lastDrainAt: 0,
  };
}

function isRunActive(run) {
  return !!run && !run.aborted && state.run === run;
}

function showPlaceholder(run, speakerIndex, seq, label = "") {
  clearPlaceholder(run);
  const program = run.program;
  const sp = program && speakerIndex >= 0 ? program.speakers[speakerIndex] : null;
  const div = el("div", "line is-thinking");
  div.dataset.speaker = String(sp ? speakerIndex : -1);
  if (Number.isInteger(seq)) div.dataset.seq = String(seq);
  div.style.setProperty("--ch-color", sp ? `var(--ch-${speakerIndex})` : "var(--ch-ad)");
  if (!sp) div.classList.add("is-ad");
  const meta = el("div", "line-meta");
  if (Number.isInteger(seq)) meta.append(el("span", "line-seq", `#${pad2(seq + 1)}`));
  meta.append(el("span", "line-speaker", sp ? sp.name : "광고"));
  const p = el("p", "line-text", label || (sp ? `${sp.name} · 생각 중` : "광고 준비 중"));
  div.append(meta, p);
  dom.transcript.append(div);
  run.placeholder = div;
  if (sp && state.stripSource === program.uid) {
    const s = stripEl(speakerIndex);
    if (s) s.classList.add("is-thinking");
  }
  followNewest(div);
}

function clearPlaceholder(run) {
  if (run && run.placeholder) {
    run.placeholder.remove();
    run.placeholder = null;
  }
  clearStripThinking();
}

function audioLooksIdle() {
  const pc = audio.pendingCount;
  const bs = audio.bufferedSeconds;
  return (typeof pc !== "number" || pc <= 0) && (typeof bs !== "number" || bs <= 0.05);
}

// 이벤트 누락 대비: 오디오가 완전히 비었는데 '재생 대기'로 남은 줄 정리
function reconcileIdle(run) {
  if (!run.program || run.lastEnqueueAt === 0) return;
  if (audio.state === "paused" || !audioLooksIdle()) return;
  if (performance.now() - run.lastEnqueueAt < 1500) return;
  let changed = false;
  for (const e of run.program.entries) {
    if (e.runToken === run.token && e.status === "ready") {
      setEntryStatus(e, "done");
      changed = true;
    }
  }
  if (changed) syncPlayingIndicators();
}

async function waitForBufferRoom(run) {
  while (isRunActive(run)) {
    const program = run.program;
    let unplayed = 0;
    let pendingSec = 0;
    for (const e of program.entries) {
      if (e.runToken !== run.token) continue;
      if (e.status === "pending") {
        unplayed += 1;
        pendingSec += estimateSeconds(e.line.text, program.lang);
      } else if (e.status === "ready") {
        unplayed += 1;
      }
    }
    const buffered = toNumber(audio.bufferedSeconds, 0);
    if (buffered + pendingSec <= BUFFER_LIMIT_SEC && unplayed < MAX_UNPLAYED_LINES) return true;
    reconcileIdle(run);
    await sleep(BACKPRESSURE_POLL_MS);
  }
  return false;
}

function scheduleEntry(run, entry) {
  const program = run.program;
  entry.runToken = run.token;
  if (!hasSpeakableText(entry)) {
    setEntryStatus(entry, "done");
    return;
  }
  setEntryStatus(entry, "pending");
  // 합성 요청은 즉시 큐에 넣고(FIFO), 예약은 체인으로 줄 순서를 보장
  const settled = ensureAudio(program, entry).then(
    (r) => ({ ok: true, r }),
    (err) => ({ ok: false, err }),
  );
  run.chain = run.chain
    .then(async () => {
      const res = await settled;
      if (!isRunActive(run)) {
        if (entry.status === "pending") setEntryStatus(entry, "idle");
        return;
      }
      if (!res.ok) {
        if (isCancelled(res.err)) {
          setEntryStatus(entry, "idle");
          return;
        }
        setEntryStatus(entry, "error");
        run.synthErrors += 1;
        addLog("error", `#${pad2(entry.seq + 1)} 음성 합성 실패: ${describeError(res.err)}`);
        if (run.synthErrors >= 3) {
          showToast("음성 합성이 연속으로 실패해 진행을 중단합니다. 접속 다이얼로그에서 모델 캐시를 삭제한 뒤 다시 시도해 보세요.", "error");
          stopRun();
        }
        return;
      }
      run.synthErrors = 0;
      try {
        audio.enqueue({
          id: `${program.uid}-${entry.seq}-${run.token}`,
          speakerIndex: channelFor(program, entry.line),
          audio: res.r.audio,
          sampleRate: res.r.sampleRate,
          meta: { programUid: program.uid, runToken: run.token, seq: entry.seq, kind: entry.line.kind },
        });
        run.lastEnqueueAt = performance.now();
        setEntryStatus(entry, "ready");
      } catch (err) {
        setEntryStatus(entry, "error");
        addLog("error", `#${pad2(entry.seq + 1)} 재생 예약 실패: ${describeError(err)}`);
      }
    })
    .catch((err) => addLog("error", `재생 파이프라인 오류: ${describeError(err)}`));
}

async function waitForPlaybackEnd(run) {
  try {
    await run.chain;
  } catch { /* 체인 내부에서 처리됨 */ }
  let idleSince = 0;
  while (isRunActive(run)) {
    const mine = run.program ? run.program.entries.filter((e) => e.runToken === run.token) : [];
    const pending = mine.some((e) => e.status === "pending");
    const outstanding = mine.filter((e) => e.status === "ready" || e.status === "playing");
    if (!pending && outstanding.length === 0) return true;
    if (!pending && run.lastDrainAt > run.lastEnqueueAt && audio.state !== "paused") {
      outstanding.forEach((e) => setEntryStatus(e, "done"));
      syncPlayingIndicators();
      return true;
    }
    if (!pending && audio.state !== "paused" && audioLooksIdle()) {
      if (!idleSince) idleSince = performance.now();
      const maxDur = outstanding.reduce((m, e) => Math.max(m, e.duration || 0), 0);
      if (audio.state === "idle" || performance.now() - idleSince > (maxDur + 1.5) * 1000) {
        outstanding.forEach((e) => setEntryStatus(e, "done"));
        syncPlayingIndicators();
        return true;
      }
    } else {
      idleSince = 0;
    }
    await sleep(250);
  }
  return false;
}

function finishEpisode(run, status) {
  if (!run || run.kind !== "live" || !run.episodeId || run.finishSent) return Promise.resolve();
  run.finishSent = true;
  return gas.finish(run.episodeId, status).then(
    () => addLog("info", `회차 상태를 '${STATUS_LABELS[status] || status}'(으)로 저장했습니다.`),
    (err) => addLog("warn", `회차 종료 기록 실패: ${describeError(err)}`),
  );
}

function endRun(run) {
  if (!run || state.run !== run) return;
  state.run = null;
  clearPlaceholder(run);
  setAdLamp(false);
  if (run.kind === "live" || run.kind === "reuse") state.mode = "standby";
  refreshStrips();
  syncPlayingIndicators();
  updateAll();
  if (state.library.stale && !dom.paneLibrary.hidden) loadLibrary();
}

function stopRun() {
  const run = state.run;
  if (!run) return;
  run.aborted = true;
  cancelTTSPending();
  try {
    audio.stop();
  } catch (err) {
    addLog("warn", `오디오 정지 중 오류: ${describeError(err)}`);
  }
  clearPlaceholder(run);
  if (run.program) {
    for (const e of run.program.entries) {
      if (e.runToken === run.token && ["pending", "ready", "playing"].includes(e.status)) setEntryStatus(e, "idle");
    }
  }
  setAdLamp(false);
  if (run.kind === "live" && run.episodeId) {
    // 생성이 끝난 뒤의 정지는 회차를 '완료'로 유지
    finishEpisode(run, run.generationDone ? "complete" : "stopped");
    state.library.stale = true;
  }
  state.idleStatus = run.kind === "replay" ? "다시 듣기 정지됨" : "방송 정지됨";
  addLog("info", run.kind === "replay" ? "다시 듣기를 정지했습니다." : "방송을 정지했습니다.");
  endRun(run);
}

function syncPlayingIndicators() {
  const program = state.program;
  const speaking = new Set();
  let adLive = false;
  if (program) {
    for (const e of program.entries) {
      if (e.status !== "playing") continue;
      if (e.line.kind === "ad") adLive = true;
      const idx = channelFor(program, e.line);
      if (idx >= 0) speaking.add(idx);
    }
  }
  const stripsShowProgram = program && state.stripSource === program.uid;
  state.stripEls.forEach((s, i) => s.classList.toggle("is-speaking", !!stripsShowProgram && speaking.has(i)));
  setAdLamp(adLive && !!state.run);
}

/* ===== 오디오 엔진 이벤트 ===== */
function entryFromEvent(ev) {
  const d = (ev && ev.detail) || {};
  const meta = d.meta || {};
  const program = state.program;
  if (!program || meta.programUid !== program.uid) return null;
  return program.bySeq.get(meta.seq) || null;
}

function onLineStart(ev) {
  const entry = entryFromEvent(ev);
  if (!entry) return;
  if (entry.status !== "error") setEntryStatus(entry, "playing");
  const program = state.program;
  if (program.kind === "replay") {
    const pos = program.entries.indexOf(entry);
    setTurnCounter(pos + 1, program.entries.length);
    if (entry.beat >= 0) setCurrentBeat(entry.beat);
  }
  syncPlayingIndicators();
  renderLamps();
  scrollToNode(entry.el);
}

function onLineEnd(ev) {
  const entry = entryFromEvent(ev);
  if (!entry) return;
  if (entry.status === "playing" || entry.status === "ready") setEntryStatus(entry, "done");
  syncPlayingIndicators();
}

function onDrain() {
  if (state.run) state.run.lastDrainAt = performance.now();
  syncPlayingIndicators();
}

function onAudioStateChange() {
  renderLamps();
  updateTransport();
  renderStatus();
}

/* ===== VU / 버퍼 미터 ===== */
function vuLoop(now) {
  try {
    if (audio) {
      const levels = audio.getLevels();
      const ch = levels && Array.isArray(levels.channels) ? levels.channels : [];
      const fills = state.stripFills;
      for (let i = 0; i < fills.length; i++) {
        const v = clamp(toNumber(ch[i], 0), 0, 1);
        if (Math.abs(v - (state.stripLevels[i] || 0)) > 0.01 || (v === 0 && state.stripLevels[i] !== 0)) {
          fills[i].style.setProperty("--level", v.toFixed(3));
          state.stripLevels[i] = v;
        }
      }
      if (!state.lastBufferPaint || now - state.lastBufferPaint > 200) {
        state.lastBufferPaint = now;
        const buffered = toNumber(audio.bufferedSeconds, 0);
        if (dom.bufferMeterFill) dom.bufferMeterFill.style.width = `${clamp((buffered / BUFFER_LIMIT_SEC) * 100, 0, 100).toFixed(1)}%`;
        if (dom.bufferMeter) dom.bufferMeter.title = `버퍼 ${buffered.toFixed(1)}초`;
      }
    }
  } catch { /* 시각화 오류는 무시 */ }
  requestAnimationFrame(vuLoop);
}

/* ===== 제작(ON AIR) ===== */
function collectBriefSpeakers() {
  const list = userSpeakers().map((s) => ({
    name: String(s.name || "").trim().slice(0, 20),
    role: String(s.role || "").trim().slice(0, 20),
    persona: String(s.persona || "").trim().slice(0, 200),
    level: LEVELS.includes(s.level) ? s.level : "mid",
    voice: VOICES.includes(s.voice) ? s.voice : "M1",
  }));
  for (let i = 0; i < list.length; i++) {
    if (!list[i].name) {
      setHint(`CH ${i + 1}의 이름을 입력하세요.`, true);
      showToast(`CH ${i + 1}의 이름을 입력하세요.`, "warn");
      const input = stripEl(i) && stripEl(i).querySelector(".strip-name");
      if (input && !input.disabled) input.focus();
      return null;
    }
  }
  return list;
}

async function startProduction() {
  if (state.run || state.starting || state.exporting) return;
  const topic = String(dom.inputTopic.value || "").trim();
  if (!topic) {
    setHint("방송 주제를 입력하세요.", true);
    showToast("방송 주제를 입력하세요.", "warn");
    dom.inputTopic.focus();
    return;
  }
  if (topic.length > TOPIC_MAX) {
    setHint(`주제는 ${TOPIC_MAX}자 이내로 입력하세요.`, true);
    return;
  }
  if (!gas.isConfigured) {
    setHint("GAS 접속 정보(PIN)가 필요합니다.", true);
    showToast("먼저 GAS 접속 정보를 입력하세요.", "warn");
    openConnectDialog();
    return;
  }
  // 다시 듣기 화면이었다면 출연진 편집 상태로 돌아온 뒤 시작
  if (state.mode === "replay") state.mode = "standby";
  const speakers = collectBriefSpeakers();
  if (!speakers) return;

  state.starting = true;
  updateAll();
  try {
    await audio.unlock();
  } catch (err) {
    state.starting = false;
    updateAll();
    reportError(err, "오디오를 시작할 수 없습니다");
    return;
  }
  startPreload();

  const run = createRun("live");
  run.statusText = "회차 기획 중…";
  state.run = run;
  state.starting = false;
  state.mode = "live";
  state.program = null;

  try {
    audio.reset();
    audio.setupChannels(speakers.length);
    audio.setOverlap(state.settings.overlapMs);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }

  setTokenMeter(null);
  clearProgramView();
  setProgramHeader("회차 기획 중…", topic);
  refreshStrips();
  const host = stripEl(computeHostIndex(speakers));
  if (host) host.classList.add("is-thinking");
  setHint("방송 중입니다. 정지하려면 트랜스포트의 정지 버튼을 누르세요.");
  updateAll();
  addLog("info", `ON AIR 요청 — 주제: ${topic.slice(0, 60)}${topic.length > 60 ? "…" : ""}`);

  let data;
  try {
    data = await gas.start({ topic, speakers });
  } catch (err) {
    clearStripThinking();
    if (state.run === run) {
      state.idleStatus = "시작 실패";
      reportError(err, "방송을 시작하지 못했습니다");
      if (err instanceof GasError && err.code === "UNAUTHORIZED") openConnectDialog();
      endRun(run);
      setHint("주제와 출연진을 정한 뒤 ON AIR를 누르세요.");
    }
    return;
  }
  clearStripThinking();

  if (run.aborted) {
    // 기획 중 정지됨: 새로 만든 회차는 중단 처리
    if (data && !data.reused && data.episode && data.episode.id) {
      run.episodeId = String(data.episode.id);
      finishEpisode(run, "stopped");
    }
    return;
  }
  if (!data || !data.episode) {
    reportError(new GasError("BAD_RESPONSE", "start 응답에 회차 정보가 없습니다."), "방송을 시작하지 못했습니다");
    endRun(run);
    return;
  }

  try {
    if (data.reused === true) await runReuse(run, data);
    else await runLive(run, data);
  } catch (err) {
    reportError(err, "방송 처리 중 오류");
    if (state.run === run) {
      run.aborted = true;
      cancelTTSPending();
      try { audio.stop(); } catch { /* noop */ }
      finishEpisode(run, run.generationDone ? "complete" : "stopped");
      endRun(run);
    }
  } finally {
    setHint("주제와 출연진을 정한 뒤 ON AIR를 누르세요.");
  }
}

async function runLive(run, data) {
  const program = createProgram("live", data.episode);
  run.program = program;
  run.episodeId = program.episode.id;
  state.program = program;
  if (!program.plannedLines) program.plannedLines = program.episode.targetTurns;
  if (!run.episodeId) throw new GasError("BAD_RESPONSE", "회차 ID가 없습니다.");

  setProgramHeader(program.episode.title, program.episode.topic);
  renderOutline(program.episode.outline);
  if (program.episode.outline.length) setCurrentBeat(0);
  refreshStrips();
  setTokenMeter(data.totals || null);
  logUsage(data.usage, "기획");
  logResearch(program.episode, data.usage);
  setTurnCounter(0, program.plannedLines);
  run.statusText = "방송 중";
  state.library.stale = true;
  updateAll();
  addLog("info", `「${program.episode.title}」 방송 시작 (계획 ${program.plannedLines}줄)`);

  let failed = null;
  try {
    // 1) 첫 구간(약 3~4분 분량)을 한 번에 받아 버퍼를 넉넉히 쌓은 뒤 출발
    let start = { nextSeq: 0, expected: program.hostIndex, done: false };
    if (toNumber(state.settings.prefillSeconds, 0) > 0) {
      const pre = await runPrefill(run);
      if (!isRunActive(run)) return;
      if (pre) start = pre;
    }
    // 2) 이후는 한 줄씩 생성 (백프레셔로 재생보다 앞서 감)
    if (start.done) run.generationDone = true;
    else await liveGenerationLoop(run, start.nextSeq, start.expected);
  } catch (err) {
    failed = err;
  }
  clearPlaceholder(run);
  if (!isRunActive(run)) return;

  if (failed) {
    reportError(failed, "대사 생성이 중단되었습니다");
    run.statusText = "생성 중단 · 남은 대사 재생 중";
  } else {
    run.statusText = "마지막 대사 재생 중";
  }
  renderStatus();

  await waitForPlaybackEnd(run);
  if (!isRunActive(run)) return;
  await finishEpisode(run, run.generationDone ? "complete" : "stopped");
  if (!isRunActive(run)) return;
  state.idleStatus = run.generationDone ? "방송 완료 · WAV 내보내기 가능" : "방송 중단됨";
  if (run.generationDone) showToast("방송이 끝났습니다. WAV로 내보낼 수 있습니다.");
  addLog("info", run.generationDone ? "방송 완료" : "방송이 중단된 상태로 종료되었습니다.");
  endRun(run);
}

async function callTurnWithRetry(run, seq) {
  let attempt = 0;
  for (;;) {
    try {
      return await gas.turn(run.episodeId, seq);
    } catch (err) {
      if (!isRunActive(run)) throw err;
      if (attempt >= TURN_RETRIES || !isTransientError(err)) throw err;
      attempt += 1;
      addLog("warn", `대사 생성 재시도 (${attempt}/${TURN_RETRIES}): ${describeError(err)}`);
      await abortableSleep(1500 * attempt, run);
      if (!isRunActive(run)) throw err;
    }
  }
}

function logUsage(usage, label) {
  if (!usage || typeof usage !== "object") return;
  if (usage.fallback) {
    addLog("warn", `${label}: 서버 측 대체 모델(${usage.servedModel || "알 수 없음"})이 응답했습니다.`);
  }
}

// 기획 단계 웹 검색 결과(배경 자료) 기록
function logResearch(episode, usage) {
  const facts = episode && Array.isArray(episode.research) ? episode.research : [];
  const searches = usage && typeof usage === "object" ? toInt(usage.webSearches, 0) : 0;
  if (!facts.length) {
    if (state.settings.webSearch) addLog("info", "기획: 웹 검색 자료 없이 진행합니다.");
    return;
  }
  addLog("info", `기획: 웹 검색 ${searches || "?"}회로 배경 자료 ${facts.length}개를 모았습니다.`);
  facts.forEach((f, i) => addLog("info", `  자료 ${i + 1}. ${f}`));
}

// 첫 구간 일괄 생성(prefill) 줄들을 화면/재생 큐에 올린다
function acceptPrefillLines(run, data) {
  const program = run.program;
  const raw = Array.isArray(data.lines) ? data.lines : [];
  const beats = Array.isArray(data.beats) ? data.beats : [];
  const items = raw
    .map((l, i) => ({ line: normalizeLine(l, i), beat: toInt(beats[i], -1) }))
    .sort((a, b) => a.line.seq - b.line.seq);
  let first = null;
  let last = null;
  for (const it of items) {
    if (program.bySeq.has(it.line.seq)) {
      last = it;
      continue;
    }
    const entry = appendEntry(program, it.line);
    entry.beat = it.beat;
    if (!first) first = entry;
    last = it;
    scheduleEntry(run, entry);
  }
  if (first) followNewest(first.el); // 재생은 첫 줄부터 → 화면도 첫 줄에 맞춤
  if (last) {
    if (last.beat >= 0) setCurrentBeat(last.beat);
    setTurnCounter(last.line.seq + 1, program.plannedLines);
  }
  return last ? last.line : null;
}

/**
 * 첫 구간 일괄 생성: 방송 시작 전에 약 3~4분 분량을 한 번에 받아 둔다.
 * 반환: { nextSeq, expected, done } (그 뒤는 한 줄씩 생성) 또는 null(처음부터 한 줄씩 생성).
 */
async function runPrefill(run) {
  const program = run.program;
  const target = toNumber(state.settings.prefillSeconds, 0);
  const host = program.speakers[program.hostIndex];
  const label = `${host ? host.name : "진행자"} · 첫 구간 준비 중 (${durationLabel(target)} 분량)`;
  const t0 = performance.now();
  const tick = () => {
    if (!isRunActive(run)) return;
    run.statusText = `첫 구간 준비 중 · ${Math.round((performance.now() - t0) / 1000)}초`;
    renderStatus();
  };
  showPlaceholder(run, program.hostIndex, 0, label);
  tick();
  const timer = setInterval(tick, 1000);
  addLog("info", `첫 구간 ${durationLabel(target)} 분량을 먼저 만듭니다 (출연진 중 가장 높은 수준 모델이 한 번에 작성).`);

  let data = null;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        data = await gas.prefill(run.episodeId, 0);
        break;
      } catch (err) {
        if (!isRunActive(run)) return null;
        // 빠른 일시 오류(네트워크·비정상 응답)만 다시 시도. 서버는 멱등이라 저장된 줄은 그대로 돌려준다.
        const quickTransient = err instanceof GasError && (err.code === "NETWORK" || err.code === "BAD_RESPONSE");
        if (attempt < PREFILL_RETRIES && quickTransient) {
          addLog("warn", `첫 구간 요청 재시도: ${describeError(err)}`);
          await abortableSleep(1500, run);
          if (!isRunActive(run)) return null;
          continue;
        }
        addLog("warn", `첫 구간 일괄 생성 실패 → 한 줄씩 생성으로 진행합니다: ${describeError(err)}`);
        return null;
      }
    }
  } finally {
    clearInterval(timer);
    if (isRunActive(run)) clearPlaceholder(run);
  }
  if (!isRunActive(run)) return null;
  if (!data || typeof data !== "object") return null;

  if (data.totals) setTokenMeter(data.totals);
  logUsage(data.usage, "첫 구간");
  const planned = toInt(data.plannedLines, 0);
  if (planned > 0) program.plannedLines = planned;

  const lastLine = acceptPrefillLines(run, data);
  if (!lastLine) return null; // 받은 줄이 없으면 처음부터 한 줄씩

  const secs = Math.round((performance.now() - t0) / 1000);
  const count = Array.isArray(data.lines) ? data.lines.length : 0;
  const chunk = data.chunk && typeof data.chunk === "object" ? data.chunk : null;
  const how = chunk
    ? `${modelLabelFor(chunk.model) || levelModelLabel(chunk.level) || "최고 수준 모델"}이 한 번에 ${toInt(chunk.lines, 0)}줄${count > toInt(chunk.lines, 0) ? ` + 이어서 ${count - toInt(chunk.lines, 0)}줄` : ""}`
    : "한 줄씩 생성";
  addLog("info", `첫 구간 준비 완료: ${count}줄 · ${durationLabel(toNumber(data.seconds, 0))} 분량 (${how}, ${secs}초 소요)`);
  if (data.reason === "error" && data.error) {
    addLog("warn", `첫 구간 생성 중 오류로 여기서 멈췄습니다 — 다음 줄부터 이어서 생성합니다: ${data.error.message || data.error.code || ""}`);
  }
  run.statusText = "방송 중";
  renderStatus();
  return { nextSeq: lastLine.seq + 1, expected: toInt(data.nextSpeaker, -1), done: data.done === true };
}

async function liveGenerationLoop(run, startSeq = 0, startExpected = null) {
  const program = run.program;
  let seq = Math.max(0, toInt(startSeq, 0));
  let expected = Number.isInteger(startExpected) ? startExpected : program.hostIndex;
  let mismatches = 0;

  while (isRunActive(run)) {
    if (!(await waitForBufferRoom(run))) return;
    run.statusText = "방송 중 · 다음 대사 생성";
    renderStatus();
    showPlaceholder(run, expected, seq);

    let data;
    try {
      data = await callTurnWithRetry(run, seq);
    } catch (err) {
      clearPlaceholder(run);
      if (!isRunActive(run)) return;
      if (err instanceof GasError && err.code === "SEQ_MISMATCH") {
        const exp = toInt(err.details && err.details.expected, NaN);
        if (Number.isInteger(exp) && exp >= 0 && exp !== seq && mismatches < 5) {
          mismatches += 1;
          addLog("warn", `줄 번호 보정: ${seq} → ${exp}`);
          seq = exp;
          continue;
        }
      }
      if (err instanceof GasError && err.code === "EPISODE_CLOSED") {
        addLog("warn", "서버에서 회차가 이미 종료되었습니다.");
        return;
      }
      throw err;
    }
    clearPlaceholder(run);
    if (!isRunActive(run)) return;
    mismatches = 0;

    if (!data || !data.line || typeof data.line !== "object") {
      throw new GasError("BAD_RESPONSE", "turn 응답 형식이 올바르지 않습니다.");
    }
    const line = normalizeLine(data.line, seq);
    if (data.totals) setTokenMeter(data.totals);
    logUsage(data.usage, `#${pad2(line.seq + 1)}`);
    const planned = toInt(data.plannedLines, 0);
    if (planned > 0) program.plannedLines = planned;

    if (!program.bySeq.has(line.seq)) {
      const entry = appendEntry(program, line);
      entry.beat = Number.isInteger(data.beatIndex) ? data.beatIndex : -1;
      if (entry.beat >= 0) setCurrentBeat(entry.beat);
      setTurnCounter(line.seq + 1, program.plannedLines);
      followNewest(entry.el);
      scheduleEntry(run, entry);
    }

    seq = line.seq + 1;
    expected = toInt(data.nextSpeaker, -1);
    run.statusText = "방송 중";
    renderStatus();

    if (data.done === true) {
      run.generationDone = true;
      return;
    }
    if (program.plannedLines > 0 && seq >= program.plannedLines) {
      addLog("warn", "계획된 줄 수에 도달했지만 서버가 완료를 알리지 않았습니다.");
      return;
    }
  }
}

/* ===== 재사용(1.5): 모의 라이브 ===== */
async function runReuse(run, data) {
  run.kind = "reuse";
  const program = createProgram("reuse", data.episode);
  const rawLines = Array.isArray(data.lines) ? data.lines : [];
  const lines = rawLines.map((l, i) => normalizeLine(l, i)).sort((a, b) => a.seq - b.seq);
  if (!lines.length) throw new GasError("BAD_RESPONSE", "재사용할 대본이 비어 있습니다.");
  program.plannedLines = lines.length;
  run.program = program;
  state.program = program;

  try {
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }

  const usage = data.usage && typeof data.usage === "object" ? data.usage : null;
  setTokenMeter(usage);
  setProgramHeader(program.episode.title, program.episode.topic);
  renderOutline(program.episode.outline);
  refreshStrips();
  setTurnCounter(0, lines.length);
  run.statusText = "재사용 대본";
  updateAll();

  const match = data.match && typeof data.match === "object" ? data.match : {};
  const score = toNumber(match.score, NaN);
  const method = match.method === "judge" ? "판정" : "어휘 유사도";
  showToast(`비슷한 기존 회차 「${program.episode.title}」을 재사용합니다 (새 생성 없음)`);
  addLog(
    "info",
    `비슷한 기존 회차 「${program.episode.title}」을 재사용합니다 (새 생성 없음) — ${method}${Number.isFinite(score) ? ` ${score.toFixed(2)}` : ""}`,
  );

  const beats = assignBeats(lines, program.episode.outline.length);

  // 라이브와 같은 연출: 첫 구간(약 3~4분 분량)은 '첫 구간 준비 중' 뒤에 한 번에 등장 (짧게만 기다림)
  let i = 0;
  const target = toNumber(state.settings.prefillSeconds, 0);
  if (target > 0) {
    let acc = 0;
    let n = 0;
    while (n < lines.length && n < 40 && acc < target) {
      acc += estimateSeconds(lines[n].text, program.lang);
      n += 1;
    }
    if (n > 0) {
      const host = program.speakers[program.hostIndex];
      showPlaceholder(run, program.hostIndex, 0, `${host ? host.name : "진행자"} · 첫 구간 준비 중 (${durationLabel(target)} 분량)`);
      await abortableSleep(Math.min(3000, 800 + n * 150), run);
      clearPlaceholder(run);
      if (!isRunActive(run)) return;
      let first = null;
      for (; i < n; i++) {
        const line = lines[i];
        if (program.bySeq.has(line.seq)) continue;
        const entry = appendEntry(program, line);
        entry.beat = beats[i];
        if (!first) first = entry;
        scheduleEntry(run, entry);
      }
      if (first) followNewest(first.el);
      if (beats[n - 1] >= 0) setCurrentBeat(beats[n - 1]);
      setTurnCounter(n, lines.length);
    }
  }

  for (; i < lines.length; i++) {
    if (!(await waitForBufferRoom(run))) break;
    const line = lines[i];
    const expected = line.kind === "ad" && line.speakerIndex < 0 ? -1 : line.speakerIndex;
    showPlaceholder(run, expected, line.seq);
    const chars = stripTags(line.text).length;
    await abortableSleep(Math.min(1200, 400 + chars * 4), run);
    clearPlaceholder(run);
    if (!isRunActive(run)) break;
    if (program.bySeq.has(line.seq)) continue;
    const entry = appendEntry(program, line);
    entry.beat = beats[i];
    if (entry.beat >= 0) setCurrentBeat(entry.beat);
    setTurnCounter(i + 1, lines.length);
    followNewest(entry.el);
    scheduleEntry(run, entry);
  }
  if (!isRunActive(run)) return;

  run.statusText = "재사용 대본 · 마지막 대사 재생 중";
  renderStatus();
  await waitForPlaybackEnd(run);
  if (!isRunActive(run)) return;
  state.idleStatus = "재사용 대본 재생 완료 · WAV 내보내기 가능";
  showToast("재사용 대본 재생이 끝났습니다.");
  addLog("info", "재사용 대본 재생 완료 — 출연진 설정을 복원했습니다.");
  endRun(run); // 스트립은 사용자 출연진으로 복원됨
}

/* ===== 다시 듣기 ===== */
function enterReplay(episodeRaw, rawLines) {
  const program = createProgram("replay", episodeRaw);
  const seen = new Set();
  const lines = (Array.isArray(rawLines) ? rawLines : [])
    .map((l, i) => normalizeLine(l, i))
    .sort((a, b) => a.seq - b.seq)
    .filter((l) => (seen.has(l.seq) ? false : (seen.add(l.seq), true)));
  program.plannedLines = lines.length;

  state.program = program;
  state.mode = "replay";
  clearProgramView();
  setProgramHeader(program.episode.title, program.episode.topic);
  renderOutline(program.episode.outline);
  const beats = assignBeats(lines, program.episode.outline.length);
  lines.forEach((line, i) => {
    const entry = appendEntry(program, line);
    entry.beat = beats[i];
  });
  setTurnCounter(0, lines.length);
  setTokenMeter(program.episode.totals);
  state.idleStatus = lines.length ? `다시 듣기 준비 · ${lines.length}줄 · 재생 버튼을 누르세요` : "대본이 비어 있습니다";
  refreshStrips();
  updateAll();
  dom.transcript.scrollTop = 0;
  addLog("info", `「${program.episode.title}」 불러옴 (${lines.length}줄)`);
}

function exitReplay() {
  if (state.mode !== "replay" || state.run) return;
  state.mode = "standby";
  state.idleStatus = "대기";
  refreshStrips();
  updateAll();
}

async function startReplayPlayback() {
  const program = state.program;
  if (!program || state.mode !== "replay" || state.run || state.starting || state.exporting) return;
  if (!program.entries.length) return;
  try {
    await audio.unlock();
  } catch (err) {
    reportError(err, "오디오를 시작할 수 없습니다");
    return;
  }
  startPreload();

  const run = createRun("replay");
  run.program = program;
  run.statusText = "다시 듣기 재생 중";
  state.run = run;
  try {
    audio.reset();
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
  } catch (err) {
    addLog("warn", `오디오 채널 설정 오류: ${describeError(err)}`);
  }
  for (const e of program.entries) setEntryStatus(e, "idle");
  state.autoFollow = true;
  refreshStrips();
  updateAll();
  addLog("info", `다시 듣기 시작 — 「${program.episode.title}」`);

  try {
    for (const entry of program.entries) {
      if (!(await waitForBufferRoom(run))) break;
      scheduleEntry(run, entry);
    }
    if (!isRunActive(run)) return;
    run.statusText = "다시 듣기 · 마지막 대사 재생 중";
    renderStatus();
    await waitForPlaybackEnd(run);
    if (!isRunActive(run)) return;
    state.idleStatus = "다시 듣기 완료 · WAV 내보내기 가능";
    addLog("info", "다시 듣기 완료");
    endRun(run);
  } catch (err) {
    reportError(err, "다시 듣기 중 오류");
    if (state.run === run) stopRun();
  }
}

/* ===== 라이브러리 ===== */
function formatDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
}

function renderLibrary() {
  const q = String(dom.librarySearch.value || "").trim().toLowerCase();
  const all = state.library.episodes;
  const filtered = !q
    ? all
    : all.filter((ep) => {
        const hay = [ep.title, ep.topic, ...(Array.isArray(ep.speakers) ? ep.speakers.map((s) => s && s.name) : [])]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      });

  const frag = document.createDocumentFragment();
  for (const ep of filtered) {
    const id = typeof ep.id === "string" ? ep.id : String(ep.id ?? "");
    if (!id) continue;
    const li = el("li", "episode-item");
    li.dataset.id = id;
    if (id === state.library.selectedId) li.classList.add("is-selected");
    const btn = el("button", "episode-open");
    btn.type = "button";
    const metaParts = [
      formatDate(ep.createdAt),
      langLabel(ep.language),
      `${toInt(ep.lineCount, 0)}줄`,
      STATUS_LABELS[ep.status] || String(ep.status || ""),
    ].filter(Boolean);
    const cast = Array.isArray(ep.speakers) ? ep.speakers.map((s) => (s && s.name ? String(s.name) : "")).filter(Boolean) : [];
    btn.append(
      el("span", "episode-title", ep.title ? String(ep.title) : "제목 없음"),
      el("span", "episode-meta", metaParts.join(" · ")),
      el("span", "episode-cast", cast.join(" · ")),
    );
    li.append(btn);
    frag.append(li);
  }
  dom.episodeList.replaceChildren(frag);
  const empty = filtered.length === 0;
  dom.libraryEmpty.hidden = !empty;
  if (empty) {
    dom.libraryEmpty.textContent = state.library.loading
      ? "불러오는 중…"
      : all.length && q
        ? "검색 결과가 없습니다."
        : state.library.loaded
          ? "저장된 에피소드가 없습니다."
          : "에피소드 목록을 불러오지 못했습니다.";
  }
}

async function loadLibrary() {
  if (state.library.loading) return;
  if (!gas.isConfigured) {
    state.library.episodes = [];
    dom.episodeList.replaceChildren();
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = "접속 정보를 먼저 설정하세요.";
    return;
  }
  state.library.loading = true;
  dom.btnRefreshLibrary.disabled = true;
  if (!state.library.episodes.length) {
    dom.libraryEmpty.hidden = false;
    dom.libraryEmpty.textContent = "불러오는 중…";
  }
  try {
    const data = await gas.list(500);
    state.library.episodes = data && Array.isArray(data.episodes) ? data.episodes.filter((e) => e && typeof e === "object") : [];
    state.library.loaded = true;
    state.library.stale = false;
  } catch (err) {
    reportError(err, "에피소드 목록을 불러오지 못했습니다");
  } finally {
    state.library.loading = false;
    dom.btnRefreshLibrary.disabled = false;
    renderLibrary();
  }
}

async function openEpisode(id) {
  if (!id) return;
  if (state.exporting || state.starting) {
    showToast("작업이 끝난 뒤 다시 시도하세요.", "warn");
    return;
  }
  if (state.run) {
    if (state.run.kind === "replay") stopRun();
    else {
      showToast("방송 중에는 저장된 에피소드를 불러올 수 없습니다.", "warn");
      return;
    }
  }
  if (!gas.isConfigured) {
    openConnectDialog();
    return;
  }
  state.library.selectedId = id;
  renderLibrary();
  dom.episodeList.setAttribute("aria-busy", "true");
  try {
    const data = await gas.load(id);
    if (state.run || state.starting) return; // 그 사이 다른 작업이 시작됨
    if (!data || !data.episode) throw new GasError("BAD_RESPONSE", "load 응답에 회차 정보가 없습니다.");
    enterReplay(data.episode, data.lines);
  } catch (err) {
    reportError(err, "에피소드를 불러오지 못했습니다");
  } finally {
    dom.episodeList.removeAttribute("aria-busy");
  }
}

/* ===== WAV 내보내기 ===== */
function exportFileName(program) {
  const base = String(program.episode.title || "onair")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "")
    .replace(/\s+/g, "_")
    .slice(0, 60) || "onair";
  let d = new Date(program.episode.createdAt || Date.now());
  if (Number.isNaN(d.getTime())) d = new Date();
  return `${base}_${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.wav`;
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function exportProgram() {
  const program = state.program;
  if (!program || state.run || state.exporting || state.starting || !program.entries.length) return;
  try {
    await audio.unlock();
  } catch { /* 내보내기는 OfflineAudioContext로 동작 */ }
  state.exporting = true;
  state.exportStatus = "WAV 내보내기 준비 중…";
  updateAll();
  try {
    startPreload();
    const missing = program.entries.filter((e) => hasSpeakableText(e) && !hasFreshAudio(program, e));
    let n = 0;
    for (const entry of missing) {
      n += 1;
      state.exportStatus = `내보내기용 합성 ${n} / ${missing.length}`;
      renderStatus();
      try {
        await ensureAudio(program, entry);
        if (entry.status === "error" || entry.status === "idle") setEntryStatus(entry, "idle");
      } catch (err) {
        if (isCancelled(err)) throw err;
        addLog("warn", `#${pad2(entry.seq + 1)} 합성 실패로 내보내기에서 제외: ${describeError(err)}`);
      }
    }
    const clips = program.entries
      .filter((e) => hasFreshAudio(program, e))
      .map((e) => ({
        id: `${program.uid}-${e.seq}-export`,
        speakerIndex: channelFor(program, e.line),
        audio: e.audio,
        sampleRate: e.sampleRate,
        meta: { programUid: program.uid, seq: e.seq, kind: e.line.kind },
      }));
    if (!clips.length) throw new Error("내보낼 음성이 없습니다.");
    state.exportStatus = "WAV 렌더링 중…";
    renderStatus();
    audio.setupChannels(program.speakers.length);
    audio.setOverlap(state.settings.overlapMs);
    const blob = await audio.exportWav({ clips });
    if (!(blob instanceof Blob)) throw new Error("WAV 생성 결과가 올바르지 않습니다.");
    const name = exportFileName(program);
    downloadBlob(blob, name);
    showToast(`WAV 파일을 저장했습니다: ${name}`);
    addLog("info", `WAV 내보내기 완료 (${clips.length}줄, ${(blob.size / 1048576).toFixed(1)}MB)`);
  } catch (err) {
    reportError(err, "WAV 내보내기 실패");
  } finally {
    state.exporting = false;
    state.exportStatus = "";
    updateAll();
  }
}

/* ===== 접속 ===== */
async function connect() {
  if (!gas.isConfigured) {
    setConnected(false);
    return false;
  }
  if (state.connecting) return false;
  state.connecting = true;
  try {
    const ping = await gas.ping();
    const configured = ping && ping.configured ? ping.configured : {};
    if (configured.apiKey === false) addLog("warn", "GAS에 ANTHROPIC_API_KEY가 설정되지 않았습니다.");
    if (configured.pin === false) addLog("warn", "GAS에 APP_PIN이 설정되지 않았습니다.");
    const cfg = await gas.config();
    applyConfig(cfg);
    setConnected(true);
    addLog("info", `GAS 연결됨${ping && ping.version ? ` (v${ping.version})` : ""}`);
    setHint("주제와 출연진을 정한 뒤 ON AIR를 누르세요.");
    if (state.library.stale || !state.library.loaded) {
      if (!dom.paneLibrary.hidden) loadLibrary();
    }
    return true;
  } catch (err) {
    setConnected(false);
    reportError(err, "GAS 연결 실패");
    setHint("GAS 접속을 확인하세요. 오른쪽 위 접속 버튼에서 설정할 수 있습니다.", true);
    if (err instanceof GasError && (err.code === "UNAUTHORIZED" || err.code === "BAD_RESPONSE")) openConnectDialog();
    return false;
  } finally {
    state.connecting = false;
  }
}

function applyConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return;
  applyModels(cfg.models);
  if (cfg.settings) {
    state.settings = normalizeSettings(cfg.settings);
    state.settingsFromSheet = true;
  }
  renderStudioInfo();
  refreshStripModelLabels();
  try {
    if (!state.run && audio) audio.setOverlap(state.settings.overlapMs);
  } catch { /* noop */ }
}

function openConnectDialog() {
  const dlg = dom.connectDialog;
  if (!dlg) return;
  dom.connUrlField.hidden = !!CONFIG_GAS_URL;
  dom.connGasUrl.value = state.conn.gasUrl || "";
  dom.connPin.value = state.conn.pin || "";
  dom.connectionResult.textContent = "";
  if (dlg.open) return;
  try {
    dlg.showModal();
  } catch {
    dlg.setAttribute("open", "");
  }
  setTimeout(() => {
    const target = !CONFIG_GAS_URL && !dom.connGasUrl.value ? dom.connGasUrl : dom.connPin;
    try { target.focus(); } catch { /* noop */ }
  }, 30);
}

function closeConnectDialog() {
  const dlg = dom.connectDialog;
  if (!dlg) return;
  try {
    dlg.close();
  } catch {
    dlg.removeAttribute("open");
  }
}

function readConnectInputs() {
  const url = CONFIG_GAS_URL || String(dom.connGasUrl.value || "").trim();
  const pin = String(dom.connPin.value || "").trim();
  return { url, pin };
}

async function testConnection() {
  const { url, pin } = readConnectInputs();
  if (!isValidUrl(url)) {
    dom.connectionResult.textContent = "올바른 웹 앱 URL(https://…/exec)을 입력하세요.";
    return;
  }
  dom.btnTestConnection.disabled = true;
  dom.connectionResult.textContent = "연결 확인 중…";
  try {
    const client = new GasClient({ url, pin });
    const ping = await client.ping();
    const configured = ping && ping.configured ? ping.configured : {};
    const parts = [`서버 응답 OK${ping && ping.version ? ` (v${ping.version})` : ""}`];
    parts.push(configured.apiKey ? "API 키 설정됨" : "API 키 없음");
    parts.push(configured.pin ? "PIN 설정됨" : "PIN 없음");
    if (!pin) {
      parts.push("PIN을 입력하세요");
      dom.connectionResult.textContent = parts.join(" · ");
      return;
    }
    try {
      const cfg = await client.config();
      const models = cfg && cfg.models ? cfg.models : {};
      const labels = LEVELS.map((lv) => (models[lv] && models[lv].label) || DEFAULT_MODELS[lv].label);
      parts.push(`PIN 확인됨 · 모델 ${labels.join(" / ")}`);
    } catch (err) {
      parts.push(err instanceof GasError && err.code === "UNAUTHORIZED" ? "PIN이 올바르지 않습니다" : describeError(err));
    }
    dom.connectionResult.textContent = parts.join(" · ");
  } catch (err) {
    dom.connectionResult.textContent = `연결 실패: ${describeError(err)}`;
  } finally {
    dom.btnTestConnection.disabled = false;
  }
}

function saveConnection() {
  const { url, pin } = readConnectInputs();
  if (!CONFIG_GAS_URL && !isValidUrl(url)) {
    dom.connectionResult.textContent = "올바른 웹 앱 URL(https://…/exec)을 입력하세요.";
    dom.connGasUrl.focus();
    return;
  }
  if (!pin) {
    dom.connectionResult.textContent = "PIN을 입력하세요.";
    dom.connPin.focus();
    return;
  }
  state.conn = { gasUrl: CONFIG_GAS_URL ? state.conn.gasUrl : url, pin };
  writeStorage(STORAGE_KEYS.conn, state.conn);
  gas.configure({ url: effectiveUrl(), pin });
  state.library.loaded = false;
  closeConnectDialog();
  addLog("info", "접속 정보를 저장했습니다.");
  connect();
}

async function clearModelCache() {
  if (!tts) {
    dom.connectionResult.textContent = "음성 엔진을 사용할 수 없습니다.";
    return;
  }
  const ok = window.confirm("내려받은 음성 모델 캐시(약 400MB)를 삭제할까요?\n다음 로딩 때 다시 다운로드합니다.");
  if (!ok) return;
  dom.btnClearCache.disabled = true;
  try {
    await tts.clearCache();
    dom.connectionResult.textContent = "모델 캐시를 삭제했습니다.";
    showToast("모델 캐시를 삭제했습니다. 다음 로딩 시 다시 다운로드합니다.");
    addLog("info", "음성 모델 캐시 삭제");
  } catch (err) {
    dom.connectionResult.textContent = `캐시 삭제 실패: ${describeError(err)}`;
    addLog("error", `캐시 삭제 실패: ${describeError(err)}`);
  } finally {
    dom.btnClearCache.disabled = false;
  }
}

/* ===== 탭 ===== */
function selectTab(name, { focus = false } = {}) {
  const produce = name === "produce";
  dom.tabProduce.setAttribute("aria-selected", String(produce));
  dom.tabLibrary.setAttribute("aria-selected", String(!produce));
  dom.tabProduce.tabIndex = produce ? 0 : -1;
  dom.tabLibrary.tabIndex = produce ? -1 : 0;
  dom.paneProduce.hidden = !produce;
  dom.paneLibrary.hidden = produce;
  if (focus) (produce ? dom.tabProduce : dom.tabLibrary).focus();
  if (!produce) {
    if (!state.library.loaded || state.library.stale) loadLibrary();
    else renderLibrary();
  } else if (state.mode === "replay" && !state.run) {
    exitReplay();
  }
}

function onTabKeydown(e) {
  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
  e.preventDefault();
  const libraryNow = dom.tabLibrary.getAttribute("aria-selected") === "true";
  let next;
  if (e.key === "Home") next = "produce";
  else if (e.key === "End") next = "library";
  else next = libraryNow ? "produce" : "library";
  selectTab(next, { focus: true });
}

/* ===== 이벤트 연결 ===== */
function wireEvents() {
  dom.briefForm.addEventListener("submit", (e) => {
    e.preventDefault();
    startProduction();
  });

  dom.inputTopic.addEventListener("input", () => {
    try {
      localStorage.setItem(STORAGE_KEYS.topic, String(dom.inputTopic.value || "").slice(0, TOPIC_MAX));
    } catch { /* noop */ }
  });

  dom.segSpeakers.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-count]");
    if (!btn || btn.disabled || state.run || state.starting) return;
    const count = toInt(btn.dataset.count, 0);
    if (![2, 3, 4].includes(count)) return;
    if (state.mode === "replay") exitReplay();
    state.cast.count = count;
    saveCast();
    renderSeg();
    refreshStrips();
  });

  dom.channelStrips.addEventListener("input", onStripInput);
  dom.channelStrips.addEventListener("change", onStripChange);
  dom.channelStrips.addEventListener("click", onStripClick);

  dom.tabProduce.addEventListener("click", () => selectTab("produce"));
  dom.tabLibrary.addEventListener("click", () => selectTab("library"));
  dom.tabProduce.addEventListener("keydown", onTabKeydown);
  dom.tabLibrary.addEventListener("keydown", onTabKeydown);

  dom.btnRefreshLibrary.addEventListener("click", () => loadLibrary());
  dom.librarySearch.addEventListener("input", () => renderLibrary());
  dom.episodeList.addEventListener("click", (e) => {
    const btn = e.target.closest(".episode-open");
    if (!btn) return;
    const li = btn.closest(".episode-item");
    if (li && li.dataset.id) openEpisode(li.dataset.id);
  });

  dom.btnPlay.addEventListener("click", async () => {
    if (state.run && audio.state === "paused") {
      try {
        await audio.unlock();
        audio.resume();
      } catch (err) {
        reportError(err, "재생을 재개하지 못했습니다");
      }
      updateAll();
      return;
    }
    startReplayPlayback();
  });
  dom.btnPause.addEventListener("click", () => {
    if (!state.run) return;
    try {
      audio.pause();
    } catch (err) {
      reportError(err, "일시정지 실패");
    }
    updateAll();
  });
  dom.btnStop.addEventListener("click", () => stopRun());
  dom.btnExport.addEventListener("click", () => exportProgram());

  dom.transcript.addEventListener("scroll", onTranscriptScroll, { passive: true });

  dom.btnConnect.addEventListener("click", () => openConnectDialog());
  dom.connectForm.addEventListener("submit", (e) => {
    e.preventDefault();
    saveConnection();
  });
  dom.btnTestConnection.addEventListener("click", (e) => {
    e.preventDefault();
    testConnection();
  });
  dom.btnSaveConnection.addEventListener("click", (e) => {
    e.preventDefault();
    saveConnection();
  });
  dom.btnCloseConnection.addEventListener("click", (e) => {
    e.preventDefault();
    closeConnectDialog();
  });
  dom.btnClearCache.addEventListener("click", (e) => {
    e.preventDefault();
    clearModelCache();
  });

  // 데이터 절약 모드: 엔진 표시를 클릭하면 모델 로딩 시작
  for (const node of [dom.engineStatus, dom.engineBadge, dom.engineProgress]) {
    if (node) node.addEventListener("click", () => startPreload());
  }

  audio.addEventListener("linestart", onLineStart);
  audio.addEventListener("lineend", onLineEnd);
  audio.addEventListener("drain", onDrain);
  audio.addEventListener("statechange", onAudioStateChange);

  if (tts) {
    tts.addEventListener("progress", onTTSProgress);
    tts.addEventListener("ready", (e) => onTTSReady(e.detail || {}));
    tts.addEventListener("error", (e) => {
      const msg = (e.detail && e.detail.message) || "알 수 없는 오류";
      addLog("error", `음성 엔진: ${msg}`);
    });
  }

  window.addEventListener("beforeunload", (e) => {
    if (state.run && state.run.kind !== "replay") {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  // 방송 중 페이지를 떠나면 회차를 중단 상태로 기록 (best effort)
  window.addEventListener("pagehide", () => {
    const run = state.run;
    if (!run || run.kind !== "live" || !run.episodeId || run.finishSent) return;
    try {
      const body = JSON.stringify({
        action: "finish",
        pin: state.conn.pin,
        episodeId: run.episodeId,
        status: run.generationDone ? "complete" : "stopped",
      });
      if (navigator.sendBeacon && navigator.sendBeacon(effectiveUrl(), new Blob([body], { type: "text/plain;charset=utf-8" }))) {
        run.finishSent = true;
      }
    } catch { /* noop */ }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && dom.connectDialog && dom.connectDialog.open && !dom.connectDialog.matches(":modal")) {
      closeConnectDialog();
    }
  });
}

/* ===== 부팅 ===== */
function cacheDom() {
  const ids = [
    "onairLamp", "clock", "engineBadge", "engineStatus", "engineProgress", "engineProgressFill",
    "tokenIn", "tokenOut", "tokenCache", "btnConnect",
    "tabProduce", "tabLibrary", "paneProduce", "paneLibrary", "briefForm", "inputTopic", "segSpeakers",
    "studioInfo", "btnOnAir", "briefHint", "btnRefreshLibrary", "librarySearch", "episodeList", "libraryEmpty",
    "programMode", "adLamp", "programTitle", "programTopic", "outlineList", "channelStrips",
    "btnPlay", "btnPause", "btnStop", "btnExport", "transportStatus", "turnCounter", "bufferMeter", "bufferMeterFill",
    "transcript", "logPanel",
    "connectDialog", "connectForm", "connUrlField", "connGasUrl", "connPin", "btnTestConnection", "connectionResult",
    "btnClearCache", "btnSaveConnection", "btnCloseConnection", "toast",
  ];
  const missing = [];
  for (const id of ids) {
    dom[id] = document.getElementById(id);
    if (!dom[id]) missing.push(id);
  }
  return missing;
}

function boot() {
  const missing = cacheDom();
  if (missing.length) {
    console.error("[ON AIR] 필수 DOM 요소가 없습니다:", missing.join(", "));
    return;
  }

  restoreState();
  if (CONFIG_GAS_URL) dom.connUrlField.hidden = true;

  gas = new GasClient({ url: effectiveUrl(), pin: state.conn.pin });
  audio = new AudioEngine();
  try {
    tts = new TTSManager();
  } catch (err) {
    tts = null;
    addLog("error", `음성 엔진을 만들 수 없습니다: ${describeError(err)}`);
    if (dom.engineStatus) dom.engineStatus.textContent = "음성 엔진 사용 불가";
  }

  wireEvents();

  if (dom.engineBadge) dom.engineBadge.textContent = "—";
  if (dom.engineProgressFill) dom.engineProgressFill.style.width = "0%";
  if (dom.toast) dom.toast.hidden = true;
  setTokenMeter(null);
  renderSeg();
  refreshStrips();
  renderStudioInfo();
  setTurnCounter(0, 0);
  setAdLamp(false);
  selectTab("produce");
  updateAll();
  setHint("주제와 출연진을 정한 뒤 ON AIR를 누르세요.");

  tickClock();
  setInterval(tickClock, 1000);
  requestAnimationFrame(vuLoop);

  // 모델 프리로딩 (데이터 절약 모드면 클릭 시 시작)
  const saveData = !!(navigator.connection && navigator.connection.saveData);
  if (tts) {
    if (saveData) {
      if (dom.engineStatus) dom.engineStatus.textContent = "데이터 절약 모드 · 클릭하면 모델을 내려받습니다";
    } else {
      startPreload();
    }
  }
  try {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().then(
        (granted) => { if (!granted) addLog("info", "영구 저장소 권한이 없어 모델 캐시가 정리될 수 있습니다."); },
        () => {},
      );
    }
  } catch { /* noop */ }

  if (gas.isConfigured) connect();
  else {
    setHint("GAS 접속 정보(PIN)를 입력하세요.", true);
    openConnectDialog();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
} else {
  boot();
}
