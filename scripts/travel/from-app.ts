// 여행 앱(trip-manager)의 일정 데이터(src/data/itinerary.ts, settings.ts)로 sort:photos 계획표(plan.json)를 만든다.
// 영상의 뼈대는 앱 일정이고, 사진은 그 정차지에 배정된다. 일정 데이터는 실행할 때 사용자 PC에서 읽기만 하고 이 저장소에 넣지 않는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Mode } from '../../src/travel/types.ts';
import type { Plan, PlanStop } from '../sort-photos.ts';

// 앱 타입 중 여기서 쓰는 부분만 (trip-manager src/data/types.ts)
type AppTime = { start?: string; end?: string; label?: string; ref?: string; tz?: string };
type AppPlace = { ko: string; coord?: [number, number]; coordApprox?: boolean };
type AppItem = {
  id: string; title: string; time: AppTime; place?: AppPlace | 'hotel'; transit?: { mode: string };
  plan?: 'A' | 'B'; optional?: boolean; completed?: boolean; skipped?: boolean; onlyIfNotDone?: string;
  lunch?: string; afterOnsen?: string; trimKey?: string; kidScore?: number;
};
type AppDay = { day: number; date: string; weekday: string; title: string; items: AppItem[] };
type Flight = { date: string; depAirport: string; depTime: string; depTz: string; arrAirport: string; arrTime: string; arrTz: string };
type AppData = {
  TRIP: { title: string; startDate: string; endDate: string };
  DAYS: AppDay[];
  // 대안 선택값은 여행 브랜치마다 이름이 다를 수 있다. 아는 것만 읽고, 없으면 그 대안을 거르지 않는다
  DEFAULT_SETTINGS: { outbound: Flight; inbound: Flight; saturdayPlan?: string; saturdayLunch?: string; saturdayAfterOnsen?: string; sundayTrim?: string };
  CONFIRMED?: { airportArriveGoal?: string; hotelLeaveGoal?: string };
};

/** 앱 폴더(저장소 루트) 또는 itinerary.ts 경로로 일정 데이터를 읽는다. TS 파일이라 esbuild 로 묶어서 불러온다 */
export async function loadApp(where: string): Promise<AppData> {
  const p = path.resolve(where);
  if (!fs.existsSync(p)) throw new Error(`앱 폴더를 찾을 수 없습니다: ${p}`);
  const isDir = fs.statSync(p).isDirectory(), dir = isDir ? path.join(p, 'src', 'data') : path.dirname(p);
  const itin = isDir ? path.join(dir, 'itinerary.ts') : p, settings = path.join(dir, 'settings.ts');
  for (const f of [itin, settings]) if (!fs.existsSync(f)) throw new Error(`앱 일정 파일이 없습니다: ${f} (trip-manager 저장소의 여행 브랜치를 받아 두세요)`);
  const { build } = await import('esbuild');
  const r = await build({ // resolveDir 기준 상대 경로라 Windows 드라이브 문자 문제가 없다
    stdin: { contents: `export { TRIP, DAYS } from './${path.basename(itin)}';\nexport * from './settings.ts';`, resolveDir: dir, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error',
  });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trip-app-')), 'app.mjs');
  fs.writeFileSync(tmp, r.outputFiles[0].text);
  try { return (await import(pathToFileURL(tmp).href)) as AppData; } finally { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); }
}

const MODE: Record<string, Mode> = { flight: 'plane', 'airport-mrt': 'train', mrt: 'train', tra: 'train', bus: 'car', taxi: 'car', walk: 'walk' };
/** 일정에 좌표가 없는 출발·도착 공항. 앱 설정에는 공항 이름만 있다 */
const AIRPORTS: Record<string, [number, number]> = {
  김해: [35.1796, 128.9382], 인천: [37.4602, 126.4407], 김포: [37.5583, 126.7906], 제주: [33.5113, 126.493], 대구: [35.8941, 128.6589], 청주: [36.7166, 127.499],
  타오위안: [25.0797, 121.2342], 쑹산: [25.0694, 121.5525], 송산: [25.0694, 121.5525], 가오슝: [22.5771, 120.3508],
};
const hm = (s: string) => (/^\d{1,2}:\d{2}$/.test(s) ? s.padStart(5, '0') : undefined);
const toMin = (s: string) => +s.slice(0, 2) * 60 + +s.slice(3, 5);
const ofMin = (m: number) => { const v = Math.round(m); return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
const km = (a: [number, number], b: [number, number]) => { const r = Math.PI / 180, dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r; const x = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLo / 2) ** 2; return 12742 * Math.asin(Math.sqrt(x)); };
const airportName = (n: string) => (/공항$/.test(n) ? n : `${n}공항`);
const DWELL = 90; // 시각이 없는 정차지의 기본 머문 시간(분)

