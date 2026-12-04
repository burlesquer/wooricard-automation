const fs = require('fs');
const path = require('path');

const TZ = 'Asia/Seoul';

// 확인 응답으로 인정하는 리액션. ✅ / ☑️ / ✔️ — 사용자가 비슷한 걸 눌러도 누락되지 않게 넓게 받는다.
const DEFAULT_EMOJIS = ['white_check_mark', 'ballot_box_with_check', 'heavy_check_mark'];

// 캡처일(D) 을 포함해 windowDays 일간 추적한다. 독촉 DM 은 캡처 당일(D) 을 제외한
// D+1 .. D+(windowDays-1) 에, 캡처와 같은 시각(09:30) 을 지난 시점부터 하루 1회.
// 마감 요약도 같은 시각 기준 — 자정에 보내면 D+2 에 독촉받은 사람이 반나절밖에 못 받는다.
const DEFAULTS = { windowDays: 3, reminderHour: 9, reminderMinute: 30, emojis: DEFAULT_EMOJIS };

// 관리자 DM 이 계속 실패하면 폴링이 무한히 돌므로 윈도우 종료 후 이 일수까지만 재시도한다.
const GRACE_DAYS = 7;
// tick 이 프로세스 사이에서 겹치지 않게 하는 파일 락. 프로세스가 죽어 락이 남으면 TTL 후 회수.
const LOCK_TTL_MS = 10 * 60 * 1000;

function kstNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
}
function kstYmd(d) {
  return `${d.getFullYear()}-${('0' + (d.getMonth() + 1)).slice(-2)}-${('0' + d.getDate()).slice(-2)}`;
}
function ymdToUtcMs(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}
function diffDays(fromYmd, toYmd) {
  return Math.round((ymdToUtcMs(toYmd) - ymdToUtcMs(fromYmd)) / 86400000);
}
function monthLabel(yearMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  return `${y}년 ${m}월`;
}
function nameList(targets) {
  return targets.map((t) => t.name).join(', ');
}

// 캡처 업로드 코멘트 끝에 붙는 확인 요청 문구.
function buildConfirmNotice({ windowDays = DEFAULTS.windowDays } = {}) {
  return [
    '위 사용 금액이 맞는지 확인하시고, 맞다면 이 메시지에 ✅ 로 반응해주세요.',
    `(${windowDays}일 내 미확인 시 같은 시각에 리마인드 DM 이 발송됩니다)`,
  ].join('\n');
}

// 누군가 체크할 때마다 관리자에게 보내는 진행 상황.
function buildAdminProgressDM({ yearMonth, confirmedTarget, targets, expected }) {
  const done = targets.filter((t) => t.confirmedAt);
  const pending = targets.filter((t) => !t.confirmedAt);
  const total = Math.max(targets.length, expected || 0);
  let msg = `✅ 확인 접수 — ${monthLabel(yearMonth)} 법인카드 이용내역\n\n`;
  msg += `${confirmedTarget.name}님이 확인했습니다.\n`;
  msg += `진행: ${done.length}/${total}명 확인`;
  msg += pending.length === 0 && done.length >= total ? ' — 전원 완료 🎉' : `\n미확인: ${nameList(pending) || '-'}`;
  return msg;
}

// 미확인자에게 보내는 독촉 DM. 캡처본을 다시 올리지 않고 원본 메시지 링크만 건다.
function buildReminderDM({ yearMonth, captureKstDate, target, dayIndex, windowDays }) {
  const [, m, d] = captureKstDate.split('-').map(Number);
  const daysLeft = windowDays - 1 - dayIndex;
  let msg = `🔔 ${monthLabel(yearMonth)} 법인카드 이용내역 확인 요청\n\n`;
  msg += `${m}월 ${d}일에 보낸 캡처본의 사용 금액을 확인하시고 ✅ 로 반응해주세요.\n`;
  if (target.permalink) msg += `→ ${target.permalink}\n`;
  msg += daysLeft > 0
    ? `\n확인 기한이 ${daysLeft}일 남았습니다.`
    : '\n오늘이 확인 마지막 날입니다. 미확인 시 관리자에게 통보됩니다.';
  return msg;
}

