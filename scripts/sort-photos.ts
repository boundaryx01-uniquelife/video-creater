// 여행 사진 분류기: 수백~수천 장의 폰 원본을 계획표(plan.json)의 정차지별로 나누고, 흔들림·연사 중복을 걸러
// 정차지마다 6×6 콘택트시트와 추천 컷을 만든다. 고른 컷은 여행 모드(build:travel --trip)의 trip.json 으로 내보낸다.
//
// 사용:
//   npm run sort:photos -- scan   --photos <사진 폴더> --plan <plan.json> --out <작업 폴더> [--offset 폴더=+09:00] [--shift 폴더=분] [--picks 5] [--repick]
//   npm run sort:photos -- export --plan <plan.json> --out <작업 폴더> [--photos <사진 폴더>]
//   npm run sort:photos -- plan   --app <trip-manager 폴더> --out <plan.json>   (여행 앱 일정으로 계획표 만들기)
// 자세한 설명: docs/sort-photos.md
//
// 원본 폴더는 읽기만 한다. 네트워크 요청 없음.
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import exifr from 'exifr';
import { normalize, groupBursts } from '../src/analysis/analyze.ts';
import type { RawPhoto, Photo } from '../src/analysis/types.ts';
import type { PhotoSpec } from '../src/analysis/videoData.ts';
import type { TravelProps, Stop, Mode } from '../src/travel/types.ts';
import { pixelStats, wallTime } from './travel/analyze-photos.ts';
import { loadApp, planFromApp } from './travel/from-app.ts';

/* ---------- 계획표 ---------- */
export type PlanStop = {
  key: string; date: string; name: string; sub?: string; caption?: string;
  lat?: number; lon?: number; radiusKm?: number;
  from?: string; to?: string;          // 현지 HH:MM (그 정차지의 tz 기준, 자정을 넘지 않음)
  tz?: string;                         // IANA 시간대. 없으면 plan.tz
  mode?: Mode;                         // 다음 정차지까지 이동수단
  auto?: { name: string; radiusKm?: number; lat?: number; lon?: number }; // plan --app 이 만든 값(다시 만들 때 사람이 고친 값만 유지하려고 남김)
  note?: string;                       // 앱에 남긴 기록(예: 맛 점수). 그림 카드 자막에 쓴다
};
export type Plan = { title: string; sub?: string; range?: string; kicker?: string; tz: string; colors?: Partial<TravelProps['colors']>; stops: PlanStop[] };

/* ---------- 사진 기록 ---------- */
// 파일에서 읽은 값(캐시됨)과 실행마다 다시 계산하는 값(utc·정차지·점수)을 나눈다
type Rec = {
  id: number; rel: string; folder: string; size: number; mtime: number;
  w: number; h: number; aspect: number;
  exWall?: number;                     // EXIF 벽시계(분, 초 포함)
  exOff?: number;                      // EXIF 시간대(분). 없으면 undefined
  lat?: number; lon?: number; model?: string;
  brightness: number; saturation: number; sharpness: number; dhash: string; hex: string;
  // 계산값
  utc?: number; wall?: number; offsetSrc?: 'exif' | 'option' | 'assumed' | 'stop';
  stop?: string; how?: 'gps' | 'time' | 'near-time' | 'transit' | 'other'; score?: number; group?: number; rep?: boolean; reject?: string;
};
const INDEX_VERSION = 2;

const EXT = /\.(jpe?g|png|webp)$/i, SKIP = /\.(heic|heif|dng|mp4|mov|3gp|mkv|avi)$/i;
const arg = (k: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const args = (k: string) => process.argv.flatMap((v, i) => (v === '--' + k && process.argv[i + 1] ? [process.argv[i + 1]] : []));
const parseOff = (s: string) => { const m = /^([+-])(\d{2}):?(\d{2})$/.exec(s.trim()); return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 60 + +m[3]) : undefined; };
/** 그 시간대의 벽시계(분)에서 UTC와의 차이(분). src/travel/geo.ts 의 tzOffsetMin 과 같은 계산(지도 데이터를 끌어오지 않으려고 따로 둠) */
function tzOffsetMin(tz: string, wall: number): number {
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const at = (utc: number) => { const u = Math.floor(utc), o: any = {}; for (const p of f.formatToParts(new Date(u * 60000))) o[p.type] = +p.value; return Date.UTC(o.year, o.month - 1, o.day, o.hour, o.minute) / 60000 - u; };
    return at(wall - at(wall));
  } catch { return 0; }
}
const wallMin = (s: string) => Date.parse(s + (s.length === 16 ? ':00Z' : 'Z')) / 60000;
const fmt = (t: number) => new Date(Math.floor(t) * 60000).toISOString().slice(0, 16);          // YYYY-MM-DDTHH:MM
const fmtS = (t: number) => new Date(Math.round(t * 60) * 1000).toISOString().slice(0, 19);     // 초까지
const toWall = (utc: number, tz: string) => utc + tzOffsetMin(tz, utc + tzOffsetMin(tz, utc));
const toUtc = (wall: number, tz: string) => wall - tzOffsetMin(tz, wall);
const km = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => { const R = 6371, r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lon - a.lon) * r; const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const safe = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, '_');
const tid = (id: number) => String(id).padStart(5, '0');
const readJson = <T>(f: string, d: T): T => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);

function walk(dir: string, skip: string, base = dir, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (path.resolve(p) !== skip && !e.name.startsWith('.')) walk(p, skip, base, out); } // 작업 폴더가 사진 폴더 안에 있어도 건너뛴다
    else out.push(path.relative(base, p));
  }
  return out;
}

