# 여행 사진 분류기 (`sort:photos`)

수백~수천 장의 폰 원본을 계획표의 정차지별로 나누고, 흔들림·연사 중복을 걸러 정차지마다 콘택트시트와 추천 컷을 만든다. 고른 컷은 여행 모드의 `trip.json`으로 내보내 `build:travel --trip`에 바로 넣는다.

여행 모드의 자동 정차지 추출(`--photos`)은 반경 3km로 묶고 최대 7곳까지이며 이름을 가까운 도시로 추정한다. 이 도구는 계획표에 적은 정차지 이름·순서·이동수단을 그대로 쓴다.

## 순서 (PowerShell)

```powershell
cd C:\dev\video-creater
# 1. 분류: 사진 폴더 아래 하위 폴더(예: 아빠폰, 준이폰)는 그대로 둔다
npm run sort:photos -- scan --photos C:\trip\photos --plan C:\trip\plan.json --out C:\trip\work
# 2. 확인: work\sheets 의 콘택트시트를 보고 work\picks.json 을 고친다 (아래 "AI로 고르기")
#    또는 work\picks\<정차지>\ 폴더에서 빼고 싶은 사진을 지운다 (picks.json 에 직접 넣은 사진은 그대로 쓴다)
# 3. 내보내기
npm run sort:photos -- export --plan C:\trip\plan.json --out C:\trip\work
# 4. 지도·경로, 렌더
npm run build:travel -- --trip C:\trip\work\trip.json --out C:\trip\work
$env:MEDIA_DIR = "C:\trip\work"; $env:PROPS_FILE = "C:\trip\work\travel-props.json"
node scripts/render.mjs video travel-video-sample-vertical C:\trip\trip.mp4
```

scan을 다시 돌려도(사진을 더 넣었거나 계획표를 고쳤을 때) 직접 고친 정차지의 선택은 유지되고, 고치지 않은 정차지는 새 사진까지 넣어 다시 추천한다. 모두 새로 추천받으려면 `--repick`을 붙인다. 이미 분석한 사진은 다시 읽지 않는다. 같은 사진이 두 폴더에 들어 있으면 연사 묶음으로 합쳐져 한 장만 후보가 된다.

PowerShell에서 `--` 뒤 옵션이 전달되지 않으면 `npm.cmd run sort:photos -- …`로 실행한다.

## 계획표 `plan.json`

```json
{
  "title": "타이베이\n3박 4일", "sub": "부산에서 타이베이까지", "range": "2026.12.18 – 12.21",
  "tz": "Asia/Taipei", "colors": { "accent": "#622E9E" },
  "stops": [
    { "key": "d1-gimhae", "date": "2026-12-18", "name": "김해공항", "caption": "출발", "lat": 35.1796, "lon": 128.9382, "radiusKm": 2, "tz": "Asia/Seoul", "from": "07:00", "to": "10:50", "mode": "plane" },
    { "key": "d1-101", "date": "2026-12-18", "name": "타이베이 101", "caption": "전망대", "lat": 25.03384, "lon": 121.5645, "radiusKm": 0.8, "from": "17:00", "to": "19:30", "mode": "train" },
    { "key": "d2-lunch", "date": "2026-12-19", "name": "점심 식당", "caption": "점심", "from": "11:30", "to": "14:15" }
  ]
}
```

| 필드 | 뜻 |
|---|---|
| `key` | 정차지 이름표. 폴더·시트 이름에 쓴다 |
| `date`, `from`, `to` | 그 정차지의 현지 날짜와 시각 범위 (`tz` 기준) |
| `lat`, `lon`, `radiusKm` | 좌표와 반경(기본 1km). 위치 있는 사진은 반경 안이면 이 정차지로 간다 |
| `tz` | 다른 시간대의 정차지(예: 한국 공항)만 적는다. 없으면 맨 위 `tz` |
| `mode` | 다음 정차지까지 이동수단: `plane`, `train`, `car`, `walk`, `ship`, `bike` |
| `caption` | 그 정차지 첫 사진의 자막 |

