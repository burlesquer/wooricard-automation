#!/usr/bin/env node
// 캡처본 확인 추적(lib/confirm.js) 테스트 — 리액션 집계, 관리자 알림, 독촉 윈도우, 마감,
// 전송 실패 재시도, 재캡처 병합, tick 락.
// 실제 발화는 매월 1일 + 이후 2일이라 실시간 검증이 불가능해 시각을 주입해 돌린다.
// 실행: node scripts/test-confirm.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createConfirmTracker, buildConfirmNotice, resolveAdminSlackId, GRACE_DAYS,
} = require('../lib/confirm');

const ADMIN = 'U_ADMIN';
const TARGETS = [
  { name: '박성준', slackId: 'U_ADMIN', channel: 'D1', ts: '100.1', permalink: 'https://slack/1' },
  { name: '홍길동', slackId: 'U_MIN', channel: 'D2', ts: '200.2', permalink: 'https://slack/2' },
  { name: '임동건', slackId: 'U_DONG', channel: 'D3', ts: '300.3', permalink: 'https://slack/3' },
];
const TS_OF = { U_ADMIN: '100.1', U_MIN: '200.2', U_DONG: '300.3' };
const CHECK = (users) => [{ name: 'white_check_mark', users, count: users.length }];

let pass = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-test-'));

// 리액션과 전송 실패를 테스트가 조작할 수 있는 Slack 스텁.
function makeSlack() {
  const sent = [];
  const reactions = {};
  const failFor = new Set();
  return {
    sent, failFor,
    send: async (msg, target) => {
      if (failFor.has(target)) return false; // 실제 lib/slack.js 의 send 도 실패 시 false
      sent.push({ target, msg });
      return true;
    },
    getReactionUsers: async (_channel, ts) => reactions[ts] || [],
    react: (user) => { reactions[TS_OF[user]] = CHECK([user]); },
    reactRaw: (ts, r) => { reactions[ts] = r; },
    to: (target) => sent.filter((s) => s.target === target),
    clear: () => { sent.length = 0; },
  };
}
async function setup({ targets = TARGETS, options = {}, expected = null } = {}) {
  const slack = makeSlack();
  const dir = tmpDir();
  const tracker = createConfirmTracker({ stateDir: dir, slack, adminSlackId: ADMIN, options });
  await tracker.recordCapture({ yearMonth: '2026-12', targets, expected, now: new Date(2027, 0, 1, 9, 30) });
  return { slack, tracker, dir };
}
const at = (day, hour, min = 0) => ({ now: new Date(2027, 0, day, hour, min) });
const reminderDates = (tracker, slackId) =>
  tracker.load('2026-12').targets.find((t) => t.slackId === slackId).remindersSent;