/* ---------- 1. 사진 읽기: EXIF + 360px 썸네일, 화질 지표는 썸네일에서 ---------- */
async function readOne(abs: string, rel: string, id: number, thumbs: string): Promise<Rec> {
  const buf = fs.readFileSync(abs), st = fs.statSync(abs), parts = rel.split(/[\\/]/), folder = parts.length > 1 ? parts[0] : '';
  let ex: any = {};
  try { ex = (await exifr.parse(buf, { gps: true, exif: true, ifd0: true, tiff: true, reviveValues: false, translateValues: false, mergeOutput: true } as any)) ?? {}; } catch { /* EXIF 없음 */ }
  const meta = await sharp(buf, { failOn: 'none' }).metadata();
  if (!meta.width || !meta.height) throw new Error('이미지 크기를 읽을 수 없음');
  const swap = (meta.orientation ?? 1) >= 5, w = swap ? meta.height : meta.width, h = swap ? meta.width : meta.height;
  const thumb = await sharp(buf, { failOn: 'none' }).rotate().resize(360, 360, { fit: 'inside' }).jpeg({ quality: 72 }).toBuffer(); // 원본은 한 번만 디코드
  fs.writeFileSync(path.join(thumbs, `${tid(id)}.jpg`), thumb);
  const rgb = await sharp(thumb).resize(96, 96, { fit: 'fill' }).toColourspace('srgb').removeAlpha().raw().toBuffer();
  const g9 = await sharp(thumb).resize(9, 8, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer();
  const px = pixelStats(rgb, g9);
  const wt = wallTime(ex.DateTimeOriginal) ?? wallTime(ex.CreateDate);
  const exOff = typeof ex.OffsetTimeOriginal === 'string' ? parseOff(ex.OffsetTimeOriginal) : typeof ex.OffsetTime === 'string' ? parseOff(ex.OffsetTime) : undefined;
  const lat = typeof ex.latitude === 'number' && isFinite(ex.latitude) ? ex.latitude : undefined, lon = typeof ex.longitude === 'number' && isFinite(ex.longitude) ? ex.longitude : undefined;
  const gps = lat != null && lon != null && !(lat === 0 && lon === 0);
  return {
    id, rel, folder, size: st.size, mtime: Math.round(st.mtimeMs), w, h, aspect: +(w / h).toFixed(3),
    ...(wt ? { exWall: wallMin(wt) } : {}), ...(exOff != null ? { exOff } : {}),
    ...(gps ? { lat: +lat!.toFixed(6), lon: +lon!.toFixed(6) } : {}), model: ex.Model ? String(ex.Model).trim() : undefined,
    brightness: px.brightness, saturation: px.saturation, sharpness: px.sharpness, dhash: px.dhash, hex: px.palette[0]?.hex ?? '#888888',
  };
}

/** 실행마다: 폴더 옵션과 EXIF 시간대로 UTC 계산 */
function timeOf(r: Rec, tz: string, offsets: Map<string, number>, shifts: Map<string, number>) {
  r.utc = r.wall = r.offsetSrc = undefined;
  if (r.exWall == null) return;
  // --offset·--shift 의 이름은 하위 폴더 이름이나 기종(EXIF Model)과 맞춘다. 폰 사진이 한 폴더에 섞여 있어도 기종으로 나눌 수 있다
  const pick = (m: Map<string, number>) => (m.has(r.folder) ? m.get(r.folder) : r.model && m.has(r.model) ? m.get(r.model) : undefined);
  const off = pick(offsets), w = r.exWall + (pick(shifts) ?? 0); r.wall = w;
  if (off != null) { r.utc = w - off; r.offsetSrc = 'option'; }
  else if (r.exOff != null) { r.utc = w - r.exOff; r.offsetSrc = 'exif'; }
  else { r.utc = toUtc(w, tz); r.offsetSrc = 'assumed'; }
}

/* ---------- 2. 정차지 배정 ---------- */
type Win = { s: PlanStop; tz: string; t0: number; t1: number };
const windows = (plan: Plan): Win[] => plan.stops.map((s) => {
  const tz = s.tz ?? plan.tz;
  return { s, tz, t0: toUtc(wallMin(`${s.date}T${s.from ?? '00:00'}`), tz), t1: toUtc(wallMin(`${s.date}T${s.to ?? '23:59'}`), tz) };
});
export function assign(recs: Rec[], plan: Plan) {
  const ws = windows(plan), PAD = 30, NEAR = 60, REVISIT = 120;
  /** 시간대 정보가 없는 사진은 그 정차지의 시간대로 본 시각을 쓴다(예: 한국에서 찍은 공항 사진) */
  const utcFor = (r: Rec, w: Win) => (r.offsetSrc === 'assumed' ? toUtc(r.wall!, w.tz) : r.utc!);
  const inWin = (r: Rec, w: Win, pad = 0) => { const u = utcFor(r, w); return u >= w.t0 - pad && u <= w.t1 + pad; };
  const dist = (r: Rec, w: Win) => km({ lat: r.lat!, lon: r.lon! }, { lat: w.s.lat!, lon: w.s.lon! });
  const take = (r: Rec, w: Win, how: Rec['how']) => {
    r.stop = w.s.key; r.how = how;
    if (r.offsetSrc === 'assumed') { r.utc = utcFor(r, w); if (w.tz !== plan.tz) r.offsetSrc = 'stop'; }
  };
  for (const r of recs) {
    r.stop = undefined; r.how = undefined;
    if (r.utc == null) continue;
    const today = ws.filter((w) => fmt(toWall(utcFor(r, w), w.tz)).slice(0, 10) === w.s.date);
    if (!today.length) continue; // 여행 날짜 밖
    const hasGps = r.lat != null, coord = (w: Win) => w.s.lat != null && w.s.lon != null;
    if (hasGps) {
      // 반경 안의 정차지. 같은 곳을 하루에 두 번 간 경우를 위해 시각이 가까운 쪽(창 ±2시간)을 먼저 본다
      const near = today.filter((w) => coord(w) && dist(r, w) <= (w.s.radiusKm ?? 1));
      const timed = near.filter((w) => inWin(r, w, REVISIT));
      const pick = (timed.length ? timed : near).sort((a, b) => dist(r, a) - dist(r, b))[0];
      if (pick) { take(r, pick, 'gps'); continue; }
    }
    // 시각으로: 좌표 없는 정차지 → 창 안의 정차지(GPS가 있으면 반경의 3배까지 실내 오차로 봐 줌) → 앞뒤 30분 여유
    const free = today.filter((w) => !coord(w));
    const okPlace = (w: Win) => !hasGps || !coord(w) || dist(r, w) <= 3 * (w.s.radiusKm ?? 1);
    const tw = free.find((w) => inWin(r, w)) ?? today.find((w) => inWin(r, w) && okPlace(w))
      ?? free.find((w) => inWin(r, w, PAD)) ?? (hasGps ? undefined : today.find((w) => inWin(r, w, PAD)));
    if (tw) { take(r, tw, 'time'); continue; }
    if (!hasGps) {
      let best: Win | undefined, bd = 1e9;
      for (const w of today) { const u = utcFor(r, w), d = u < w.t0 ? w.t0 - u : u - w.t1; if (d < bd) { bd = d; best = w; } }
      if (best && bd <= NEAR) { take(r, best, 'near-time'); continue; }
    }
    r.stop = `${fmt(toWall(r.utc, plan.tz)).slice(0, 10)}-기타`; r.how = 'other';
  }
  // 어느 정차지에도 맞지 않은 사진 중, 두 정차지 사이(앞 정차지 시작 ~ 다음 정차지 끝)에 찍은 것은 그 구간의 이동 중 사진으로 본다
  // 같은 날의 이웃한 두 정차지 사이만 본다(밤사이·숙소 사진은 기타로 남는다). 위치가 있으면 두 정차지 사이 길에서 많이 벗어나지 않아야 하고
  // (돌아가는 거리 ≤ 1km 또는 두 정차지 거리의 절반), 그중 가장 덜 돌아가는 구간. 위치가 없으면 경계 시각 앞뒤 1시간 안에서 가장 가까운 구간
  for (const r of recs) {
    if (r.how !== 'other') continue;
    let best = -1, bs = Infinity; const u = r.utc!, hasGps = r.lat != null;
    for (let i = 0; i + 1 < ws.length; i++) {
      const a = ws[i], b = ws[i + 1];
      if (a.s.date !== b.s.date || u < a.t0 || u > b.t1) continue;
      if (hasGps) {
        if (a.s.lat == null || b.s.lat == null) continue;
        const ab = km({ lat: a.s.lat, lon: a.s.lon! }, { lat: b.s.lat, lon: b.s.lon! }), detour = dist(r, a) + dist(r, b) - ab;
        if (detour > Math.max(1, ab * 0.5)) continue;
        if (detour < bs) { bs = detour; best = i; }
      } else {
        const gap = Math.abs(u - b.t0); if (gap > 60) continue;
        if (gap < bs) { bs = gap; best = i; }
      }
    }
    if (best >= 0) { r.stop = transitKey(ws[best].s.key); r.how = 'transit'; }
  }
}
/** 정차지 key 다음 구간(다음 정차지까지)의 이동 중 사진 묶음 이름 */
export const transitKey = (k: string) => `${k}~이동`;
/** 정차지와 그 다음 이동 구간을 일정 순서대로 */
const stopKeys = (plan: Plan) => plan.stops.flatMap((s) => [s.key, transitKey(s.key)]);

/* ---------- 3. 화질·연사 정리 + 추천 컷 ---------- */
export function rank(recs: Rec[], perStop: number) {
  for (const r of recs) { r.score = r.group = r.rep = r.reject = undefined; }
  const raw: RawPhoto[] = recs.filter((r) => r.utc != null && r.stop).map((r) => ({
    id: r.id, file: r.rel, width: r.w, height: r.h, aspect: r.aspect, DateTimeOriginal: fmtS(r.utc!), timeSource: 'exif',
    brightness: r.brightness, saturation: r.saturation, sharpness: r.sharpness, dhash: r.dhash,
  }));
  const { dated } = normalize(raw), byId = new Map(recs.map((r) => [r.id, r]));
  for (const p of dated) byId.get(p.id)!.score = p.score;
  const auto: Record<string, number[]> = {}, stops = new Map<string, Photo[]>();
  for (const p of dated) { const k = byId.get(p.id)!.stop!; (stops.get(k) ?? stops.set(k, []).get(k)!).push(p); }
  // 흐림: 점수(상대값)가 낮거나, 선명도가 전체 중앙값의 10% 아래
  const sh = dated.map((p) => p.sharpness ?? 0).sort((a, b) => a - b), med = sh[Math.floor(sh.length / 2)] ?? 0;
  let g = 0;
  for (const [k, ps] of stops) {
    ps.sort((a, b) => a.t - b.t || a.id - b.id);
    const { reps } = groupBursts(ps);
    for (const p of ps) {
      const r = byId.get(p.id)!; r.group = g + p.group!; r.rep = reps.has(p.id);
      r.reject = r.brightness < 0.08 ? 'dark' : r.brightness > 0.95 ? 'bright' : p.score < 0.25 || (p.sharpness ?? 0) < med * 0.1 ? 'blur' : undefined;
    }
    g += ps.length;
    if (k.endsWith('-기타')) continue;
    auto[k] = spread(ps.filter((p) => byId.get(p.id)!.rep && !byId.get(p.id)!.reject), k.endsWith('~이동') ? Math.min(2, perStop) : perStop).map((p) => p.id); // 이동 중 사진은 구간마다 2장(영상에는 구간당 최대 3장)
  }
  return auto;
}
/** 시간 구간마다 점수 높은 1장, 가로·세로 섞기 */
function spread(pool: Photo[], n: number): Photo[] {
  if (pool.length <= n) return pool;
  const out: Photo[] = [], size = pool.length / n;
  for (let i = 0; i < n; i++) { const part = pool.slice(Math.floor(i * size), Math.floor((i + 1) * size)); out.push(part.reduce((a, b) => (b.score > a.score ? b : a))); }
  const port = (p: Photo) => (p.aspect ?? 1.5) < 1;
  if (out.every(port) || out.every((p) => !port(p))) {
    const alt = pool.filter((p) => port(p) !== port(out[0]) && !out.includes(p)).sort((a, b) => b.score - a.score)[0];
    if (alt) { const worst = out.reduce((a, b) => (b.score < a.score ? b : a)); out[out.indexOf(worst)] = alt; out.sort((a, b) => a.t - b.t); }
  }
  return out;
}

/* ---------- 고른 컷: picks.json + picks\<정차지>\ 사본 ---------- */
// picks\.made.json 에 scan 이 만든 사본 목록을 남긴다. 그 사본이 지워졌으면 사람이 뺀 것으로 본다.
// picks.json 에 직접 넣은 사진(사본 없음)은 그대로 쓴다.
type Made = Record<string, Record<string, string>>; // 정차지 → id → 파일 이름
function syncPicks(work: string): Record<string, number[]> {
  const picks = readJson<Record<string, number[]>>(path.join(work, 'picks.json'), {}), made = readJson<Made>(path.join(work, 'picks', '.made.json'), {});
  for (const [k, files] of Object.entries(made)) {
    const gone = new Set(Object.entries(files).filter(([, f]) => !fs.existsSync(path.join(work, 'picks', safe(k), f))).map(([id]) => Number(id)));
    if (gone.size && picks[k]) picks[k] = picks[k].filter((id) => !gone.has(id));
  }
  return picks;
}
function writePicks(work: string, picks: Record<string, number[]>, recs: Map<number, Rec>, root: string) {
  fs.writeFileSync(path.join(work, 'picks.json'), JSON.stringify(picks, null, 1));
  const pdir = path.join(work, 'picks'); fs.rmSync(pdir, { recursive: true, force: true }); fs.mkdirSync(pdir, { recursive: true });
  const made: Made = {};
  for (const [k, ids] of Object.entries(picks)) {
    const d = path.join(pdir, safe(k)); fs.mkdirSync(d, { recursive: true }); made[k] = {};
    for (const id of ids) { const r = recs.get(id); if (!r) continue; const f = `${id}_${path.basename(r.rel)}`; fs.copyFileSync(path.join(root, r.rel), path.join(d, f)); made[k][id] = f; }
  }
  fs.writeFileSync(path.join(pdir, '.made.json'), JSON.stringify(made));
}

/* ---------- 4. 콘택트시트 ---------- */
const COLS = 6, TILE = 316, HEAD = 36, PER = COLS * COLS;
const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);
async function sheets(recs: Rec[], plan: Plan, picks: Record<string, number[]>, work: string) {
  const dir = path.join(work, 'sheets'); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const map: Record<string, { stop: string; n: number; id: number; file: string; time: string; pick: boolean }[]> = {};
  const order = [...stopKeys(plan), ...new Set(recs.filter((r) => r.stop?.endsWith('-기타')).map((r) => r.stop!))];
  const tzOf = (k: string) => plan.stops.find((s) => s.key === k || transitKey(s.key) === k)?.tz ?? plan.tz;
  for (const k of order) {
    const pool = recs.filter((r) => r.stop === k && r.rep && !r.reject).sort((a, b) => a.utc! - b.utc!);
    for (let s = 0; s * PER < pool.length; s++) {
      const part = pool.slice(s * PER, (s + 1) * PER), name = `${safe(k)}-${s + 1}.jpg`, rows = Math.ceil(part.length / COLS);
      const W = COLS * TILE, H = HEAD + rows * TILE, comps: { input: Buffer; left: number; top: number }[] = [], list: (typeof map)[string] = (map[name] = []);
      comps.push({ input: Buffer.from(`<svg width="${W}" height="${HEAD}"><rect width="100%" height="100%" fill="#28163B"/><text x="12" y="25" font-family="Arial, sans-serif" font-size="20" fill="#ffffff">${esc(k)}  ${s + 1}/${Math.ceil(pool.length / PER)}  (${pool.length})</text></svg>`), left: 0, top: 0 });
      for (const [i, r] of part.entries()) {
        const n = s * PER + i + 1, x = (i % COLS) * TILE, y = HEAD + Math.floor(i / COLS) * TILE, pick = picks[k]?.includes(r.id) ?? false;
        const time = fmt(toWall(r.utc!, tzOf(k))).slice(11, 16), img = await sharp(path.join(work, 'thumbs', `${tid(r.id)}.jpg`)).resize(TILE - 8, TILE - 8, { fit: 'contain', background: '#F3F0F7' }).toBuffer();
        comps.push({ input: img, left: x + 4, top: y + 4 });
        comps.push({ input: Buffer.from(`<svg width="${TILE}" height="${TILE}">${pick ? `<rect x="2" y="2" width="${TILE - 4}" height="${TILE - 4}" fill="none" stroke="#F2C230" stroke-width="6"/>` : ''}<rect x="4" y="4" width="118" height="30" fill="#ffffff" fill-opacity="0.85"/><text x="10" y="26" font-family="Arial, sans-serif" font-size="20" font-weight="bold" fill="#28163B">${n} ${time}</text></svg>`), left: x, top: y });
        list.push({ stop: k, n, id: r.id, file: r.rel, time, pick });
      }
      await sharp({ create: { width: W, height: H, channels: 3, background: '#F3F0F7' } }).composite(comps).jpeg({ quality: 80 }).toFile(path.join(dir, name));
    }
  }
  fs.writeFileSync(path.join(dir, 'sheets.json'), JSON.stringify(map, null, 1));
  return Object.keys(map).length;
}

