const cron = require('node-cron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { createXlsxStore } = require('./lib/xlsx');
const { createSlackClient } = require('./lib/slack');
const { createConfirmTracker, resolveAdminSlackId } = require('./lib/confirm');
const { createArchiveExporter } = require('./lib/export');

// File logging — appended to daemon.log (gitignored via *.log).
// console.log/error 출력을 stdout 과 동시에 file 로 tee.
const LOG_PATH = path.join(__dirname, 'daemon.log');
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });

function fmt(args) {
  return args.map((a) => (typeof a === 'string' ? a : require('util').inspect(a, { depth: 3 }))).join(' ');
}
const _origLog = console.log.bind(console);
const _origErr = console.error.bind(console);
console.log = (...args) => {
  _origLog(...args);
  try { logStream.write(fmt(args) + '\n'); } catch (_) {}
};
console.error = (...args) => {
  _origErr(...args);
  try { logStream.write(fmt(args) + '\n'); } catch (_) {}
};

const TZ = 'Asia/Seoul';
const MAIN_SCRIPT = path.join(__dirname, 'wooricard-main.js');
const HOURLY_SCHEDULE = process.env.DAEMON_HOURLY_SCHEDULE || '59 * * * *'; // every hour at :59
const BRIEFING_SCHEDULE = process.env.DAEMON_BRIEFING_SCHEDULE || '30 9 * * *'; // 09:30 daily (8:59 hourly 종료 후 28분 버퍼)
const SHEET_CREATE_SCHEDULE = '20 0 1 * *'; // 00:20 on 1st of every month (넉넉한 버퍼)
const CONFIRM_SCHEDULE = process.env.DAEMON_CONFIRM_SCHEDULE || '*/10 * * * *'; // 캡처본 ✅ 리액션 폴링
const BRIEFING_HOUR = 9;
const BRIEFING_MINUTE = 30;

const config = require('./config.json');
const XLSX_CONFIG = config.xlsx || { path: './복리후생비.xlsx' };
const xlsxStore = createXlsxStore(
  path.resolve(__dirname, XLSX_CONFIG.path),
  { columns: XLSX_CONFIG.columns }
);

function nowKst() {
  return new Date().toLocaleString('ko-KR', { timeZone: TZ });
}

function kstParts() {
  const now = new Date().toLocaleString('en-US', {
    timeZone: TZ, hour: '2-digit', hour12: false, day: '2-digit',
  });
  const [date, hour] = now.split(', ');
  const day = parseInt(date.split('/')[1], 10);
  return { hour: parseInt(hour, 10), day };
}

// Briefing/Capture marker — node-cron daily/monthly cron 이 missed/dropped 되어도
// watchdog 또는 process startup 시 catch-up 가능하도록 정상 발화 여부를 file 로 기록.
// briefing: state/briefing/YYYY-MM-DD.done (daily)
// capture:  state/capture/YYYY-MM.done    (monthly)
const BRIEFING_MARKER_DIR = path.join(__dirname, 'state', 'briefing');
const CAPTURE_MARKER_DIR = path.join(__dirname, 'state', 'capture');
function todayKstYmd() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  return `${d.getFullYear()}-${('0' + (d.getMonth() + 1)).slice(-2)}-${('0' + d.getDate()).slice(-2)}`;
}
function todayKstYm() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  return `${d.getFullYear()}-${('0' + (d.getMonth() + 1)).slice(-2)}`;
}
function briefingMarkerPath(ymd) {
  return path.join(BRIEFING_MARKER_DIR, `${ymd}.done`);
}
function captureMarkerPath(ym) {
  return path.join(CAPTURE_MARKER_DIR, `${ym}.done`);
}
function isBriefingDone(ymd) {
  try { return fs.existsSync(briefingMarkerPath(ymd)); } catch (_) { return false; }
}
function isCaptureDone(ym) {
  try { return fs.existsSync(captureMarkerPath(ym)); } catch (_) { return false; }
}
function markBriefingDone(ymd) {
  try {
    fs.mkdirSync(BRIEFING_MARKER_DIR, { recursive: true });
    fs.writeFileSync(briefingMarkerPath(ymd), new Date().toISOString());
  } catch (e) { console.error(`[${nowKst()}] briefing marker write failed:`, e.message); }
  cleanupOldMarkers(BRIEFING_MARKER_DIR);
}
function markCaptureDone(ym) {
  try {
    fs.mkdirSync(CAPTURE_MARKER_DIR, { recursive: true });
    fs.writeFileSync(captureMarkerPath(ym), new Date().toISOString());
  } catch (e) { console.error(`[${nowKst()}] capture marker write failed:`, e.message); }
  cleanupOldMarkers(CAPTURE_MARKER_DIR);
}

