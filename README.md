# 우리카드 법인카드 자동화

우리카드 웹사이트에서 법인카드 이용내역을 자동 수집해 로컬 JSON + xlsx에 기록하고, Slack DM + Gmail로 알림을 보냅니다. Puppeteer 기반 headless Chrome으로 TransKey 가상 키패드까지 자동화.

## 주요 기능

| 기능 | 설명 |
|---|---|
| **이용내역 자동 수집** | 계정 순회 로그인 → 현재월 거래 스크랩 |
| **신규 거래 감지** | 승인번호(`approvalNo`) 기반 diff, 중복 알림 없음 |
| **가맹점 상세 수집** | 각 거래 가맹점명 클릭 → 사업자번호/업종/주소/전화번호 수집 |
| **잔액 롤링** | 월별 이월 자동 (xlsx H열 수식 + 로컬 archive) |
| **Slack DM** | 변동 시 개인 상세 DM, 매일 9시 브리핑 DM |
| **Gmail 개별 알림** | 신규 거래 1건당 메일 1통 (구독 계정만) |
| **월말 캡처** | 매월 1일 09:30 전달 이용내역 전체 페이지 PNG → Slack |
| **확정본 자동 보관** | 전원 확인 완료 시 그 달 확정본을 OS 다운로드 폴더에 복사 (다음 달 시트 제외) |
| **캡처 확인 추적** | 캡처본에 ✅ 리액션으로 금액 확인 → 관리자에게 실시간 진행 상황, 미확인자에게 독촉 DM |
| **xlsx 자동 관리** | 매월 1일 00:01 새 월 시트 자동 생성 + H열 수식 갱신 |
| **데이터 보존** | state/captures 각 사용자별 3개월치 유지, 자동 정리 |

## 파일 구조

```
복리후생비/
├── .gitignore
├── README.md
├── package.json
├── config.json              🔒 시크릿 (계정/비번/토큰) — gitignore
├── config.example.json      템플릿
├── 복리후생비.xlsx          원장 (H/I/J/K 수식 포함)
├── wooricard-main.js        오케스트레이션 엔트리
├── daemon.js                스케줄러 (node-cron)
├── state/                   월별 JSON archive (3개월 retention) — gitignore
│   └── {name}/{YYYY-MM}.json
├── captures/                월별 이용내역 PNG (3개월 retention) — gitignore
│   └── {name}/{YYYY-MM}.png
└── lib/
    ├── cdp.js               puppeteer 세션 + DOM 헬퍼
    ├── transkey.js          우리카드 보안키패드 자동 입력
    ├── login.js             로그인 + 팝업 처리
    ├── history.js           이용내역 조회/파싱 + 가맹점 상세 enrich
    ├── state.js             월별 archive R/W + retention
    ├── captures.js          PNG archive R/W + retention
    ├── xlsx.js              exceljs 기반 원장 읽기/쓰기/시트 복제
    ├── slack.js             Slack DM + 파일 업로드
    └── gmail.js             Gmail SMTP (nodemailer) 건별 알림
```

## 요구사항

- Node.js 18+
- Windows / macOS / Linux
- Slack 앱 (Bot Token with `chat:write`, `files:write`, `im:write`)
- Gmail 계정 + 앱 비밀번호 (2단계 인증 필수)

## 설치

```bash
npm install
cp config.example.json config.json
# config.json 실제 값 채우기
```

## 설정 (`config.json`)

```json
{
  "slackBotToken": "xoxb-...",
  "gmail": {
    "user": "your@gmail.com",
    "password": "xxxx xxxx xxxx xxxx"
  },
  "monthlyCredit": 300000,
  "urls": {
    "login": "https://pc.wooricard.com/dcpc/yh2/bp/bmm/bmm01/H2BMM201S01.do",
    "history": "https://pc.wooricard.com/dcpc/yh2/bp/bcv/bcv04/apvhisinq/H2BCV204S01.do"
  },
  "xlsx": {
    "path": "./복리후생비.xlsx",
    "columns": {
      "prevBalance": "H",
      "availableAmount": "I",
      "usage": "J",
      "remainingBalance": "K"
    }
  },
  "accounts": [
    {
      "name": "홍길동",
      "id": "hongid",
      "pw": "우리카드비번",
      "sheetRow": 8,
      "cardSuffix": "1234",
      "slackId": "U...",
      "email": "person@example.com"
    }
  ]
}
```