/** 항목의 시각: start/end, ref(항공·출발 목표), 또는 문구 안의 HH:MM ("09:30~10:15" 는 범위, "15:00까지"·"15:00쯤 나옴" 은 끝) */
function timesOf(it: AppItem, app: AppData): { from?: string; to?: string; home: boolean } {
  const s = app.DEFAULT_SETTINGS, c = app.CONFIRMED ?? {}, t = it.time ?? {};
  const ref: Record<string, [string | undefined, boolean]> = {
    outboundDep: [s.outbound.depTime, s.outbound.depTz !== s.outbound.arrTz], outboundArr: [s.outbound.arrTime, false],
    inboundDep: [s.inbound.depTime, false], airportArrive: [c.airportArriveGoal, false], hotelLeave: [c.hotelLeaveGoal, false],
  };
  if (t.ref && ref[t.ref]) { const [v, home] = ref[t.ref]; return { from: v && hm(v), home }; }
  let from = t.start && hm(t.start), to = t.end && hm(t.end);
  if (!from && !to && t.label) {
    const range = /(\d{1,2}:\d{2})\s*[~\-–]\s*(\d{1,2}:\d{2})/.exec(t.label);
    if (range) { from = hm(range[1]); to = hm(range[2]); }
    else {
      const m = /(\d{1,2}:\d{2})(\s*(?:쯤\s*)?(?:까지|나옴))?/.exec(t.label); // 시각이 둘이어도 범위 표시가 없으면 첫 시각만 시작으로 본다
      if (m) { if (m[2]) to = hm(m[1]); else from = hm(m[1]); }
    }
  }
  return { from, to, home: !!t.tz && t.tz !== s.outbound.arrTz };
}