// Marker retention — 30일 초과 marker 파일 삭제. write 직후 호출되므로 daily 1회 실행.
// dir 인자로 briefing/capture 어느 디렉터리든 정리 가능.
const MARKER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
function cleanupOldMarkers(dir = BRIEFING_MARKER_DIR) {
  try {
    const cutoff = Date.now() - MARKER_RETENTION_MS;
    const entries = fs.readdirSync(dir);
    let removed = 0;
    for (const name of entries) {
      if (!name.endsWith('.done')) continue;
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch (_) {}
    }
    if (removed > 0) console.log(`[${nowKst()}] 🧹 marker cleanup (${path.basename(dir)}): removed ${removed} file(s) older than 30d`);
  } catch (e) { console.error(`[${nowKst()}] marker cleanup failed (${path.basename(dir)}):`, e.message); }
}

// Briefing 수행 + marker write — primary cron, watchdog, startup 셋 다 호출.
// marker 검사로 idempotent 보장 (startup 이 9:15에 발화 후 9:30 cron 중복 발화 방지).
async function runBriefing() {
  const today = todayKstYmd();
  if (isBriefingDone(today)) {
    console.log(`[${nowKst()}] ✓ briefing ${today} 이미 완료, skip`);
    return;
  }
  await withMutex(async () => {
    if (isBriefingDone(today)) return; // mutex 대기 중에 다른 entry 가 처리했을 가능성
    await spawnMain({ mode: 'briefing' });
    markBriefingDone(today);
  }, { queue: true });
}

// Monthly capture 수행 + marker write — primary cron, startup catch-up 둘 다 호출.
// marker 검사로 idempotent (월 1회만 발화). briefing path 와 독립 — briefing 실패해도 capture 영향 없음.
async function runMonthlyCapture() {
  const ym = todayKstYm();
  if (isCaptureDone(ym)) {
    console.log(`[${nowKst()}] ✓ monthly-capture ${ym} 이미 완료, skip`);
    return;
  }
  await withMutex(async () => {
    if (isCaptureDone(ym)) return; // mutex 대기 중 다른 entry 가 처리했을 가능성
    await spawnMain({ mode: 'monthly-capture' });
    markCaptureDone(ym);
  }, { queue: true });
}

let running = false;