### 필드 설명

| 필드 | 설명 |
|---|---|
| `slackBotToken` | Slack Bot OAuth Token (`xoxb-...`) |
| `gmail.user` / `gmail.password` | Gmail 계정 + 앱 비밀번호 (2FA 필수) |
| `monthlyCredit` | 월 크레딧 (전원 동일) |
| `xlsx.columns` | 원장의 컬럼 매핑 (레이아웃 변경 시 조정) |
| `accounts[].sheetRow` | 원장에서 해당 사람의 행 번호 |
| `accounts[].slackId` | Slack 사용자 ID (`U...`), 변동 DM 수신 |
| `accounts[].email` | Gmail 수신자 (옵션 — 있는 계정만 이메일 발송) |
| `adminSlackId` | 확인 진행 상황을 받는 관리자 (옵션 — 생략 시 `박성준` 계정, 없으면 첫 계정) |
| `confirm.windowDays` | 확인 추적 기간, 캡처일 포함 (기본 `3`) |
| `confirm.reminderHour` / `.reminderMinute` | 독촉 DM 발송 시각 (기본 `9` / `30` — 캡처와 같은 시각) |
| `archiveDir` | 확정본 복사 위치 (옵션 — 생략 시 OS 다운로드 폴더) |
| `xlsx.rowHeights` | 생성 시트 최소 행높이 `{ data, sheetDefault }` (옵션) |
| `confirm.emojis` | 확인으로 인정하는 리액션 (기본 `white_check_mark`, `ballot_box_with_check`, `heavy_check_mark`) |

## 실행

### 수동 1회

```bash
npm start                  # 현재월 전체 계정 스크랩
npm test                   # 드라이런 (--no-slack --dry-run)
```

### 스케줄러 상시 실행 (권장)

```bash
npm run daemon             # 상시 실행 (PM2 또는 작업 스케줄러로 관리)
npm run daemon:now         # 시작 즉시 1회 실행 후 상시 대기
```

### CLI 플래그

| 플래그 | 용도 |
|---|---|
| `--month 2026-12` | 특정 월 조회 (과거 데이터). `--month 12` 처럼 월만 주면 현재 연도로 해석 |
| `--account burlesquer` | 특정 계정만 실행 |
| `--briefing` | 브리핑 DM 모드 (매일 9시용) |
| `--monthly-capture` | 전달 캡처 모드 (매월 1일 09시용) |
| `--capture-month 2026-04` | monthly-capture 대상월 명시 |
| `--confirm-tick` | 캡처본 확인 리액션 1회 점검 (폴링/독촉/마감). 브라우저 안 띄움 |
| `--headful` | 브라우저 창 표시 (디버깅) |
| `--no-slack` | Slack 전송 스킵 |
| `--no-gmail` | Gmail 전송 스킵 |
| `--dry-run` | 아카이브/xlsx 쓰기 스킵 |

## 자동 스케줄 (daemon)

| cron | 시각 | 동작 | mutex |
|---|---|---|---|
| `59 * * * *` | 매시간 :59 (8시대 / 9시대 / 1일 0시대 skip) | hourly — 변동 감지, 조용한 run 기본 | skip 모드 |
| `30 9 * * *` | 매일 09:30 | briefing | **queue 모드** |
| `30 9 1 * *` | 매월 1일 09:30 | monthly-capture (독립 cron) | **queue 모드** |
| `20 0 1 * *` | 매월 1일 00:20 | 새 xlsx 시트 자동 생성 (23:59 hourly 종료 후 18분 버퍼) | **queue 모드** |
| `*/5 * * * *` | 5분 간격 | wall-clock watcher — long-delay cron 누락 catch-up | **queue 모드** |
| `*/10 * * * *` | 10분 간격 | confirm tick — 캡처본 ✅ 리액션 폴링 + 독촉 + 마감 | mutex 미사용 |

### 충돌 방지 설계

3중 보호로 cron 간 충돌 차단:

1. **시간대 skip**: hourly 가 8시대(briefing 충돌)/9시대(briefing 담당)/1일 0시대(sheet-create 담당) 자동 회피
2. **단일 mutex**: 모든 cron 이 `running` 플래그 공유 — 동시 실행 절대 불가
3. **queue 모드**: briefing/sheet-create 는 hourly 가 mutex 잡고 있어도 풀릴 때까지 최대 10분 대기 (skip 안 함)