/** 화면에 보이는 일정만: 지난 후보(skipped)·고르지 않은 대안·다녀오지 않은 선택 일정은 뺀다 */
function visible(it: AppItem, app: AppData, done: Set<string>): boolean {
  const s = app.DEFAULT_SETTINGS;
  if (it.skipped) return false;
  if (it.plan && s.saturdayPlan && it.plan !== s.saturdayPlan) return false;
  if (it.lunch && s.saturdayLunch && it.lunch !== s.saturdayLunch) return false;
  if (it.afterOnsen && s.saturdayAfterOnsen && it.afterOnsen !== s.saturdayAfterOnsen) return false;
  if (it.trimKey && s.sundayTrim === it.trimKey) return false;
  if (it.onlyIfNotDone && done.has(it.onlyIfNotDone)) return false;
  if (it.optional && !it.completed) return false;
  return true;
}
/** 장소가 없는 완료 일정의 이름: "완료: 점심 · 식당 이름 (메모)" → "식당 이름" */
const cleanTitle = (t: string) => t.replace(/^완료\s*:\s*/, '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/^(아침|점심|저녁)\s*·\s*/, '').split(' · ')[0].trim();

type Group = {
  key: string; date: string; name: string; sub: string; coord?: [number, number]; approx?: boolean; from?: string; to?: string; tz?: string;
  inMode?: Mode; outMode?: Mode; done: boolean; flight?: boolean; airport?: boolean; score?: number;
};

export type FromAppResult = { plan: Plan; notes: string[] };
/** 앱 일정 → 계획표. 이웃한 같은 장소(150m 안, 또는 같은 이름) 일정은 한 정차지로 합친다 */
export function planFromApp(app: AppData, keep?: Plan): FromAppResult {
  const s = app.DEFAULT_SETTINGS, notes: string[] = [], dest = s.outbound.arrTz;
  const done = new Set(app.DAYS.flatMap((d) => d.items.filter((i) => i.completed).map((i) => i.id)));
  const groups: Group[] = [];
  const air = (name: string) => AIRPORTS[name.replace(/\s*(국제)?공항$/, '')];
  // 출발 공항(앱 일정에는 좌표가 없다)
  const o = s.outbound, dep = air(o.depAirport);
  if (dep) groups.push({ key: 'start-airport', date: o.date, name: airportName(o.depAirport), sub: '출발', coord: dep, from: ofMin(Math.max(0, toMin(o.depTime) - 150)), to: o.depTime, tz: o.depTz, done: true, airport: true });
  else notes.push(`출발 공항 ${o.depAirport}의 좌표를 몰라 뺐습니다`);
  const dayLabel = (d: AppDay) => `${d.day}일차 · ${+d.date.slice(5, 7)}/${+d.date.slice(8, 10)} ${d.weekday}`;
  for (const d of app.DAYS) {
    let pendingMode: Mode | undefined; // 이 날 안에서 다음 정차지로 가는 이동수단(전날 밤 숙소로 가는 이동은 넘기지 않는다)
    for (const it of d.items) {
      if (!visible(it, app, done)) continue;
      const tm = timesOf(it, app), flight = it.transit?.mode === 'flight', own = it.transit?.mode ? MODE[it.transit.mode] : undefined;
      let name: string | undefined, coord: [number, number] | undefined, approx = false;
      if (it.place && it.place !== 'hotel') { name = it.place.ko; coord = it.place.coord; approx = !!it.place.coordApprox; }
      else if (!it.place && it.completed && !/→/.test(it.title)) name = cleanTitle(it.title);
      const prev = groups.at(-1);
      if (flight) {
        // 항공 일정의 장소는 도착 공항. 시각은 도착 시각으로 쓴다. 탑승 전까지는 앞 정차지(공항)에 있었던 것으로 본다
        const f = d.date === s.inbound.date ? s.inbound : s.outbound;
        if (prev && prev.date === f.date && (prev.tz ?? dest) === f.depTz && !prev.to) prev.to = f.depTime;
        groups.push({ key: it.id, date: f.date, name: airportName(f.arrAirport), sub: '도착', coord: coord ?? air(f.arrAirport), approx, from: f.arrTime, to: ofMin(Math.min(1439, toMin(f.arrTime) + 90)), tz: f.arrTz, inMode: 'plane', done: true, flight: true, airport: true });
        pendingMode = undefined; continue;
      }
      if (tm.home) { pendingMode = undefined; continue; } // 출발 전 자국에서의 일정(집에서 출발 등)
      if (own && !pendingMode) pendingMode = own;
      if (!name) { // 숙소·이동 일정: 정차지는 아니지만 앞 정차지의 끝 시각이 된다
        if (prev && prev.date === d.date && !prev.to && tm.from) prev.to = tm.from;
        continue;
      }
      const same = prev && prev.date === d.date && !prev.flight && (prev.name === name || (prev.coord && coord && km(prev.coord, coord) <= 0.15));
      if (same) {
        prev.done ||= !!it.completed; if (it.kidScore != null) prev.score = Math.max(prev.score ?? 0, it.kidScore);
        if (tm.from && !prev.from) prev.from = tm.from;
        if (tm.to) prev.to = tm.to; else if (tm.from && prev.to && toMin(tm.from) > toMin(prev.to)) prev.to = undefined;
        if (!prev.coord && coord) { prev.coord = coord; prev.approx = approx; }
        continue;
      }
      if (prev && prev.date === d.date && !prev.to && tm.from) prev.to = tm.from;
      // 바로 앞 정차지와 300m 안인데 이동수단이 적혀 있으면, 그 이동은 여기서 '떠나는' 방법이다(예: 역 ATM에 들른 뒤 지하철)
      const leaving = !!own && !/→/.test(it.title) && !!prev?.coord && !!coord && km(prev.coord!, coord) < 0.3;
      groups.push({ key: it.id, date: d.date, name, sub: dayLabel(d), coord, approx, from: tm.from, to: tm.to, inMode: leaving ? undefined : pendingMode, outMode: leaving ? own : undefined, done: !!it.completed, ...(it.kidScore != null ? { score: it.kidScore } : {}) });
      pendingMode = undefined;
    }
  }
  // 도착 공항: 귀국편 일정에 장소가 없으면 설정의 귀국편으로 만든다
  const ib = s.inbound, last = groups.at(-1);
  if (!last?.flight || last.date !== ib.date) {
    const arr = air(ib.arrAirport);
    if (arr) groups.push({ key: 'end-airport', date: ib.date, name: airportName(ib.arrAirport), sub: '도착', coord: arr, from: ib.arrTime, to: ofMin(Math.min(1439, toMin(ib.arrTime) + 90)), tz: ib.arrTz, inMode: 'plane', done: true, flight: true, airport: true });
    else notes.push(`도착 공항 ${ib.arrAirport}의 좌표를 몰라 뺐습니다`);
  }
  // 시각이 빠진 정차지: 같은 날·같은 시간대의 앞뒤 시각 사이를 고르게 나눈다. 뒤에 시각이 없으면 한 곳에 90분씩
  const tzOf = (g: Group) => g.tz ?? dest;
  for (let i = 0; i < groups.length; ) {
    let j = i; while (j + 1 < groups.length && groups[j + 1].date === groups[i].date && tzOf(groups[j + 1]) === tzOf(groups[i])) j++;
    const run = groups.slice(i, j + 1), st: (number | undefined)[] = run.map((g) => (g.from ? toMin(g.from) : undefined));
    for (let k = 0; k < run.length; k++) {
      if (st[k] != null) continue;
      let a = k - 1; while (a >= 0 && st[a] == null) a--;
      let b = k + 1; while (b < run.length && st[b] == null) b++;
      if (a < 0) { if (run[k].to) st[k] = Math.max(0, toMin(run[k].to!) - 60); continue; }
      const aEnd = run[a].to ? Math.max(st[a]!, toMin(run[a].to!)) : st[a]!; // 앞에서 마지막으로 알려진 시각
      const hi = b < run.length ? st[b]! : Math.min(1439, aEnd + DWELL * (b - a));
      let v = k === a + 1 && run[a].to ? aEnd : aEnd + ((hi - aEnd) * (k - a)) / (b - a);
      if (run[k].to) v = Math.min(v, Math.max(aEnd, toMin(run[k].to!) - 60)); // 끝 시각만 아는 곳은 그 전 한 시간
      st[k] = Math.round(Math.min(v, hi));
    }
    run.forEach((g, k) => {
      if (st[k] != null) g.from = ofMin(st[k]!);
      const nx = st.slice(k + 1).find((v) => v != null);
      let end = g.to ? toMin(g.to) : nx;
      if (end == null && st[k] != null) end = Math.min(1439, st[k]! + DWELL); // 그날 마지막 정차지
      if (end != null && nx != null) end = Math.min(end, nx);
      g.to = end != null && st[k] != null && end >= st[k]! ? ofMin(end) : undefined;
    });
    i = j + 1;
  }
  // 이전 plan.json 에서 사람이 바꾼 값만 유지한다(자동으로 만든 값은 auto 에 남겨 비교한다)
  const keepBy = new Map((keep?.stops ?? []).map((x) => [x.key, x]));
  type Auto = NonNullable<PlanStop['auto']>;
  const stops: PlanStop[] = groups.map((g, i) => {
    const k = keepBy.get(g.key), next = groups[i + 1];
    const auto: Auto = { name: g.name };
    const radius = g.approx ? 0.8 : g.airport ? 2 : undefined; if (radius) auto.radiusKm = radius;
    if (g.coord) { auto.lat = g.coord[0]; auto.lon = g.coord[1]; }
    const mine = <K extends keyof Auto>(f: K): Auto[K] | undefined => (k && k[f] !== undefined && k[f] !== k.auto?.[f] ? (k[f] as Auto[K]) : undefined);
    const st: PlanStop = { key: g.key, date: g.date, name: mine('name') ?? g.name, sub: g.sub };
    if (k?.caption) st.caption = k.caption;
    const lat = mine('lat') ?? auto.lat, lon = mine('lon') ?? auto.lon; if (lat != null && lon != null) { st.lat = lat; st.lon = lon; }
    const r = mine('radiusKm') ?? auto.radiusKm; if (r) st.radiusKm = r;
    if (g.from) st.from = g.from; if (g.to) st.to = g.to; if (g.tz && g.tz !== dest) st.tz = g.tz;
    // 이동수단: 앱에 적힌 것(여기서 떠나는 방법 → 다음 정차지로 가는 방법). 없으면 같은 날 1.5km 넘는 이동은 지하철(앱 일정의 기본 이동)
    const m = g.outMode ?? next?.inMode;
    if (m) st.mode = m;
    else if (next && st.lat != null && next.coord && next.date === g.date && km([st.lat, st.lon!], next.coord) > 1.5) st.mode = 'train';
    if (g.score != null) st.note = `맛 점수 ${g.score}점`; // 앱에 남긴 기록(사진이 없는 곳의 그림 카드 자막에 쓴다)
    st.auto = auto;
    if (!g.done) notes.push(`${g.key} (${g.name}): 앱에 다녀왔다는 표시가 없지만 일정에 있어 넣었습니다`);
    if (st.lat == null) notes.push(`${g.key} (${g.name}): 좌표가 없어 사진 위치로 정합니다. 사진이 없으면 영상에서 빠집니다 (앱 일정에 coord 를 넣으면 늘 나옵니다)`);
    return st;
  });
  const plan: Plan = {
    title: keep?.title ?? app.TRIP.title, ...(keep?.sub ? { sub: keep.sub } : {}), ...(keep?.kicker ? { kicker: keep.kicker } : {}),
    range: keep?.range ?? `${app.TRIP.startDate.replace(/-/g, '.')} – ${app.TRIP.endDate.slice(5).replace(/-/g, '.')}`,
    tz: dest, ...(keep?.colors ? { colors: keep.colors } : {}), stops,
  };
  return { plan, notes };
}