// 윈도우 종료 시 관리자에게 1회. 전원 확인된 경우에는 호출하지 않는다.
function buildFinalSummaryDM({ yearMonth, targets, windowDays, expected }) {
  const done = targets.filter((t) => t.confirmedAt);
  const pending = targets.filter((t) => !t.confirmedAt);
  const total = Math.max(targets.length, expected || 0);
  let msg = `📋 ${monthLabel(yearMonth)} 이용내역 확인 마감 (${windowDays}일 경과)\n\n`;
  msg += `확인: ${done.length}/${total}명\n`;
  if (done.length) msg += `✅ ${nameList(done)}\n`;
  msg += `❌ 미확인: ${nameList(pending)}`;
  if (expected && targets.length < expected) {
    msg += `\n\n⚠️ 추적 자체가 안 된 인원 ${expected - targets.length}명이 있어 위 집계에서 빠져 있습니다.`;
  }
  return msg;
}

function createConfirmTracker({ stateDir, slack, adminSlackId, onAllConfirmed = null, options = {} } = {}) {
  const OPT = { ...DEFAULTS, ...options };
  if (!stateDir) throw new Error('createConfirmTracker: stateDir is required');

  const statePath = (yearMonth) => path.join(stateDir, `${yearMonth}.json`);
  const lockPath = path.join(stateDir, '.tick.lock');

  function load(yearMonth) {
    try {
      return JSON.parse(fs.readFileSync(statePath(yearMonth), 'utf8'));
    } catch (e) {
      return null;
    }
  }

  // 임시 파일에 쓰고 rename — 캡처 프로세스와 daemon tick 이 동시에 접근해도 반쪽 JSON 을 읽지 않는다.
  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = statePath(state.yearMonth) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, statePath(state.yearMonth));
  }

  function listYearMonths() {
    try {
      return fs.readdirSync(stateDir)
        .filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
        .map((f) => f.replace(/\.json$/, ''))
        .sort();
    } catch (e) {
      return [];
    }
  }

  // 수동 --confirm-tick 과 daemon tick 이 겹치면 양쪽이 같은 state 를 읽고 각자 발송해
  // 독촉/알림이 두 번 나간다. 배타 생성(flag 'wx') 으로 프로세스 간 직렬화.
  function acquireLock() {
    fs.mkdirSync(stateDir, { recursive: true });
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_TTL_MS) {
          console.error('  [confirm] 오래된 tick 락 회수');
          fs.unlinkSync(lockPath);
          fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
          return true;
        }
      } catch (_) { /* 경합 — 락 획득 실패로 처리 */ }
      return false;
    }
  }
  function releaseLock() {
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }

  // 발송 실패를 성공으로 기록하면 영구 유실된다 (플래그가 서 있어 다음 tick 이 건너뜀).
  // 그래서 모든 전송은 성공 여부를 받아 성공했을 때만 기록하고, 실패하면 다음 tick 이 재시도한다.
  // 전송 성공 직후 프로세스가 죽는 희박한 경우에만 중복 발송 — 유실보다 중복을 택했다.
  async function sendTo(targetId, msg) {
    try {
      return (await slack.send(msg, targetId)) !== false;
    } catch (e) {
      console.error(`  [confirm] 전송 실패 (${targetId}): ${e.message}`);
      return false;
    }
  }
  async function notifyAdmin(msg) {
    if (!adminSlackId) {
      console.error('  [confirm] adminSlackId 미설정 — 관리자 알림 skip');
      return true; // 보낼 곳이 없는 것은 실패가 아니다 — 재시도로 폴링을 묶어두지 않는다
    }
    return sendTo(adminSlackId, msg);
  }

  function newTarget(t) {
    return {
      name: t.name,
      slackId: t.slackId,
      channel: t.channel,
      ts: t.ts,
      permalink: t.permalink || null,
      confirmedAt: null,
      reaction: null,
      adminNotified: false,
      remindersSent: [],
    };
  }

  // 캡처 업로드가 모두 끝난 뒤 1회 호출 — 추적 대상을 확정해 저장한다.
  // 같은 달을 재캡처하면 기존 확인 기록을 유지한 채 병합한다 (덮어쓰면 확인한 사람이 다시 독촉받는다).
  async function recordCapture({ yearMonth, targets, expected = null, now = kstNow() }) {
    if (!yearMonth) throw new Error('recordCapture: yearMonth is required');
    const usable = (targets || []).filter((t) => t && t.slackId && t.channel && t.ts);
    // 캡처는 나갔는데 추적을 못 거는 건 조용히 넘기면 안 된다 — 아무도 독촉받지 않고
    // 관리자도 영원히 집계를 못 받는 상태가 되므로 관리자에게 바로 알린다.
    if (expected !== null && usable.length < expected) {
      const warn = `⚠️ ${monthLabel(yearMonth)} 캡처본 확인 추적 누락\n\n`
        + `추적 가능: ${usable.length}/${expected}명\n`
        + (usable.length ? `추적 중: ${nameList(usable)}\n` : '')
        + '누락된 인원은 ✅ 반응이 집계되지 않고 독촉 DM 도 발송되지 않습니다. 수동 확인이 필요합니다.';
      console.error(`  [confirm] 추적 누락: ${usable.length}/${expected}명`);
      // await 필수 — 캡처 자식 프로세스는 이 직후 종료되므로 fire-and-forget 이면 DM 이 유실된다.
      await notifyAdmin(warn);
    }
    if (usable.length === 0) {
      console.error(`  [confirm] 추적 대상 없음 (${yearMonth}) — 상태 저장 skip`);
      return null;
    }

    const prev = load(yearMonth);
    const carry = new Map();
    if (prev && !prev.closedAt) {
      for (const t of prev.targets || []) carry.set(t.slackId, t);
    }
    const nextTargets = usable.map((t) => {
      const old = carry.get(t.slackId);
      carry.delete(t.slackId);
      const fresh = newTarget(t);
      // 확인 사실은 그 달 금액에 대한 것이라 메시지가 새로 가도 유효하다 — 유지한다.
      if (old && old.confirmedAt) {
        fresh.confirmedAt = old.confirmedAt;
        fresh.reaction = old.reaction;
        fresh.adminNotified = old.adminNotified;
      }
      return fresh;
    });
    // 재캡처에서 업로드가 실패한 사람은 기존 추적을 그대로 살려둔다 (추적이 사라지면 독촉도 요약도 안 간다).
    for (const old of carry.values()) {
      console.error(`  [confirm] 재캡처에서 빠진 대상 유지: ${old.name}`);
      nextTargets.push(old);
    }

    const state = {
      yearMonth,
      captureKstDate: kstYmd(now),
      capturedAt: new Date().toISOString(),
      windowDays: OPT.windowDays,
      emojis: OPT.emojis,
      expected: expected === null ? nextTargets.length : expected,
      finalSummarySent: false,
      closedAt: null,
      targets: nextTargets,
    };
    save(state);
    const verb = prev && !prev.closedAt ? '갱신' : '시작';
    console.error(`  [confirm] 확인 추적 ${verb}: ${yearMonth} — ${nextTargets.length}명 (${nameList(nextTargets)})`);
    return state;
  }

  // 미확인 대상의 리액션을 조회해 새로 확인된 사람을 반영한다.
  async function pollReactions(state) {
    const emojis = state.emojis || OPT.emojis;
    const newlyConfirmed = [];
    for (const target of state.targets) {
      if (target.confirmedAt) continue;
      let reactions;
      try {
        reactions = await slack.getReactionUsers(target.channel, target.ts);
      } catch (e) {
        console.error(`  [confirm] 리액션 조회 실패 (${target.name}): ${e.message}`);
        continue;
      }
      const hit = (reactions || []).find(
        (r) => emojis.includes(r.name) && (r.users || []).includes(target.slackId)
      );
      if (hit) {
        target.confirmedAt = new Date().toISOString();
        target.reaction = hit.name;
        newlyConfirmed.push(target);
      }
    }
    return newlyConfirmed;
  }

  async function tickMonth(yearMonth, now, summary) {
    const state = load(yearMonth);
    if (!state || state.closedAt || !state.targets || state.targets.length === 0) return;

    const windowDays = state.windowDays || OPT.windowDays;
    const todayYmd = kstYmd(now);
    const dayIndex = diffDays(state.captureKstDate, todayYmd);
    if (dayIndex < 0) return; // 시계가 뒤로 간 경우 — 아무것도 하지 않는다
    summary.checked += 1;

    const insideWindow = dayIndex < windowDays;
    const pastReminderTime =
      now.getHours() > OPT.reminderHour ||
      (now.getHours() === OPT.reminderHour && now.getMinutes() >= OPT.reminderMinute);

    // 1) 리액션 폴링 — 윈도우 밖에서도 돌린다. 서버가 윈도우 전체를 다운으로 보낸 경우
    // 마감 요약이 "전원 미확인" 으로 거짓 보고되는 것을 막아야 한다 (리액션은 메시지에 남아있다).
    const newlyConfirmed = await pollReactions(state);
    if (newlyConfirmed.length) {
      save(state);
      summary.newlyConfirmed += newlyConfirmed.length;
      for (const t of newlyConfirmed) {
        console.error(`  [confirm] ${yearMonth} ${t.name} 확인 (:${t.reaction}:)${insideWindow ? '' : ' — 윈도우 종료 후 지연 감지'}`);
      }
    }

    const pending = state.targets.filter((t) => !t.confirmedAt);
    const complete = pending.length === 0 && state.targets.length >= (state.expected || 0);

    // 2) 진행 알림 — 윈도우 안이거나, 이번 tick 으로 전원 완료가 된 경우.
    // 자정을 넘겨 들어온 마지막 체크가 묻히지 않도록 complete 도 조건에 넣는다.
    if (insideWindow || complete) {
      for (const t of state.targets) {
        if (!t.confirmedAt || t.adminNotified) continue;
        const ok = await notifyAdmin(buildAdminProgressDM({
          yearMonth, confirmedTarget: t, targets: state.targets, expected: state.expected,
        }));
        if (ok) { t.adminNotified = true; save(state); summary.adminNotices += 1; }
      }
    }

    // 3) 전원 확인 → 아카이브 사본을 만든 뒤에만 종료한다.
    // 진행 알림이 남아 있거나 아카이브가 실패하면 닫지 않고 아래 유예 검사까지 흘려보낸다.
    if (complete && state.targets.every((t) => t.adminNotified)) {
      if (onAllConfirmed && !state.archivedAt) {
        try {
          const res = await onAllConfirmed({ yearMonth, state });
          if (res && res.ok) {
            state.archivedAt = new Date().toISOString();
            state.archivePath = res.path || null;
            save(state);
            summary.archived += 1;
            console.error(`  [confirm] ${yearMonth} 아카이브 사본 생성: ${res.path}`);
          } else {
            console.error(`  [confirm] ${yearMonth} 아카이브 미완료 — 다음 tick 재시도`);
          }
        } catch (e) {
          console.error(`  [confirm] ${yearMonth} 아카이브 실패 — 다음 tick 재시도: ${e.message}`);
        }
      }
      if (!onAllConfirmed || state.archivedAt) {
        state.closedAt = new Date().toISOString();
        save(state);
        summary.closed += 1;
        console.error(`  [confirm] ${yearMonth} 전원 확인 완료 — 추적 종료`);
        return;
      }
    }

    // 4) 독촉 DM — 캡처 당일(dayIndex 0) 제외, 윈도우 마지막 날까지, 캡처와 같은 시각 이후 하루 1회.
    // 성공한 사람만 기록하므로 실패분은 다음 tick 에서 그 사람에게만 재시도된다.
    if (!complete && dayIndex >= 1 && insideWindow && pastReminderTime) {
      for (const t of pending) {
        if ((t.remindersSent || []).includes(todayYmd)) continue;
        const ok = await sendTo(t.slackId, buildReminderDM({
          yearMonth, captureKstDate: state.captureKstDate, target: t, dayIndex, windowDays,
        }));
        if (ok) {
          t.remindersSent = [...(t.remindersSent || []), todayYmd];
          save(state);
          summary.remindersSent += 1;
          console.error(`  [confirm] ${yearMonth} 독촉 DM → ${t.name} (D+${dayIndex})`);
        }
      }
    }

    // 5) 윈도우 종료 → 관리자에게 최종 요약 1회. 자정이 아니라 캡처와 같은 시각 이후에 보낸다.
    if (!complete && !insideWindow && pastReminderTime && !state.finalSummarySent) {
      const ok = await notifyAdmin(buildFinalSummaryDM({
        yearMonth, targets: state.targets, windowDays, expected: state.expected,
      }));
      if (ok) {
        state.finalSummarySent = true;
        state.closedAt = new Date().toISOString();
        save(state);
        summary.closed += 1;
        console.error(`  [confirm] ${yearMonth} 확인 마감 — 미확인 ${pending.length}명, 관리자 통보`);
      }
    }

    // 6) 관리자 DM 이나 아카이브가 계속 실패해도 무한 폴링하지 않는다 — 유예 기간이 지나면 강제 종료.
    if (!state.closedAt && dayIndex >= windowDays + GRACE_DAYS) {
      state.closedAt = new Date().toISOString();
      state.abandoned = true;
      save(state);
      summary.closed += 1;
      console.error(`  [confirm] ${yearMonth} 유예 기간(${GRACE_DAYS}일) 초과 — 미완료 상태로 추적 종료`);
      // 조용히 끝내지 않는다 — 무엇이 안 끝났는지 알려야 한다. 실패해도 이미 닫았으니 재시도는 없다.
      const stuck = [];
      if (state.targets.some((t) => t.confirmedAt && !t.adminNotified)) stuck.push('관리자 진행 알림');
      if (onAllConfirmed && !state.archivedAt && state.targets.every((t) => t.confirmedAt)) stuck.push('아카이브 사본 생성');
      if (stuck.length) {
        await notifyAdmin(`⚠️ ${monthLabel(yearMonth)} 확인 추적을 미완료 상태로 종료했습니다\n\n`
          + `${GRACE_DAYS}일간 재시도했으나 실패: ${stuck.join(', ')}\n`
          + '수동 확인이 필요합니다.');
      }
    }
  }

  // 폴링 + 독촉 + 마감 요약을 한 번에 처리. 10분 간격 cron 과 startup catch-up 둘 다 호출.
  // 모든 분기가 "성공 후 기록" 이라 tick 이 누락/중복돼도 중복 발송되지 않고, 실패분은 다음 tick 이 재시도한다.
  async function tick({ now = kstNow() } = {}) {
    const summary = { checked: 0, newlyConfirmed: 0, adminNotices: 0, remindersSent: 0, archived: 0, closed: 0, skipped: false };
    if (!acquireLock()) {
      summary.skipped = true;
      console.error('  [confirm] 다른 tick 이 진행 중 — skip');
      return summary;
    }
    try {
      for (const yearMonth of listYearMonths()) {
        await tickMonth(yearMonth, now, summary);
      }
    } finally {
      releaseLock();
    }
    return summary;
  }

  return { recordCapture, tick, load, listYearMonths, statePath };
}

// 관리자 = config.adminSlackId, 없으면 config.adminName(기본 '박성준') 계정, 없으면 첫 계정.
function resolveAdminSlackId(config) {
  if (config && config.adminSlackId) return config.adminSlackId;
  const accounts = (config && config.accounts) || [];
  const byName = accounts.find((a) => a.name === ((config && config.adminName) || '박성준'));
  return (byName && byName.slackId) || (accounts[0] && accounts[0].slackId) || null;
}

module.exports = {
  createConfirmTracker,
  buildConfirmNotice,
  buildAdminProgressDM,
  buildReminderDM,
  buildFinalSummaryDM,
  resolveAdminSlackId,
  DEFAULT_EMOJIS,
  DEFAULTS,
  GRACE_DAYS,
};