### 환경변수 오버라이드

```bash
DAEMON_HOURLY_SCHEDULE="*/10 * * * *" npm run daemon
DAEMON_BRIEFING_SCHEDULE="30 8 * * *" npm run daemon
DAEMON_CONFIRM_SCHEDULE="*/5 * * * *" npm run daemon
```

## Slack 알림 조건

| 상황 | DM 유형 |
|---|---|
| 신규 거래 감지 | 📋 변동 상세 DM (본인) |
| 매일 09:00 | ☀️ 브리핑 DM (본인) |
| 매월 1일 09:30 | 📸 전달 캡처 파일 + 금액 확인 요청 (✅ 반응 요청) |
| 캡처본에 ✅ 반응 | ✅ 관리자에게 진행 상황 (`2/3명 확인`, 미확인자 명단) |
| 캡처 D+1, D+2 09:30 | 🔔 미확인자에게 독촉 DM (원본 메시지 링크 포함) |
| 캡처 D+3 (미확인자 잔존) | 📋 관리자에게 마감 요약 1회 |
| 변동 없음 | 🤫 조용한 run (DM 없음) |

### 캡처본 확인 추적

매월 1일 캡처본을 보낼 때 "금액이 맞으면 ✅ 로 반응해주세요" 문구가 함께 발송된다. 관리자(박성준) 도 확인 대상에 포함된다.

- **감지**: 웹훅 수신 서버가 없어 daemon 이 10분 간격으로 `reactions.get` 폴링 → 관리자 알림은 최대 10분 지연
- **추적 기간**: 캡처일(D) 포함 3일 (D, D+1, D+2)
- **독촉**: 캡처 당일은 제외하고 D+1, D+2 의 09:30 (캡처와 같은 시각) 에 미확인자에게만 하루 1회
- **마감**: D+3 의 09:30 이후 (자정이 아니다 — D+2 에 독촉받은 사람에게 하루를 준다) 미확인자가 남아 있으면 관리자에게 요약 1회, 이후 추적 종료. 전원 확인되면 즉시 종료
- **전송 실패**: 모든 발송은 **성공한 뒤에만** 기록한다. 실패하면 다음 tick 이 그 대상에게만 재시도 → Slack 장애로 독촉·요약이 영구 유실되지 않는다. 대신 전송 성공 직후 프로세스가 죽는 희박한 경우엔 중복 발송될 수 있다 (유실보다 중복을 택했다)
- **포기 조건**: 관리자 DM 이 계속 실패하면 윈도우 종료 후 7일까지만 재시도하고 `abandoned: true` 로 종료 — 무한 폴링 방지
- **재캡처**: 같은 달을 다시 캡처하면 덮어쓰지 않고 병합한다. 이미 확인한 사람의 기록은 유지되고(다시 독촉받지 않음), 재캡처에서 업로드가 실패한 사람의 추적도 살아남는다. 윈도우는 새 발송일 기준으로 재시작
- **동시 실행**: `state/confirm/.tick.lock` 파일 락으로 프로세스 간 직렬화 — 수동 `--confirm-tick` 을 daemon 가동 중에 돌려도 중복 발송되지 않는다 (10분 후 stale 회수). daemon 은 캡처 자식 프로세스가 도는 동안엔 tick 을 양보한다
- **확정본 보관**: 전원 확인되면 그 달 확정본을 다운로드 폴더에 `2026년_11월_복리후생비.xlsx` 형식으로 복사한다. 매월 1일에 새로 생긴 **다음 달 시트는 사본에서만 제거**하고 원본 워크북은 그대로 둔다 (그 시트에 계속 데이터가 쌓이므로). 실패하면 추적을 닫지 않고 다음 tick 이 재시도한다
- **상태**: `state/confirm/YYYY-MM.json` — 대상별 확인/알림/독촉 기록으로 idempotent. daemon 재시작·tick 누락에도 중복 발송 없음
- **필요 스코프**: `reactions:read`, `files:read`, `chat:write`, `im:write`, `files:write`

#### 새 시트 행높이

