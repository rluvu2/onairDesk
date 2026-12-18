/* =========================================================================
 * 회차 표지(썸네일) — 외부 이미지 없이 캔버스로 그린다.
 *  - 같은 회차(id·제목)는 언제나 같은 그림 (결정적 난수)
 *  - 파형 막대 = 대화: 출연진 채널 색으로 화자가 번갈아 말하는 모습
 *  - 작은 크기(목록 썸네일·프로그램 표지)는 그림만, 큰 크기(잠금 화면)는 제목까지
 * 제목 등 외부 문자열은 캔버스에 그리기만 하므로 DOM 주입 위험이 없다.
 * ========================================================================= */

// 채널 색 (style.css의 --ch-0 ~ --ch-5와 같은 값)
const CH_COLORS = Object.freeze(["#ffb000", "#4fc3f7", "#a5d66f", "#ff7aa2", "#b39dff", "#45d6c0"]);
const TEXT_MIN_SIZE = 300; // 이 크기 이상이면 로고·제목을 함께 그린다
const SANS = '"Pretendard Variable", Pretendard, "Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", system-ui, sans-serif';
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';
const CACHE_LIMIT = 800;
const urlCache = new Map();

function cleanText(v) {
  return String(v === null || v === undefined ? "" : v).replace(/\s+/g, " ").trim();
}