function spawnMain({ mode }) {
  return new Promise((resolve) => {
    const args = [MAIN_SCRIPT];
    let label = '🔄 hourly check';
    if (mode === 'briefing') { args.push('--briefing'); label = '🌅 briefing'; }
    else if (mode === 'monthly-capture') { args.push('--monthly-capture'); label = '📸 monthly capture'; }
    console.log(`[${nowKst()}] ▶ ${label}`);
    const child = spawn('node', args, { stdio: ['inherit', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => { process.stdout.write(chunk); try { logStream.write(chunk); } catch (_) {} });
    child.stderr.on('data', (chunk) => { process.stderr.write(chunk); try { logStream.write(chunk); } catch (_) {} });
    child.on('exit', (code) => {
      console.log(`[${nowKst()}] ◀ ${label} exit: ${code === 0 ? 'OK' : `FAIL (${code})`}\n`);
      resolve();
    });
    child.on('error', (err) => {
      console.error(`[${nowKst()}] Spawn error:`, err.message);
      resolve();
    });
  });
}

// queue:true → wait until mutex frees, then run (max 10 min wait)
// queue:false (default) → skip if mutex busy
async function withMutex(fn, { queue = false, maxWaitMs = 10 * 60 * 1000 } = {}) {
  if (running) {
    if (!queue) {
      console.log(`[${nowKst()}] ⏸ Previous run still in progress — skipping`);
      return;
    }
    console.log(`[${nowKst()}] ⏳ Previous run in progress — queued (wait up to ${maxWaitMs / 1000}s)`);
    const t0 = Date.now();
    while (running && Date.now() - t0 < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (running) {
      console.log(`[${nowKst()}] ❌ Wait timeout — abandoning queued task`);
      return;
    }
    console.log(`[${nowKst()}] ▶ Queued task starting after ${(Date.now() - t0) / 1000}s wait`);
  }
  running = true;
  try { await fn(); } finally { running = false; }
}

console.log('========================================');
console.log('  우리카드 자동화 데몬');
console.log('========================================');
console.log(`Hourly schedule:  ${HOURLY_SCHEDULE}  (skips ${BRIEFING_HOUR}시대 + 1일 0시대)`);
console.log(`Briefing:         ${BRIEFING_SCHEDULE}  (09:30 daily)`);
console.log(`Briefing watchdog: 35 9 * * *  (09:35 catch-up if marker missing)`);
console.log(`Wall-clock watcher: */5 * * * *  (long-delay cron 누락 대비 이중 안전망)`);
console.log(`Monthly capture:  30 9 1 * *  (09:30 on 1st, independent cron)`);
console.log(`Sheet create:     ${SHEET_CREATE_SCHEDULE}  (새 월 xlsx 시트)`);
console.log(`Confirm tick:     ${CONFIRM_SCHEDULE}  (캡처본 ✅ 리액션 폴링 + 독촉 + 마감)`);
console.log(`Timezone:         ${TZ}`);
console.log(`Concurrency:      mutex — overlapping ticks are skipped`);
console.log('Press Ctrl+C to stop.');
console.log('========================================\n');

// node-cron 4.x 는 second-precise 매칭이라 OS jitter 로 heartbeat 가 1초만 늦어도 tick 누락됨.
// task.on('execution:missed') 로 누락 감지 시 즉시 catch-up 실행.
function scheduleWithCatchup(pattern, taskFn, label) {
  const task = cron.schedule(pattern, taskFn, { timezone: TZ });
  task.on('execution:missed', () => {
    console.log(`[${nowKst()}] ⚠️  ${label} missed (OS jitter) — catch-up 실행`);
    taskFn().catch((e) => console.error(`[${nowKst()}] ${label} catch-up error:`, e.message));
  });
  return task;
}

// Hourly tick — skips:
//   - 9시대 (9:30 briefing 이 같은 시간 데이터를 수집하므로 9:59 hourly 는 redundant)
//   - 1일 0시대 (sheet-create cron 담당)
// 8시대 (8:59) 는 정상 진행 — briefing 09:30 까지 28분 버퍼 있어 spill 위험 없음.
scheduleWithCatchup(HOURLY_SCHEDULE, async () => {
  const { hour, day } = kstParts();
  if (hour === BRIEFING_HOUR) {
    console.log(`[${nowKst()}] ⏭️  ${BRIEFING_HOUR}시대 — briefing cron 이 담당, skip`);
    return;
  }
  if (day === 1 && hour === 0) {
    console.log(`[${nowKst()}] ⏭️  1일 0시대 — sheet-create cron 이 담당, skip`);
    return;
  }
  await withMutex(() => spawnMain({ mode: 'hourly' }));
}, 'hourly');

// Daily briefing at 09:00 — on 1st of month, also runs monthly-capture first.
// runBriefing() = mutex + monthly-capture + briefing + marker write.
scheduleWithCatchup(BRIEFING_SCHEDULE, async () => {
  await runBriefing();
}, 'briefing');

// Watchdog at 09:35 — node-cron daily cron 이 어떤 이유로든 fire 안 됐을 때 catch-up.
// runBriefing() 내부에서 marker 검사하므로 여기서는 단순 호출만.
scheduleWithCatchup('35 9 * * *', async () => {
  const today = todayKstYmd();
  if (isBriefingDone(today)) {
    console.log(`[${nowKst()}] ✓ briefing-watchdog: ${today} 이미 완료, skip`);
    return;
  }
  console.log(`[${nowKst()}] ⚠️  briefing-watchdog: ${today} 미완료 — catch-up 실행`);
  await runBriefing();
}, 'briefing-watchdog');

// Monthly capture at 09:30 on 1st — briefing 과 같은 시간이지만 독립 cron entry.
// briefing path 가 어떤 이유로든 실패해도 capture 는 자체 cron + marker + startup catch-up 으로 복구.
// runMonthlyCapture() 내부에서 marker 검사 → idempotent.
scheduleWithCatchup('30 9 1 * *', async () => {
  await runMonthlyCapture();
}, 'monthly-capture');

// Monthly xlsx sheet creation at 00:20 on 1st
// 00:20 = 23:59 hourly (~3분) 종료 후 18분 버퍼. 충돌 거의 불가능.
// queue:true 는 만일에 대비한 안전망 (정상 케이스에서는 mutex 비어있음).
scheduleWithCatchup(SHEET_CREATE_SCHEDULE, async () => {
  await withMutex(async () => {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
    const y = now.getFullYear();
    const m = ('0' + (now.getMonth() + 1)).slice(-2);
    const newYM = `${y}-${m}`;
    console.log(`\n[${nowKst()}] 📅 Monthly sheet creation triggered for ${newYM}`);
    try {
      const res = await xlsxStore.createMonthSheet(newYM);
      console.log(`[${nowKst()}] ${res ? '✅' : '❌'} createMonthSheet(${newYM}) = ${res}`);
    } catch (e) {
      console.error(`[${nowKst()}] Sheet creation error:`, e.message);
    }
  }, { queue: true });
}, 'sheet-create');

// Wall-clock watcher — node-cron 의 long-delay daily/monthly cron 이 silently 누락돼도
// 5분 간격 short-delay cron 으로 marker 검사 → catch-up. 기존 briefing/watchdog/monthly-capture
// cron 과 이중 안전망 구성. runBriefing/runMonthlyCapture 가 marker idempotent 하므로
// 기존 cron 이 정상 fire 해도 중복 발화 없음.
// 배경: node-cron 4.x 가 24h~1mo long-delay timer 를 가끔 silent drop — daemon process 와
// hourly cron 은 살아있는데 briefing/watchdog 만 누락되는 패턴 (daemon.log 5-11, 5-12 참조).
scheduleWithCatchup('*/5 * * * *', async () => {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  const pastBriefingTime =
    now.getHours() > BRIEFING_HOUR ||
    (now.getHours() === BRIEFING_HOUR && now.getMinutes() >= BRIEFING_MINUTE);
  const today = todayKstYmd();
  const ym = todayKstYm();
  if (pastBriefingTime && !isBriefingDone(today)) {
    console.log(`[${nowKst()}] 🔁 watcher: briefing ${today} 미완료 — catch-up 실행`);
    await runBriefing();
  }
  if (now.getDate() === 1 && pastBriefingTime && !isCaptureDone(ym)) {
    console.log(`[${nowKst()}] 🔁 watcher: monthly-capture ${ym} 미완료 — catch-up 실행`);
    await runMonthlyCapture();
  }
}, 'watcher');

// Startup catch-up — daemon restart 시 오늘 briefing 시각(09:30) 이후이고 marker 없으면 즉시 trigger.
// 이게 있어야 4/28 22:59 missed-event 같은 사고로 daily cron 망가져도 다음 daemon 재시작에서 복구됨.
// runBriefing() 이 idempotent 하므로 9:30 cron 이 곧이어 fire 해도 중복 발화 없음.
(async function startupBriefingCheck() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  const pastBriefingTime =
    now.getHours() > BRIEFING_HOUR ||
    (now.getHours() === BRIEFING_HOUR && now.getMinutes() >= BRIEFING_MINUTE);
  const today = todayKstYmd();
  if (pastBriefingTime && !isBriefingDone(today)) {
    console.log(`[${nowKst()}] 🚀 startup catch-up: briefing ${today} 미완료 — 즉시 실행`);
    await runBriefing();
  } else if (pastBriefingTime) {
    console.log(`[${nowKst()}] ✓ startup: briefing ${today} 이미 완료`);
  }
})();

// Confirm tracker — 월별 캡처본에 달린 ✅ 리액션 폴링 + 미확인자 독촉 + 마감 요약.
// 웹훅 수신 서버가 없어 polling 이다 (감지 지연 최대 CONFIRM_SCHEDULE 주기).
// 브라우저를 쓰지 않으므로 mutex 없이 in-process 로 돌린다 — Slack API 호출과 state JSON 뿐.
let confirmTracker = null;
try {
  const slackClient = createSlackClient({ token: config.slackBotToken || process.env.SLACK_BOT_TOKEN });
  // 전원 확인 시점에 그 달 확정본을 다운로드 폴더로 복사한다 (새로 생긴 다음 달 시트는 사본에서 제거).
  const archiveExporter = createArchiveExporter({
    sourcePath: path.resolve(__dirname, XLSX_CONFIG.path),
    downloadsDir: config.archiveDir || null,
  });
  confirmTracker = createConfirmTracker({
    stateDir: path.join(__dirname, 'state', 'confirm'),
    slack: slackClient,
    adminSlackId: resolveAdminSlackId(config),
    onAllConfirmed: ({ yearMonth }) => archiveExporter.exportArchive({ capturedYearMonth: yearMonth }),
    options: config.confirm || {},
  });
  console.log(`Archive dir:      ${archiveExporter.targetDir}  (전원 확인 시 확정본 복사)`);
} catch (e) {
  console.error(`[${nowKst()}] ⚠️  confirm tracker 비활성 — ${e.message}`);
}

// 같은 tick 이 겹쳐 돌면 state read-modify-write 가 경합하므로 in-flight 플래그로 직렬화.
let confirmTickRunning = false;
// Slack 응답이 영구히 안 오면 플래그가 서버린 채 모든 tick 이 skip 되므로 상한을 둔다.
// 멈춘 tick 이 들고 있는 state 락은 TTL(10분) 후 다음 tick 이 회수한다.
const CONFIRM_TICK_TIMEOUT_MS = 5 * 60 * 1000;
async function runConfirmTick(trigger) {
  if (!confirmTracker) return;
  if (confirmTickRunning) {
    console.log(`[${nowKst()}] ⏭️  confirm tick 진행 중 — skip (trigger=${trigger})`);
    return;
  }
  // 캡처 자식 프로세스가 돌고 있으면(= mutex 점유) 그 프로세스가 곧 state 를 갱신한다.
  // 그 사이 tick 이 읽어 쓰면 lost update 가 되므로 비켜준다 — 10분 뒤 다시 돈다.
  if (running) {
    console.log(`[${nowKst()}] ⏭️  브라우저 작업 진행 중 — confirm tick 양보 (trigger=${trigger})`);
    return;
  }
  confirmTickRunning = true;
  let timer;
  try {
    const summary = await Promise.race([
      confirmTracker.tick(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`confirm tick timeout (${CONFIRM_TICK_TIMEOUT_MS / 1000}s)`)), CONFIRM_TICK_TIMEOUT_MS);
      }),
    ]);
    if (summary.checked > 0 && (summary.newlyConfirmed || summary.adminNotices || summary.remindersSent || summary.closed)) {
      console.log(`[${nowKst()}] 🔖 confirm tick: ${JSON.stringify(summary)} (trigger=${trigger})`);
    }
  } catch (e) {
    console.error(`[${nowKst()}] confirm tick error:`, e.message);
  } finally {
    clearTimeout(timer);
    confirmTickRunning = false;
  }
}