/* ---------- 옵션 ---------- */
function folderOpts() {
  const offsets = new Map<string, number>(), shifts = new Map<string, number>();
  for (const o of args('offset')) { const [f, v] = o.split('='); const m = parseOff(v ?? ''); if (!f || m == null) throw new Error(`--offset 형식: 폴더=+09:00 (받은 값: ${o})`); offsets.set(f, m); }
  for (const o of args('shift')) { const [f, v] = o.split('='); const m = Number(v); if (!f || !v || !Number.isFinite(m)) throw new Error(`--shift 형식: 폴더=분, 예: 가족폰=-5 (받은 값: ${o})`); shifts.set(f, m); }
  return { offsets, shifts };
}

/* ---------- scan ---------- */
async function scan() {
  const photos = path.resolve(arg('photos')!), work = path.resolve(arg('out')!), plan: Plan = JSON.parse(fs.readFileSync(arg('plan')!, 'utf8'));
  const { offsets, shifts } = folderOpts();
  const thumbs = path.join(work, 'thumbs'); fs.mkdirSync(thumbs, { recursive: true });
  const idxFile = path.join(work, 'index.json'), oldIdx = readJson<{ version?: number; photos: Rec[] }>(idxFile, { photos: [] });
  const cache = new Map(oldIdx.version === INDEX_VERSION ? oldIdx.photos.map((r) => [r.rel, r]) : []), files = walk(photos, work).sort();
  const skipped = files.filter((f) => SKIP.test(f)), heic = skipped.filter((f) => /\.hei[cf]$/i.test(f)).length, todo = files.filter((f) => EXT.test(f));
  const recs: Rec[] = [], failed: string[] = []; let nextId = oldIdx.photos.reduce((m, r) => Math.max(m, r.id + 1), 0), next = 0, done = 0;
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const k = next++; if (k >= todo.length) return;
      const rel = todo[k], abs = path.join(photos, rel), st = fs.statSync(abs), c = cache.get(rel);
      if (c && c.size === st.size && c.mtime === Math.round(st.mtimeMs) && fs.existsSync(path.join(thumbs, `${tid(c.id)}.jpg`))) recs.push({ ...c });
      else { try { recs.push(await readOne(abs, rel, c?.id ?? nextId++, thumbs)); } catch (e: any) { failed.push(`${rel}: ${String(e?.message ?? e).slice(0, 80)}`); } }
      if (++done % 50 === 0) process.stdout.write(`\r  분석 ${done}/${todo.length}`);
    }
  }));
  process.stdout.write(`\r  분석 ${done}/${todo.length} (${((Date.now() - t0) / 1000).toFixed(0)}초)\n`);
  recs.sort((a, b) => a.id - b.id);
  for (const r of recs) timeOf(r, plan.tz, offsets, shifts);
  assign(recs, plan);
  const auto = rank(recs, Number(arg('picks') ?? 5)), byId = new Map(recs.map((r) => [r.id, r]));
  // 이미 고친 선택(picks.json, picks 폴더에서 지운 사진)은 그대로 둔다. --repick 이면 새로 추천
  const keep = !process.argv.includes('--repick') && fs.existsSync(path.join(work, 'picks.json'));
  // 사람이 고친 정차지만 유지한다: 지난번 추천(.auto.json)과 그대로 같거나, 남은 사진이 하나도 없으면 새 추천을 쓴다
  const prev = keep ? syncPicks(work) : {}, lastAuto = readJson<Record<string, number[]>>(path.join(work, 'picks', '.auto.json'), {}), picks: Record<string, number[]> = {};
  const same = (a: number[] = [], b: number[] = []) => a.length === b.length && a.every((v, i) => v === b[i]);
  let kept = 0;
  for (const key of stopKeys(plan)) {
    const mine = (prev[key] ?? []).filter((id) => byId.get(id)?.stop === key);
    const edited = keep && key in prev && !same(prev[key], lastAuto[key]) && mine.length > 0;
    const v = edited ? mine : (auto[key] ?? []); if (v.length || !key.endsWith('~이동')) picks[key] = v; if (edited) kept++;
  }
  fs.writeFileSync(idxFile, JSON.stringify({ version: INDEX_VERSION, root: photos, tz: plan.tz, photos: recs }));
  writePicks(work, picks, byId, photos);
  fs.writeFileSync(path.join(work, 'picks', '.auto.json'), JSON.stringify(auto));
  const nSheets = await sheets(recs, plan, picks, work);
  // 보고서
  const lines = [`사진 ${files.length}개 중 분석 ${recs.length}장, 실패 ${failed.length}장, 건너뜀 ${skipped.length}개${heic ? ` (HEIC ${heic}개는 읽지 못하니 JPG로 바꿔 넣으세요)` : ''}`];
  const noTime = recs.filter((r) => r.utc == null).length, out = recs.filter((r) => r.utc != null && !r.stop).length, assumed = recs.filter((r) => r.offsetSrc === 'assumed').length;
  lines.push(`촬영 시각 없음 ${noTime}장, 여행 날짜 밖 ${out}장, 시간대 정보가 없어 계획표 시간대로 본 사진 ${assumed}장`);
  const models = new Map<string, number>(); for (const r of recs) models.set(r.model ?? '(기종 없음)', (models.get(r.model ?? '(기종 없음)') ?? 0) + 1);
  lines.push(`기종: ${[...models].map(([m, n]) => `${m} ${n}장`).join(', ')}  (--shift "기종=분" 으로 폰별 시계를 맞출 수 있음)`);
  if (kept) lines.push(`직접 고친 정차지 ${kept}곳은 선택을 유지했습니다 (새로 추천하려면 --repick)`);
  lines.push('', '정차지 | 전체 | 위치로 | 시각으로 | 연사·중복 제외 | 흐림·노출 제외 | 시트 후보 | 고른 컷');
  const keys = [...stopKeys(plan), ...new Set(recs.filter((r) => r.stop?.endsWith('-기타')).map((r) => r.stop!))];
  for (const k of keys) {
    const ps = recs.filter((r) => r.stop === k);
    if (k.endsWith('~이동') && !ps.length) continue;
    lines.push(`${k} | ${ps.length} | ${ps.filter((r) => r.how === 'gps').length} | ${ps.filter((r) => r.how === 'time' || r.how === 'near-time').length} | ${ps.filter((r) => !r.rep).length} | ${ps.filter((r) => r.rep && r.reject).length} | ${ps.filter((r) => r.rep && !r.reject).length} | ${picks[k]?.length ?? 0}`);
  }
  const empty = plan.stops.filter((s) => !picks[s.key]?.length).map((s) => s.key);
  if (empty.length) lines.push('', `고른 사진이 없는 정차지: ${empty.join(', ')}`);
  if (failed.length) lines.push('', '읽지 못한 파일:', ...failed.slice(0, 30));
  if (skipped.length) lines.push('', `건너뛴 파일 예: ${skipped.slice(0, 5).join(', ')}`);
  lines.push('', `콘택트시트 ${nSheets}장 → ${path.join(work, 'sheets')}`);
  fs.writeFileSync(path.join(work, 'report.txt'), lines.join('\n'));
  console.log(lines.join('\n'));
}