`createMonthSheet` 는 이전 달 시트를 복제하면서 **시트 속성을 전부** 복사한다. 일부만 복사하면 나머지가 ExcelJS 기본값으로 채워지는데, 그중 `dyDescent: 55` (사람이 만든 시트는 `0`) 가 Excel 의 행높이 재계산을 유발해 매달 약 0.8배씩 누적 축소됐다 — 2026년 12월 시트는 데이터 행이 7.05pt 까지 줄어 글자가 잘렸다.

추가로 데이터가 있는 행은 `max(복제값, 바닥값)` 으로 올린다. 이미 열화된 시트에서 복제해도 읽을 수 있는 높이가 보장되고 매달 자동 복구된다. 빈 여백행은 장식이라 건드리지 않는다. 바닥값은 `config.json` 의 `xlsx.rowHeights` 로 조정한다 (기본: 데이터 행 `13.05`, 시트 `defaultRowHeight` `10.05` — 사람이 정리한 2026년 8월/12월 시트 기준).

#### 서버가 꺼져 있었을 때

| 다운 구간 | 캡처 | 확인 추적 |
|---|---|---|
| 1일 09:30 전후 ~ 같은 달 안에 복구 | daemon 재시작 시 catch-up 으로 전달 캡처 발송 | 윈도우는 **실제 발송일** 기준으로 시작 (달력 1일이 아님). 독촉도 발송일 +1, +2 |
| 윈도우 중 하루 (예: D+1) | — | 놓친 날은 **소급 발송 안 함**. 복구된 날 09:30 이후 1회만 발송 |
| 윈도우 전체 (D ~ D+2) | — | 복구 후 첫 tick 이 리액션을 먼저 집계한 뒤 마감 요약 발송. 다운 중 눌린 ✅ 도 반영됨. 전원 확인됐으면 요약 없이 종료 |
| 한 달 이상 (1일 → 다음 달) | ⚠️ **해당 월 캡처가 건너뛰어짐** (아래 참고) | 캡처가 없으므로 추적도 시작되지 않음 |

> ⚠️ **한 달 이상 다운 시 캡처 누락**: capture marker(`state/capture/YYYY-MM.done`) 가 *실행 시점의 월* 로 기록되고, catch-up 은 현재 월 marker 만 검사한다. 1월 1일부터 2월 2일까지 꺼져 있었다면 복구 시 1월분만 캡처되고 **12월분은 영구 누락**되며 경고도 없다. 수동 복구는 `--monthly-capture` 와 `--capture-month YYYY-MM` 을 함께 지정해 실행한다.

> 캡처는 나갔지만 Slack 이 share ts 를 주지 않아 추적을 못 거는 경우, 관리자에게 `⚠️ 확인 추적 누락 (N/M명)` 경고 DM 이 즉시 발송된다 — 조용히 누락되지 않는다.

## Gmail 알림

**신규 거래 1건당 메일 1통**. `email` 필드 있는 계정만.

```
Subject: [우리카드 법인] 박성준 04.17 능이감자탕 40,000원

[법인카드]

이름: 박성준
카드: 5532-****-****-2679
일자: 2026.04.17
가맹점: 능이감자탕
금액: 40,000원

가맹점 정보

사업자번호: 1171054948
업종: 일반한식
주소: ...
전화: ...
```

## 사용자 추가

`config.json` 의 `accounts` 배열에 엔트리 추가 + `복리후생비.xlsx` 에 해당 행 준비. **코드 수정 불필요**.

## 데이터 흐름

```
우리카드 웹 → Puppeteer 스크랩 → 로컬 archive JSON (truth source)
                                        ↓
                                   xlsx J열 업데이트
                                        ↓
                              신규 거래 diff (approvalNo)
                                        ↓
                              enrichMerchant (가맹점 상세)
                                        ↓
                              Slack DM + Gmail (건별)
```

## 데이터 보존