scheduleWithCatchup(CONFIRM_SCHEDULE, () => runConfirmTick('cron'), 'confirm-tick');

// Startup catch-up — daemon 재시작으로 독촉/마감 tick 을 놓쳤어도 즉시 복구.
// state 기록 기반 idempotent 라 곧이어 cron 이 fire 해도 중복 발송 없음.
runConfirmTick('startup');

// Startup catch-up (capture) — daemon restart 시 이번 달 capture marker 없고 1일 09:30 이후면 즉시 trigger.
// briefing 과 동일 패턴: idempotent marker 검사로 cron 중복 발화 안전.
// 이게 있어야 5/1 09:30 cron miss + daemon restart 같은 사고에도 capture 복구 가능.
(async function startupCaptureCheck() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
  const day = now.getDate();
  const pastCaptureTime =
    day > 1 ||
    (day === 1 && (now.getHours() > BRIEFING_HOUR ||
      (now.getHours() === BRIEFING_HOUR && now.getMinutes() >= BRIEFING_MINUTE)));
  const ym = todayKstYm();
  if (pastCaptureTime && !isCaptureDone(ym)) {
    console.log(`[${nowKst()}] 🚀 startup catch-up: monthly-capture ${ym} 미완료 — 즉시 실행`);
    await runMonthlyCapture();
  } else if (pastCaptureTime) {
    console.log(`[${nowKst()}] ✓ startup: monthly-capture ${ym} 이미 완료`);
  }
})();

if (process.argv.includes('--run-now')) {
  console.log('[--run-now] Triggering hourly immediately for smoke test...');
  withMutex(() => spawnMain({ mode: 'hourly' }));
}

process.on('SIGINT', () => { console.log('\nDaemon stopping (SIGINT).'); process.exit(0); });
process.on('SIGTERM', () => { console.log('\nDaemon stopping (SIGTERM).'); process.exit(0); });