/* ---------- export ---------- */
async function exportTrip() {
  const work = path.resolve(arg('out')!), plan: Plan = JSON.parse(fs.readFileSync(arg('plan')!, 'utf8'));
  const idx = readJson<{ root?: string; photos: Rec[] }>(path.join(work, 'index.json'), { photos: [] }), byId = new Map(idx.photos.map((r) => [r.id, r]));
  if (!idx.photos.length) throw new Error('index.json 이 없습니다. 먼저 scan 을 실행하세요');
  const picks = syncPicks(work), root = arg('photos') ? path.resolve(arg('photos')!) : idx.root;
  const made = readJson<Made>(path.join(work, 'picks', '.made.json'), {}), media = path.join(work, 'media');
  fs.rmSync(media, { recursive: true, force: true }); fs.mkdirSync(media, { recursive: true }); // 매번 새로 만든다(원본이 바뀌었을 수 있음)
  const stops: Stop[] = [], planIdx: number[] = [], warn: string[] = [], subs: string[] = [], needed: PlanStop[] = [];
  // 그림 파일 찾기: 대소문자, 확장자가 두 번 붙은 이름(d4-flight.png.png), 내려받기 번호(d4-flight (1).png)도 받아 준다
  const sdir0 = path.join(work, 'substitutes'), subFiles = fs.existsSync(sdir0) ? fs.readdirSync(sdir0).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)) : [], usedSub = new Set<string>();
  const subFor = (key: string) => {
    const k = safe(key).toLowerCase(), f = subFiles.find((x) => { const b = x.toLowerCase().replace(/(\.(png|jpe?g|webp))+$/i, '').replace(/\s*\(\d+\)$/, ''); return b === k; });
    if (f) { usedSub.add(f); return path.join(sdir0, f); }
  };
  /** 영상용 사본(긴 변 2000px). picks 폴더 사본이 있으면 그것을, 없으면 원본을 쓴다. 메타데이터(위치 포함)는 기본으로 빠진다 */
  const mediaOf = async (r: Rec, key: string) => {
    const src = `media/tr_${tid(r.id)}.jpg`, f = made[key]?.[r.id], copy = f ? path.join(work, 'picks', safe(key), f) : undefined;
    const abs = copy && fs.existsSync(copy) ? copy : root ? path.join(root, r.rel) : undefined;
    if (!abs || !fs.existsSync(abs)) throw new Error(`원본을 찾을 수 없습니다: ${r.rel} (--photos <사진 폴더>를 주세요)`);
    await sharp(fs.readFileSync(abs), { failOn: 'none' }).rotate().resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 86 }).toFile(path.join(work, src));
    return src;
  };
  for (const [si, s] of plan.stops.entries()) {
    const ids = (picks[s.key] ?? []).filter((id) => byId.get(id)?.utc != null);
    const rs = ids.map((id) => byId.get(id)!).sort((a, b) => a.utc! - b.utc!), tz = s.tz ?? plan.tz;
    const gps = idx.photos.filter((r) => r.stop === s.key && r.lat != null);
    const lat = s.lat ?? (gps.length ? gps.reduce((a, r) => a + r.lat!, 0) / gps.length : undefined), lon = s.lon ?? (gps.length ? gps.reduce((a, r) => a + r.lon!, 0) / gps.length : undefined);
    if (lat == null || lon == null) { warn.push(`${s.key}: 좌표가 없어 뺌 (plan.json 에 lat·lon 을 넣으세요)`); if (!rs.length) needed.push({ ...s, noCoord: true } as any); continue; }
    if (!rs.length) {
      // 사진이 없는 곳: work\substitutes\<정차지>.png(.jpg) 그림이 있으면 그 그림을 '그림' 표시와 함께 한 장 넣는다
      const sub = subFor(s.key);
      if (sub) {
        const src = `media/sub_${safe(s.key)}.jpg`, img = sharp(fs.readFileSync(sub), { failOn: 'none' }).rotate().flatten({ background: '#ffffff' }).resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }); // 투명 PNG는 흰 바탕
        const meta = await img.clone().jpeg({ quality: 88 }).toFile(path.join(work, src)), at = `${s.date}T${s.from ?? s.to ?? '12:00'}`;
        const line = [s.from ? `${s.from} 도착` : '', s.note ?? ''].filter(Boolean).join(' · ') || (s.caption ?? s.sub ?? '');
        stops.push({ name: s.name, sub: s.caption ?? s.sub ?? '', lat: +lat.toFixed(5), lon: +lon.toFixed(5), arrive: at, tz,
          photos: [{ src, aspect: +(meta.width / meta.height).toFixed(3), time: s.from ?? '', date: '', wd: '', hex: '#888888', exif: '', model: '', fy: 0.5, fx: 0.5, cap: { chip: '그림', title: s.name, sub: line } }] });
        planIdx.push(si); subs.push(s.key); continue;
      }
      needed.push(s);
      // 그림도 없으면 이름만 보여 준다. 바로 앞 정차지와 300m 안이면 지도에서 구분되지 않으니 뺀다
      const last = stops.at(-1);
      if (last && km(last, { lat, lon }) < 0.3) { warn.push(`${s.key}: 고른 사진이 없고 앞 정차지(${last.name})와 가까워 뺌 (그림을 넣으면 나옵니다)`); continue; }
      stops.push({ name: s.name, sub: s.caption ?? s.sub ?? '', lat: +lat.toFixed(5), lon: +lon.toFixed(5), arrive: `${s.date}T${s.from ?? s.to ?? '12:00'}`, tz, photos: [] });
      planIdx.push(si); warn.push(`${s.key}: 고른 사진이 없어 이름만 나옵니다`); continue;
    }
    const specs: PhotoSpec[] = [];
    for (const [i, r] of rs.entries()) {
      const src = await mediaOf(r, s.key), time = fmt(toWall(r.utc!, tz)).slice(11, 16);
      specs.push({ src, aspect: r.aspect, time, date: '', wd: '', hex: r.hex, exif: '', model: r.model ?? '', fy: 0.42, fx: 0.5, cap: { chip: time, title: i === 0 ? s.name : '', sub: i === 0 ? (s.caption ?? s.sub ?? '') : '' } });
    }
    stops.push({ name: s.name, sub: s.caption ?? s.sub ?? '', lat: +lat.toFixed(5), lon: +lon.toFixed(5), arrive: fmt(toWall(rs[0].utc!, tz)), depart: fmt(toWall(rs.at(-1)!.utc!, tz)), tz, photos: specs });
    planIdx.push(si);
  }
  // 사진이 없는 정차지의 시각은 계획표의 추정값이라, 앞뒤 정차지의 실제(사진) 시각 사이로 맞춘다(같은 시간대일 때)
  for (let i = 0; i < stops.length; i++) {
    const st = stops[i]; if (st.photos.length) continue;
    const p = stops[i - 1], n = stops[i + 1], same = (o?: Stop) => !!o && (o.tz ?? plan.tz) === (st.tz ?? plan.tz);
    if (same(p) && st.arrive < (p!.depart ?? p!.arrive)) st.arrive = p!.depart ?? p!.arrive;
    if (same(n) && st.arrive > n!.arrive) st.arrive = n!.arrive;
  }
  // 이동수단: 다음에 남은 정차지로 들어가는 구간의 계획표 이동수단(중간 정차지가 빠졌으면 빠진 곳 중 가장 뒤에 적힌 값)
  const modeOverride: Record<number, Mode> = {};
  for (let i = 0; i < stops.length - 1; i++) {
    const a = planIdx[i], b = planIdx[i + 1];
    let m: Mode | undefined; for (let k = b - 1; k >= a && !m; k--) m = plan.stops[k].mode;
    if (!m && b !== a + 1 && km(stops[i], stops[i + 1]) > 1.5) m = 'train';
    if (m) modeOverride[i] = m;
  }
  // 이동 중 사진: 구간마다 GPS 점(build:travel 이 이동수단을 판정하고 경로를 그 점들로 그린다)과 고른 사진(지도 장면에 띄운다)
  const transit: NonNullable<TravelProps['transit']> = {};
  const utcOf = (st: Stop, w: string) => toUtc(wallMin(w), st.tz ?? plan.tz);
  for (let i = 0; i < stops.length - 1; i++) {
    const keys = new Set<string>(); for (let k = planIdx[i]; k < planIdx[i + 1]; k++) keys.add(transitKey(plan.stops[k].key));
    const t0 = utcOf(stops[i], stops[i].depart ?? stops[i].arrive), t1 = utcOf(stops[i + 1], stops[i + 1].arrive);
    const group = idx.photos.filter((r) => r.stop && keys.has(r.stop) && r.utc != null).sort((a, b) => a.utc! - b.utc!);
    const pts: [number, number, number][] = [];
    for (const r of group) if (r.lat != null) { const last = pts.at(-1); if (!last || km({ lat: last[1], lon: last[0] }, r as any) >= 0.15) pts.push([r.lon!, r.lat!, Math.round(r.utc!)]); }
    const photos: NonNullable<TravelProps['transit']>[number]['photos'] = [];
    for (const key of keys) for (const id of picks[key] ?? []) {
      const r = byId.get(id); if (!r || r.utc == null) continue;
      const wall = r.exOff != null ? r.utc + r.exOff : toWall(r.utc, stops[i].tz ?? plan.tz); // 사진에 시간대가 있으면 찍은 곳의 시각
      photos.push({ src: await mediaOf(r, key), aspect: r.aspect, time: fmt(wall).slice(11, 16), f: t1 > t0 ? Math.max(0, Math.min(1, (r.utc - t0) / (t1 - t0))) : 0.5, ...(r.lat != null ? { lat: r.lat, lon: r.lon } : {}) });
    }
    photos.sort((a, b) => a.f - b.f); photos.splice(3); // 영상에는 구간당 최대 3장
    if (pts.length || photos.length) transit[i] = { t0, t1, pts, photos };
  }
  const props: TravelProps = {
    info: { kicker: plan.kicker ?? 'TRAVEL LOG', title: plan.title, sub: plan.sub ?? '', range: plan.range ?? '' },
    colors: { accent: '#ff6b4a', light: '#efe9dc', ink: '#0f2a35', ocean: '#0f2b36', land: '#e8e0cf', ...(plan.colors ?? {}) }, // 기본값은 여행 모드와 같다
    stops, ...(Object.keys(modeOverride).length ? { modeOverride } : {}), ...(Object.keys(transit).length ? { transit } : {}),
  };
  fs.writeFileSync(path.join(work, 'trip.json'), JSON.stringify(props, null, 1));
  console.log(`정차지 ${stops.length}곳, 사진 ${stops.reduce((a, s) => a + s.photos.length, 0)}장, 이동 중 사진 ${Object.values(transit).reduce((a, t) => a + t.photos.length, 0)}장 → ${path.join(work, 'trip.json')}`);
  for (const w of warn) console.log(`[주의] ${w}`);
  // 그림 카드가 필요한 곳 목록: 이 파일을 보고 그림을 만들어 work\substitutes\<key>.png 로 넣으면 다음 export 때 들어간다
  const sdir = path.join(work, 'substitutes'); fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, 'needed.json'), JSON.stringify(needed.map((s: any) => ({ key: safe(s.key), file: `${safe(s.key)}.png`, name: s.name, date: s.date, from: s.from, note: s.note, lat: s.lat, lon: s.lon, ...(s.noCoord ? { 좌표: '없음: plan.json 에 lat·lon 을 넣어야 그림과 함께 지도에 나옵니다' } : {}) })), null, 1));
  if (subs.length) console.log(`그림 카드 ${subs.length}곳: ${subs.join(', ')}`);
  const unused = subFiles.filter((f) => !usedSub.has(f));
  if (unused.length) console.log(`[주의] 쓰지 않은 그림 파일: ${unused.join(', ')} (파일 이름이 needed.json 의 file 과 같아야 합니다. 사진이 있는 곳의 그림은 쓰지 않습니다)`);
  if (needed.length) console.log(`사진도 그림도 없는 곳 ${needed.length}곳 → ${path.join(sdir, 'needed.json')} (그림을 ${path.join(sdir, "<key>.png")} 로 넣고 export 를 다시 돌리면 들어갑니다)`);
}