(async () => {
  console.log('recordCapture');
  {
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack: makeSlack(), adminSlackId: ADMIN });
    const state = await tracker.recordCapture({
      yearMonth: '2026-12',
      targets: [TARGETS[0], { name: '바기', slackId: 'U_X', channel: 'D9', ts: null }],
      now: new Date(2027, 0, 1, 9, 30),
    });
    check('ts 없는 대상은 추적에서 제외', () => {
      assert.strictEqual(state.targets.length, 1);
      assert.strictEqual(state.targets[0].name, '박성준');
      assert.strictEqual(state.captureKstDate, '2027-01-01');
    });
  }
  {
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack: makeSlack(), adminSlackId: ADMIN });
    const empty = await tracker.recordCapture({ yearMonth: '2026-12', targets: [] });
    check('추적 대상이 아무도 없으면 상태를 만들지 않음', () => assert.strictEqual(empty, null));
  }
  check('안내 문구에 ✅ 와 기한이 포함', () => {
    const notice = buildConfirmNotice();
    assert.ok(notice.includes('✅') && notice.includes('3일'));
  });

  console.log('리액션 집계 → 관리자 알림');
  {
    const { slack, tracker } = await setup();
    slack.react('U_DONG');
    await tracker.tick(at(1, 10));
    check('체크 1건 → 관리자에게 진행 상황 1건', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 1);
      assert.ok(m[0].msg.includes('임동건님이 확인했습니다'));
      assert.ok(m[0].msg.includes('1/3명 확인'));
      assert.ok(m[0].msg.includes('미확인: 박성준, 홍길동'));
    });
    await tracker.tick(at(1, 11));
    check('같은 체크를 재감지해도 알림 중복 없음', () => assert.strictEqual(slack.to(ADMIN).length, 1));
    slack.reactRaw('100.1', [{ name: 'heavy_check_mark', users: ['U_ADMIN'], count: 1 }]);
    await tracker.tick(at(1, 12));
    check('✔️ 로 눌러도 인정 + 관리자 본인 체크도 집계', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 2);
      assert.ok(m[1].msg.includes('박성준님이 확인했습니다') && m[1].msg.includes('2/3명 확인'));
    });
  }
  {
    const { slack, tracker } = await setup();
    slack.reactRaw('200.2', [{ name: 'eyes', users: ['U_MIN'], count: 1 }]);
    await tracker.tick(at(1, 10));
    check('인정 목록 밖 이모지는 무시', () => assert.strictEqual(slack.to(ADMIN).length, 0));
    slack.reactRaw('200.2', CHECK(['U_DONG']));
    await tracker.tick(at(1, 11));
    check('남이 누른 체크는 본인 확인으로 인정 안 함', () => assert.strictEqual(slack.to(ADMIN).length, 0));
  }

  console.log('독촉 DM 윈도우');
  {
    const { slack, tracker } = await setup();
    await tracker.tick(at(1, 9, 30));
    check('캡처 당일(D) 은 독촉 없음', () => assert.strictEqual(slack.to('U_MIN').length, 0));
    await tracker.tick(at(2, 9, 0));
    check('D+1 캡처 시각(09:30) 전에는 독촉 없음', () => assert.strictEqual(slack.to('U_MIN').length, 0));
    await tracker.tick(at(2, 9, 30));
    check('D+1 09:30 → 미확인자 전원에게 독촉', () => {
      assert.strictEqual(slack.to('U_MIN').length, 1);
      assert.strictEqual(slack.to('U_DONG').length, 1);
      assert.ok(slack.to('U_MIN')[0].msg.includes('https://slack/2'));
      assert.ok(slack.to('U_MIN')[0].msg.includes('1월 1일에 보낸 캡처본'));
    });
    await tracker.tick(at(2, 14));
    check('같은 날 재tick 시 독촉 재발송 없음', () => assert.strictEqual(slack.to('U_MIN').length, 1));
    slack.react('U_DONG');
    await tracker.tick(at(3, 9, 30));
    check('D+2 독촉은 아직 미확인인 사람에게만', () => {
      assert.strictEqual(slack.to('U_MIN').length, 2);
      assert.strictEqual(slack.to('U_DONG').length, 1);
      assert.ok(slack.to('U_MIN')[1].msg.includes('마지막 날'));
    });
  }

  console.log('마감');
  {
    const { slack, tracker } = await setup();
    await tracker.tick(at(4, 0, 10));
    check('D+3 자정 tick 은 마감 요약을 보내지 않음', () => assert.strictEqual(slack.to(ADMIN).length, 0));
    await tracker.tick(at(4, 9, 30));
    check('D+3 09:30 → 관리자에게 마감 요약 1회', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 1);
      assert.ok(m[0].msg.includes('확인 마감') && m[0].msg.includes('0/3명'));
      assert.ok(m[0].msg.includes('미확인: 박성준, 홍길동, 임동건'));
    });
    check('윈도우 밖에서는 독촉 안 보냄', () => assert.strictEqual(slack.to('U_MIN').length, 0));
    await tracker.tick(at(5, 9, 30));
    check('마감 후 tick 은 무동작', () => assert.strictEqual(slack.to(ADMIN).length, 1));
  }
  {
    const { slack, tracker } = await setup();
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(1, 10));
    check('전원 확인 → 전원 완료 표기 + 조기 종료', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 3);
      assert.ok(m[2].msg.includes('3/3명 확인') && m[2].msg.includes('전원 완료'));
      assert.ok(tracker.load('2026-12').closedAt);
    });
    slack.clear();
    await tracker.tick(at(4, 9, 30));
    check('전원 확인했으면 마감 요약을 보내지 않음', () => assert.strictEqual(slack.sent.length, 0));
  }
  {
    // 리뷰 지적: D+2 마지막 독촉 뒤 자정을 넘겨 들어온 체크가 묻히면 안 된다.
    const { slack, tracker } = await setup();
    slack.react('U_ADMIN'); slack.react('U_MIN');
    await tracker.tick(at(3, 23, 50));
    slack.clear();
    slack.react('U_DONG');
    await tracker.tick(at(4, 0, 0));
    check('D+3 자정에 들어온 마지막 체크도 전원 완료 알림 발송', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 1);
      assert.ok(m[0].msg.includes('임동건님이 확인했습니다') && m[0].msg.includes('전원 완료'));
      assert.ok(tracker.load('2026-12').closedAt);
    });
  }

  console.log('전송 실패 재시도 (리뷰 지적 1)');
  {
    const { slack, tracker } = await setup();
    slack.failFor.add('U_MIN');
    await tracker.tick(at(2, 9, 30));
    check('독촉 전송 실패는 발송 완료로 기록하지 않음', () => {
      assert.deepStrictEqual(reminderDates(tracker, 'U_MIN'), []);
      assert.deepStrictEqual(reminderDates(tracker, 'U_DONG'), ['2027-01-02']);
    });
    slack.failFor.delete('U_MIN');
    await tracker.tick(at(2, 9, 40));
    check('다음 tick 이 실패한 사람에게만 재발송', () => {
      assert.strictEqual(slack.to('U_MIN').length, 1);
      assert.strictEqual(slack.to('U_DONG').length, 1);
      assert.deepStrictEqual(reminderDates(tracker, 'U_MIN'), ['2027-01-02']);
    });
  }
  {
    const { slack, tracker } = await setup();
    slack.failFor.add(ADMIN);
    slack.react('U_DONG');
    await tracker.tick(at(1, 10));
    check('관리자 진행 알림 실패 시 미발송으로 남김', () => {
      assert.strictEqual(slack.to(ADMIN).length, 0);
      const t = tracker.load('2026-12').targets.find((x) => x.slackId === 'U_DONG');
      assert.ok(t.confirmedAt, '확인 사실 자체는 기록되어야 함');
      assert.strictEqual(t.adminNotified, false);
    });
    slack.failFor.delete(ADMIN);
    await tracker.tick(at(1, 11));
    check('다음 tick 이 진행 알림 재발송', () => {
      assert.strictEqual(slack.to(ADMIN).length, 1);
      assert.ok(slack.to(ADMIN)[0].msg.includes('임동건님이 확인했습니다'));
    });
  }
  {
    const { slack, tracker } = await setup();
    slack.failFor.add(ADMIN);
    await tracker.tick(at(4, 9, 30));
    check('마감 요약 실패 시 닫지 않음', () => {
      assert.strictEqual(tracker.load('2026-12').finalSummarySent, false);
      assert.strictEqual(tracker.load('2026-12').closedAt, null);
    });
    slack.failFor.delete(ADMIN);
    await tracker.tick(at(4, 9, 40));
    check('다음 tick 이 마감 요약 재발송 후 종료', () => {
      assert.strictEqual(slack.to(ADMIN).length, 1);
      assert.ok(tracker.load('2026-12').closedAt);
    });
  }
  {
    const { slack, tracker } = await setup();
    slack.failFor.add(ADMIN);
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(1, 10));
    check('진행 알림이 안 나갔으면 전원 확인이어도 닫지 않음', () => {
      assert.strictEqual(tracker.load('2026-12').closedAt, null);
    });
    await tracker.tick(at(4 + GRACE_DAYS, 9, 30));
    check(`유예 ${GRACE_DAYS}일 초과 시 강제 종료 (무한 폴링 방지)`, () => {
      const st = tracker.load('2026-12');
      assert.ok(st.closedAt);
      assert.strictEqual(st.abandoned, true);
    });
  }

  console.log('서버 다운 시나리오');
  {
    const { slack, tracker } = await setup();
    slack.react('U_MIN'); slack.react('U_DONG');
    await tracker.tick(at(5, 11));
    check('윈도우 밖 첫 tick 도 리액션을 먼저 집계해 마감 요약에 반영', () => {
      const summary = slack.to(ADMIN).find((m) => m.msg.includes('확인 마감'));
      assert.ok(summary, '마감 요약이 있어야 함');
      assert.ok(summary.msg.includes('2/3명'), '다운 중 눌린 체크가 반영돼야 함');
      assert.ok(summary.msg.includes('미확인: 박성준'));
    });
    check('다운 중 독촉은 소급 발송하지 않음', () => {
      assert.strictEqual(slack.to('U_MIN').length, 0);
      assert.strictEqual(slack.to('U_DONG').length, 0);
    });
  }
  {
    const { slack, tracker } = await setup();
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(6, 9, 30));
    check('다운 중 전원 체크 → 마감 요약 대신 전원 완료 통보', () => {
      const m = slack.to(ADMIN);
      assert.ok(m.length > 0 && m[m.length - 1].msg.includes('전원 완료'));
      assert.ok(!m.some((x) => x.msg.includes('확인 마감')));
      assert.ok(tracker.load('2026-12').closedAt);
    });
  }
  {
    const { slack, tracker } = await setup();
    await tracker.tick(at(3, 11));
    check('D+1 을 놓쳤어도 D+2 독촉은 정상 발송', () => {
      assert.strictEqual(slack.to('U_MIN').length, 1);
      assert.ok(slack.to('U_MIN')[0].msg.includes('마지막 날'));
    });
    check('놓친 D+1 독촉을 소급 발송하지 않음', () => {
      assert.deepStrictEqual(reminderDates(tracker, 'U_MIN'), ['2027-01-03']);
    });
  }
  {
    const slack = makeSlack();
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack, adminSlackId: ADMIN });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: TARGETS, now: new Date(2027, 0, 3, 14, 20) });
    check('캡처일은 달력 1일이 아니라 실제 발송일', () => {
      assert.strictEqual(tracker.load('2026-12').captureKstDate, '2027-01-03');
    });
    await tracker.tick(at(3, 23));
    check('늦게 보낸 당일에는 독촉 없음', () => assert.strictEqual(slack.to('U_MIN').length, 0));
    await tracker.tick(at(4, 9, 30));
    check('발송 다음날 09:30 부터 독촉 + 문구에 실제 발송일 표기', () => {
      assert.strictEqual(slack.to('U_MIN').length, 1);
      assert.ok(slack.to('U_MIN')[0].msg.includes('1월 3일에 보낸 캡처본'));
    });
  }

  console.log('재캡처 병합 (리뷰 지적 3)');
  {
    const { slack, tracker } = await setup();
    slack.react('U_MIN');
    await tracker.tick(at(2, 9, 30));
    slack.clear();
    // 같은 달을 다시 캡처 — 임동건은 업로드 실패해 목록에서 빠진 상황
    await tracker.recordCapture({
      yearMonth: '2026-12',
      targets: [TARGETS[0], { ...TARGETS[1], ts: '200.9' }],
      expected: 3,
      now: new Date(2027, 0, 2, 15, 0),
    });
    const st = tracker.load('2026-12');
    check('재캡처가 기존 확인 기록을 덮어쓰지 않음', () => {
      const min = st.targets.find((t) => t.slackId === 'U_MIN');
      assert.ok(min.confirmedAt, '이미 확인한 사람은 확인 상태 유지');
      assert.strictEqual(min.ts, '200.9', '새 메시지 ts 로 갱신');
    });
    check('재캡처에서 빠진 대상의 추적을 잃지 않음', () => {
      const dong = st.targets.find((t) => t.slackId === 'U_DONG');
      assert.ok(dong, '임동건이 유지되어야 함');
      assert.strictEqual(dong.ts, '300.3');
    });
    check('재캡처로 윈도우가 실제 발송일 기준으로 재시작', () => {
      assert.strictEqual(st.captureKstDate, '2027-01-02');
      assert.strictEqual(st.closedAt, null);
    });
    await tracker.tick(at(2, 16));
    check('재캡처 당일에는 독촉 없음 (당일 제외 규칙 유지)', () => {
      assert.strictEqual(slack.to('U_DONG').length, 0);
    });
  }

  console.log('tick 락 (리뷰 지적 5)');
  {
    const { slack, tracker, dir } = await setup();
    fs.writeFileSync(path.join(dir, '.tick.lock'), JSON.stringify({ pid: 999 }));
    slack.react('U_DONG');
    const res = await tracker.tick(at(1, 10));
    check('다른 프로세스가 tick 중이면 건너뜀', () => {
      assert.strictEqual(res.skipped, true);
      assert.strictEqual(slack.to(ADMIN).length, 0);
    });
    const old = Date.now() - 60 * 60 * 1000;
    fs.utimesSync(path.join(dir, '.tick.lock'), old / 1000, old / 1000);
    const res2 = await tracker.tick(at(1, 10));
    check('오래된 락은 회수하고 진행', () => {
      assert.strictEqual(res2.skipped, false);
      assert.strictEqual(slack.to(ADMIN).length, 1);
    });
    check('tick 종료 후 락 해제', () => {
      assert.strictEqual(fs.existsSync(path.join(dir, '.tick.lock')), false);
    });
  }

  console.log('추적 누락 경고');
  {
    const slack = makeSlack();
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack, adminSlackId: ADMIN });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: [TARGETS[0]], expected: 3, now: new Date(2027, 0, 1, 9, 30) });
    check('일부만 추적되면 관리자에게 경고', () => {
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 1);
      assert.ok(m[0].msg.includes('추적 누락') && m[0].msg.includes('1/3명'));
      assert.ok(m[0].msg.includes('추적 중: 박성준'));
    });
    await tracker.tick(at(4, 9, 30));
    check('마감 요약이 추적 누락 인원을 함께 알림', () => {
      const s = slack.to(ADMIN).find((x) => x.msg.includes('확인 마감'));
      assert.ok(s.msg.includes('0/3명'));
      assert.ok(s.msg.includes('추적 자체가 안 된 인원 2명'));
    });
  }
  {
    const slack = makeSlack();
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack, adminSlackId: ADMIN });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: [], expected: 3, now: new Date(2027, 0, 1, 9, 30) });
    check('전원 추적 실패면 경고만 보내고 상태는 만들지 않음', () => {
      assert.strictEqual(slack.to(ADMIN).length, 1);
      assert.ok(slack.to(ADMIN)[0].msg.includes('0/3명'));
      assert.strictEqual(tracker.load('2026-12'), null);
    });
  }
  {
    const slack = makeSlack();
    const tracker = createConfirmTracker({ stateDir: tmpDir(), slack, adminSlackId: ADMIN });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: TARGETS, expected: 3, now: new Date(2027, 0, 1, 9, 30) });
    check('전원 추적되면 경고 없음', () => assert.strictEqual(slack.to(ADMIN).length, 0));
  }

  console.log('아카이브 훅 (전원 확인 시 확정본 복사)');
  {
    const calls = [];
    const slack = makeSlack();
    const tracker = createConfirmTracker({
      stateDir: tmpDir(), slack, adminSlackId: ADMIN,
      onAllConfirmed: async ({ yearMonth }) => { calls.push(yearMonth); return { ok: true, path: '/dl/2026년_12월_복리후생비.xlsx' }; },
    });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: TARGETS, now: new Date(2027, 0, 1, 9, 30) });
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(1, 10));
    check('전원 확인되면 아카이브 훅을 캡처한 달로 1회 호출', () => {
      assert.deepStrictEqual(calls, ['2026-12']);
    });
    check('아카이브 경로를 상태에 기록하고 종료', () => {
      const st = tracker.load('2026-12');
      assert.ok(st.archivedAt);
      assert.strictEqual(st.archivePath, '/dl/2026년_12월_복리후생비.xlsx');
      assert.ok(st.closedAt);
    });
    await tracker.tick(at(1, 11));
    check('종료 후에는 훅을 다시 호출하지 않음', () => assert.strictEqual(calls.length, 1));
  }
  {
    let fail = true;
    const calls = [];
    const slack = makeSlack();
    const tracker = createConfirmTracker({
      stateDir: tmpDir(), slack, adminSlackId: ADMIN,
      onAllConfirmed: async ({ yearMonth }) => {
        calls.push(yearMonth);
        if (fail) throw new Error('다운로드 폴더 쓰기 실패');
        return { ok: true, path: '/dl/ok.xlsx' };
      },
    });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: TARGETS, now: new Date(2027, 0, 1, 9, 30) });
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(1, 10));
    check('아카이브가 실패하면 추적을 닫지 않음', () => {
      const st = tracker.load('2026-12');
      assert.strictEqual(st.closedAt, null);
      assert.ok(!st.archivedAt);
    });
    fail = false;
    await tracker.tick(at(1, 11));
    check('다음 tick 이 아카이브를 재시도하고 종료', () => {
      assert.strictEqual(calls.length, 2);
      const st = tracker.load('2026-12');
      assert.ok(st.archivedAt && st.closedAt);
    });
  }
  {
    const slack = makeSlack();
    const tracker = createConfirmTracker({
      stateDir: tmpDir(), slack, adminSlackId: ADMIN,
      onAllConfirmed: async () => ({ ok: false }),
    });
    await tracker.recordCapture({ yearMonth: '2026-12', targets: TARGETS, now: new Date(2027, 0, 1, 9, 30) });
    for (const u of ['U_ADMIN', 'U_MIN', 'U_DONG']) slack.react(u);
    await tracker.tick(at(1, 10));
    check('훅이 ok:false 를 주면 닫지 않음', () => assert.strictEqual(tracker.load('2026-12').closedAt, null));
    slack.clear();
    await tracker.tick(at(4 + GRACE_DAYS, 9, 30));
    check('유예 초과 시 무엇이 안 끝났는지 관리자에게 통보', () => {
      const st = tracker.load('2026-12');
      assert.ok(st.closedAt && st.abandoned);
      const m = slack.to(ADMIN);
      assert.strictEqual(m.length, 1);
      assert.ok(m[0].msg.includes('미완료 상태로 종료'));
      assert.ok(m[0].msg.includes('아카이브 사본 생성'));
    });
  }

  console.log('관리자 해석');
  check('config.adminSlackId 우선', () => assert.strictEqual(
    resolveAdminSlackId({ adminSlackId: 'U_SET', accounts: [{ name: '박성준', slackId: 'U_A' }] }), 'U_SET'));
  check('없으면 박성준 계정', () => assert.strictEqual(
    resolveAdminSlackId({ accounts: [{ name: '홍길동', slackId: 'U_B' }, { name: '박성준', slackId: 'U_A' }] }), 'U_A'));
  check('박성준도 없으면 첫 계정', () => assert.strictEqual(
    resolveAdminSlackId({ accounts: [{ name: '홍길동', slackId: 'U_B' }] }), 'U_B'));

  console.log(`\n${pass} passed${process.exitCode ? ', FAILURES above' : ''}`);
})();