// FNV-1a 32비트
function hash32(str) {
  let h = 0x811c9dc5;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rgba(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function castCount(speakers) {
  const n = Array.isArray(speakers) ? speakers.length : 0;
  return Math.min(CH_COLORS.length, Math.max(1, n || 3));
}

function hostOf(info, n) {
  const h = Number(info && info.hostIndex);
  return Number.isInteger(h) && h >= 0 && h < n ? h : 0;
}

function roundRect(g, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

function setSpacing(g, value) {
  try {
    if ("letterSpacing" in g) g.letterSpacing = value;
  } catch { /* 미지원 브라우저 */ }
}

// 띄어쓰기 단위로 줄바꿈, 한 줄보다 긴 단어는 글자 단위로 자른다. maxLines를 넘으면 말줄임.
function wrapLines(g, text, maxWidth, maxLines) {
  const lines = [];
  let cur = "";
  for (const word of text.split(" ")) {
    const joined = cur ? `${cur} ${word}` : word;
    if (g.measureText(joined).width <= maxWidth) {
      cur = joined;
      continue;
    }
    if (cur) lines.push(cur);
    cur = "";
    if (g.measureText(word).width <= maxWidth) {
      cur = word;
      continue;
    }
    let part = "";
    for (const ch of Array.from(word)) {
      if (part && g.measureText(part + ch).width > maxWidth) {
        lines.push(part);
        part = ch;
      } else {
        part += ch;
      }
    }
    cur = part;
  }
  if (cur) lines.push(cur);
  if (lines.length <= maxLines) return { lines, overflow: false };
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last && g.measureText(`${last}…`).width > maxWidth) last = Array.from(last).slice(0, -1).join("");
  kept[maxLines - 1] = `${last.trimEnd()}…`;
  return { lines: kept, overflow: true };
}

/**
 * 캔버스에 회차 표지를 그린다.
 * @param {HTMLCanvasElement} canvas
 * @param {{ id?: string, title?: string, topic?: string, speakers?: any[], hostIndex?: number }} info
 * @param {{ size?: number }} [opts] 픽셀 크기(정사각형). 생략하면 canvas.width
 */
export function drawCover(canvas, info = {}, { size } = {}) {
  const S = Math.max(32, Math.round(size || canvas.width || 256));
  canvas.width = S;
  canvas.height = S;
  const g = canvas.getContext("2d");
  if (!g) return canvas;

  const title = cleanText(info.title);
  const seed = hash32(`${cleanText(info.id)}\u241f${title}\u241f${cleanText(info.topic)}`);
  const rnd = mulberry32(seed);
  const n = castCount(info.speakers);
  const colors = CH_COLORS.slice(0, n);
  const host = hostOf(info, n);
  const accent = colors[seed % n];
  const withText = S >= TEXT_MIN_SIZE && !!title;
  const u = S / 100;

  // 1) 차콜 패널
  const base = g.createLinearGradient(0, 0, 0, S);
  base.addColorStop(0, "#1f2124");
  base.addColorStop(1, "#121314");
  g.fillStyle = base;
  g.fillRect(0, 0, S, S);

  // 2) 채널 색 빛 번짐
  const gx = S * (0.22 + rnd() * 0.56);
  const gy = S * (0.16 + rnd() * 0.24);
  const glow = g.createRadialGradient(gx, gy, 0, gx, gy, S * 0.8);
  glow.addColorStop(0, rgba(accent, 0.34));
  glow.addColorStop(0.5, rgba(accent, 0.09));
  glow.addColorStop(1, rgba(accent, 0));
  g.fillStyle = glow;
  g.fillRect(0, 0, S, S);

  // 3) 송출 전파(동심원) — 위쪽 모서리에서 퍼짐
  const fromRight = rnd() < 0.5;
  const cx = fromRight ? S * 1.04 : -S * 0.04;
  const cy = -S * 0.04;
  g.lineWidth = Math.max(1, u * 0.8);
  for (let k = 0; k < 5; k++) {
    g.strokeStyle = rgba(accent, 0.2 - k * 0.032);
    g.beginPath();
    g.arc(cx, cy, S * (0.2 + k * 0.12), 0, Math.PI * 2);
    g.stroke();
  }

  // 4) 대화 파형: 차례마다 화자 채널 색이 바뀌는 막대
  const midY = withText ? S * 0.42 : S * 0.52;
  const amp = withText ? S * 0.16 : S * 0.26;
  const left = S * 0.09;
  const right = S * 0.91;
  const bars = withText ? 34 + Math.floor(rnd() * 10) : 18 + Math.floor(rnd() * 6);
  const step = (right - left) / bars;
  const bw = Math.max(1, step * 0.58);
  const turns = [];
  let speaker = host; // 진행자가 먼저 연다
  for (let i = 0; i < bars;) {
    const len = withText ? 3 + Math.floor(rnd() * 5) : 2 + Math.floor(rnd() * 3);
    turns.push({ speaker, from: i, to: Math.min(bars, i + len) });
    i += len;
    if (n > 1) {
      let next = Math.floor(rnd() * (n - 1));
      if (next >= speaker) next += 1; // 같은 사람이 연달아 말하지 않게
      speaker = next;
    }
  }
  const p1 = rnd() * Math.PI * 2;
  const p2 = rnd() * Math.PI * 2;
  const f1 = 0.32 + rnd() * 0.3;
  const f2 = 1.05 + rnd() * 0.9;

  g.fillStyle = "rgba(233, 230, 223, 0.10)";
  g.fillRect(left - step, midY - Math.max(0.5, u * 0.15), right - left + step * 2, Math.max(1, u * 0.3));
  for (const t of turns) {
    const color = colors[t.speaker];
    g.fillStyle = color;
    if (S >= 160) {
      g.shadowColor = rgba(color, 0.55);
      g.shadowBlur = u * 2.2;
    }
    for (let b = t.from; b < t.to; b++) {
      const pos = b / Math.max(1, bars - 1);
      const env = Math.pow(Math.sin(Math.PI * (0.04 + 0.92 * pos)), 0.5);
      let a = 0.52 + 0.26 * Math.sin(b * f1 + p1) + 0.16 * Math.sin(b * f2 + p2) + (rnd() - 0.5) * 0.34;
      if (b === t.from && b > 0) a *= 0.4; // 화자가 바뀌는 순간의 짧은 쉼
      a = Math.min(1, Math.max(0.1, a)) * env;
      const h = Math.max(bw, a * amp);
      const x = left + b * step + (step - bw) / 2;
      roundRect(g, x, midY - h, bw, h * 2, bw / 2);
      g.fill();
    }
  }
  g.shadowBlur = 0;
  g.shadowColor = "transparent";

  // 5) 출연진 점 (채널 색 = 인원 수)
  const dotR = Math.max(1.5, u * (withText ? 1.25 : 2.1));
  const dotGap = dotR * 3.1;
  const dotsY = withText ? S * 0.665 : S * 0.86;
  const dotsX = withText ? S * 0.08 + dotR : (S - (n - 1) * dotGap) / 2;
  colors.forEach((c, i) => {
    g.fillStyle = c;
    g.beginPath();
    g.arc(dotsX + i * dotGap, dotsY, dotR, 0, Math.PI * 2);
    g.fill();
  });

  // 6) 인셋 프레임
  g.strokeStyle = "rgba(233, 230, 223, 0.09)";
  g.lineWidth = Math.max(1, u * 0.5);
  const inset = Math.max(1, u * 1.6);
  g.strokeRect(inset, inset, S - inset * 2, S - inset * 2);

  // 7) ON AIR 램프 + 로고
  if (S >= 120) {
    const lx = S * 0.09;
    const ly = S * 0.095;
    const lr = Math.max(2, u * 1.9);
    g.fillStyle = "#ff3b30";
    g.shadowColor = "rgba(255, 59, 48, 0.9)";
    g.shadowBlur = u * 3;
    g.beginPath();
    g.arc(lx, ly, lr, 0, Math.PI * 2);
    g.fill();
    g.shadowBlur = 0;
    g.shadowColor = "transparent";
    if (withText) {
      g.fillStyle = "rgba(233, 230, 223, 0.82)";
      g.font = `700 ${Math.round(S * 0.034)}px ${MONO}`;
      g.textAlign = "left";
      g.textBaseline = "middle";
      setSpacing(g, `${(S * 0.006).toFixed(1)}px`);
      g.fillText("ON AIR DESK", lx + lr * 2.4, ly + u * 0.2);
      setSpacing(g, "0px");
    }
  }

  // 8) 제목 (최대 3줄, 넘치면 글자를 줄이고 그래도 넘치면 말줄임)
  if (withText) {
    const maxW = S * 0.84;
    let fs = Math.round(S * 0.074);
    let wrapped = { lines: [title], overflow: false };
    g.textAlign = "left";
    g.textBaseline = "alphabetic";
    for (let tries = 0; tries < 3; tries++) {
      g.font = `700 ${fs}px ${SANS}`;
      wrapped = wrapLines(g, title, maxW, 3);
      if (!wrapped.overflow) break;
      fs = Math.round(fs * 0.86);
    }
    const lh = fs * 1.28;
    const startY = S * 0.915 - (wrapped.lines.length - 1) * lh;
    g.fillStyle = "#f4f0e8";
    g.shadowColor = "rgba(0, 0, 0, 0.6)";
    g.shadowBlur = u * 1.2;
    wrapped.lines.forEach((line, i) => g.fillText(line, S * 0.08, startY + i * lh));
    g.shadowBlur = 0;
    g.shadowColor = "transparent";
  }
  return canvas;
}

/** 표지를 PNG data URL로 (크기·회차별 캐시). 실패하면 "". */
export function coverDataUrl(info = {}, size = 112) {
  const n = castCount(info.speakers);
  const key = `${size}|${cleanText(info.id)}|${cleanText(info.title)}|${cleanText(info.topic)}|${n}|${hostOf(info, n)}`;
  const hit = urlCache.get(key);
  if (hit !== undefined) return hit;
  let url = "";
  try {
    const c = document.createElement("canvas");
    drawCover(c, info, { size });
    url = c.toDataURL("image/png");
  } catch {
    url = "";
  }
  if (urlCache.size >= CACHE_LIMIT) urlCache.delete(urlCache.keys().next().value);
  urlCache.set(key, url);
  return url;
}

/** 제목 글꼴(Pretendard)을 먼저 불러온 뒤 그린다 — 최대 waitMs만 기다림. */
export async function coverDataUrlAsync(info = {}, size = 512, waitMs = 1500) {
  const title = cleanText(info.title);
  if (size >= TEXT_MIN_SIZE && title && document.fonts && typeof document.fonts.load === "function") {
    try {
      await Promise.race([
        document.fonts.load('700 40px "Pretendard Variable"', title),
        new Promise((resolve) => setTimeout(resolve, waitMs)),
      ]);
    } catch { /* 글꼴 없이 그린다 */ }
  }
  return coverDataUrl(info, size);
}