/* ---------- plan: 여행 앱 일정 → plan.json ---------- */
async function planCmd() {
  const out = path.resolve(arg('out')!), keep = fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out, 'utf8')) as Plan) : undefined;
  const { plan, notes } = planFromApp(await loadApp(arg('app')!), keep);
  fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(plan, null, 1));
  console.log(`앱 일정에서 정차지 ${plan.stops.length}곳 → ${out}`);
  for (const s of plan.stops) console.log(`  ${s.date.slice(5)} ${(s.from ?? '').padEnd(5)}~${(s.to ?? '').padEnd(5)} ${s.name}${s.lat == null ? ' (좌표 없음)' : ''}${s.mode ? ` → ${s.mode}` : ''}`);
  if (keep) console.log('이전 plan.json 의 제목·색·caption·이름·반경은 유지했습니다');
  for (const n of notes) console.log(`[참고] ${n}`);
}

const cmd = process.argv[2];
try {
  if (cmd === 'scan' && arg('photos') && arg('plan') && arg('out')) await scan();
  else if (cmd === 'export' && arg('plan') && arg('out')) await exportTrip();
  else if (cmd === 'plan' && arg('app') && arg('out')) await planCmd();
  else { console.error('사용: sort:photos -- plan --app <trip-manager 폴더> --out <plan.json> | scan --photos <폴더> --plan <plan.json> --out <작업 폴더> | export --plan <plan.json> --out <작업 폴더> [--photos <폴더>]'); process.exit(2); }
} catch (e: any) { console.error(`실패: ${e?.message ?? e}`); process.exit(1); }