- **state/**: 3개월 retention (save 시 자동 cleanup)
- **captures/**: 3개월 retention
- **xlsx**: 전체 히스토리 영구 보존 (사람 검토용)

## 보안 주의사항

- `config.json` 은 `.gitignore` 에 포함 (비밀번호/토큰 포함)
- Gmail 앱 비밀번호는 Google 계정 설정에서 별도 생성 (2FA 필수)
- Slack Bot Token 재발급 시 `config.json` 만 수정

## 트러블슈팅

| 문제 | 해결 |
|---|---|
| `EBUSY: xlsx resource busy` | Excel 에서 `복리후생비.xlsx` 닫고 재실행 |
| 로그인 실패 (비밀번호 오류) | 우리카드 계정 잠금 가능 — 즉시 stop, config.json 비번 확인 |
| `No archive ... no xlsx data` | state 지웠는데 xlsx 도 없을 때 발생 — xlsx H열 수식 확인 |
| Gmail 전송 실패 | 2FA + 앱 비밀번호 확인. 일반 비밀번호 X |
| 새 월 시트 생성 안 됨 | daemon 실행 중인지 확인. 또는 수동 `createMonthSheet` 호출 |
| 09:00 briefing DM 안 옴 | daemon 이 09:00 에 살아있었는지 확인. PC 절전 모드 OFF 권장. PM2 도입 권장 |
| 로그에 `Previous run still in progress — skipping` | hourly tick 이 길어져 다른 cron 충돌. 8시대 skip + queue 로 이미 방어됨 |
| Daemon 죽었는데 자동 재시작 원함 | PM2: `pm2 start daemon.js --name wooricard && pm2 save && pm2-startup install` |

## GitHub 워크플로우 / 기여 가이드

7-step 워크플로우로 모든 변경 관리. 자세한 가이드: [CONTRIBUTING.md](./CONTRIBUTING.md)

### 흐름 한눈에

```
1. Issue 발행            (.github/ISSUE_TEMPLATE/{bug,feature,chore})
   ↓
2. Auto-branch 생성       (.github/workflows/auto-branch-from-issue.yml 가
                          feat/<#>-<slug> 브랜치 자동 생성 + dev 에서 분기)
   ↓
3. 작업 + 커밋            (.gitmessage 템플릿 자동 활성, npm install 시 등록)
   ↓
4. dev 브랜치로 PR        (unprotected, light review, self-merge OK)
   ↓
5. main 브랜치로 PR       (release-grade, ?template=main.md 사용)
   ↓
6. CODEOWNERS 승인        (@burlesquer 만 가능, main 보호 규칙 강제)
   ↓
7. Auto-release          (.github/workflows/release.yml 가 main push 마다
                          v<YYYY.MM.DD>-<NNN> tag + GitHub Release 자동 생성)
```

### 처음 셋업 (1회만)

```bash
npm install                                      # commit.template 자동 활성 (prepare script)
git fetch && git checkout dev                    # 작업 시작점
```

main 보호 규칙 + dev 브랜치는 이미 적용됨 (`scripts/setup-branch-protection.sh` 참조).

### Claude Code 사용

이 프로젝트는 `.claude/skills/gh-workflow/` 하네스를 포함합니다. Claude 세션에서 다음 키워드로 자동 트리거:

| 한 마디 | 동작 |
|---------|------|
| "커밋해줘" / "commit" | `.gitmessage` 형식대로 메시지 작성 (Conventional Commits + trailers) |
| "이슈 만들어 [버그/기능/잡일]" | `.github/ISSUE_TEMPLATE` 채워서 `gh issue create` |
| "PR 만들어" | dev 대상 PR (light template) |
| "main 으로 PR" | dev → main release-grade PR (`?template=main.md`) |
| "릴리즈" / "버전 올려" | release 자동화 안내 |

**스킬 위치:**
- `.claude/skills/gh-workflow/SKILL.md` — 디스패치
- `.claude/skills/gh-workflow/references/{issue,commit,pr,release}-format.md` — 단계별 상세
- `.claude/agents/gh-workflow-helper.md` — opus 에이전트

**프로젝트 루트 [CLAUDE.md](./CLAUDE.md)** 가 새 세션마다 하네스 포인터를 자동 로드하므로, 별도 설정 없이 워크플로우가 강제됩니다.

### 커밋 메시지 형식

```
<type>(<scope>): <subject>

<body — WHY 중심>

Closes #<issue>
Constraint: <이 결정을 강제한 제약>
Rejected: <대안> | <기각 이유>
Confidence: high | medium | low
Scope-risk: narrow | moderate | broad
```

Type: `feat | fix | refactor | chore | docs | test | perf | ci`

### 브랜치 보호

| Branch | Protected | PR 필수 | Code Owner Review | Force Push |
|--------|-----------|---------|-------------------|------------|
| main   | ✅        | ✅      | ✅ @burlesquer    | ❌         |
| dev    | ❌        | ❌      | ❌                | ✅         |

## License

Private project.