좌표가 없는 정차지는 시각으로만 사진을 받는다. 내보낼 때는 그 정차지 사진들의 GPS 평균을 좌표로 쓰고, GPS도 없으면 뺀다.

## 사진 배정 규칙

1. 사진 시각을 UTC로 바꾼다. EXIF의 시간대(`OffsetTimeOriginal`)가 있으면 그것을, 없으면 계획표 `tz`로 본다. 위치로 다른 시간대 정차지에 배정되면 그 시간대로 다시 본다.
2. 폴더별 또는 기종별로 바꿀 수 있다: `--offset 준이폰=+09:00` (그 폴더 사진의 시간대), `--shift 준이폰=-5` (시계가 5분 빠른 폰). 사진이 한 폴더에 섞여 있으면 폴더 이름 대신 기종을 쓴다: `--shift "SM-A546N=-5"`. 기종 이름과 장수는 report.txt 맨 위에 나온다.
3. 위치가 있으면 같은 날 정차지 중 반경 안의 가장 가까운 곳으로(같은 곳을 두 번 갔으면 시각이 가까운 쪽). 반경 밖이면 좌표 없는 정차지의 시각 범위, 반경 3배 안에서 시각 범위가 맞는 정차지(실내 GPS 오차) 순으로 보고, 아니면 `날짜-기타`.
4. 위치가 없으면 시각 범위로(앞뒤 30분 여유), 그것도 아니면 60분 안의 가장 가까운 정차지, 그 밖은 `날짜-기타`.

## 걸러내기와 추천

- 연사·비슷한 컷: 시각 차이와 dHash로 묶어 점수 높은 1장만 남긴다 (`src/analysis/analyze.ts`의 `groupBursts`).
- 흐림·노출: 품질 점수 0.25 미만, 선명도가 전체 중앙값의 10% 미만, 너무 어둡거나 밝은 사진을 뺀다. 원본은 지우지 않고 `index.json`에 이유가 남는다.
- 추천: 정차지마다 시간 구간을 나눠 구간별 최고점 1장, 가로·세로를 섞어 `--picks`장(기본 5).

## 콘택트시트와 AI로 고르기

`work\sheets\<정차지>-<n>.jpg`는 1896×1932 한 장에 36칸이며, 칸마다 번호와 현지 시각, 추천 컷은 노란 테두리다. Claude는 이미지를 28×28픽셀당 1토큰으로 세므로 시트 한 장은 약 4,700토큰이다. 원본 한 장(약 4,800토큰)과 비슷한 값으로 36장을 본다. 번호와 사진의 대응은 `sheets\sheets.json`에 있다.

Claude Code에서 작업 폴더를 열고 이렇게 요청한다.

```text
work\sheets 의 콘택트시트를 정차지별로 보고, 정차지마다 영상에 넣을 사진 3~5장을 골라 work\picks.json 을 고쳐 줘.
번호→사진 id 는 work\sheets\sheets.json 에 있어. 같은 장면은 한 장만, 사람과 장소가 함께 나오게, 가로·세로를 섞어 줘.
원본 사진 폴더는 열지 마.
```

## 결과 폴더

```
work\
  index.json   사진별 시각·위치·점수·정차지·연사 묶음·제외 이유
  thumbs\      분석용 썸네일 (다시 실행하면 이미 본 사진은 건너뛴다)
  sheets\      콘택트시트 + sheets.json
  picks.json   정차지별 고른 사진 id
  picks\       고른 사진 원본 사본 (탐색기에서 지우면 export 때 빠진다. .made.json 은 지우지 않는다)
  report.txt   정차지별 장수
  media\       export 후: 영상용 사본 (긴 변 2000px, 위치 정보 제거)
  trip.json    export 후: build:travel --trip 입력
```

HEIC·동영상은 건너뛰고 보고서에 개수를 적는다. 작업 폴더가 사진 폴더 안에 있어도 그 폴더는 읽지 않는다. 원본 폴더는 읽기만 하고, 네트워크 요청은 없다.
