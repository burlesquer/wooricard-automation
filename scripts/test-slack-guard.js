/* Slack DM 전용 가드 — lib/slack.js
 *
 * 왜 이 테스트가 있나: config.adminSlackId 는 자유 입력 칸이고, Slack 의
 * chat.postMessage 는 사용자 ID 와 채널 ID 를 구분하지 않고 받는다. 그 칸에
 * 채널 ID 가 한 번 들어가면 "미확인: 박성준, 임동건" 같은 개인별 카드 사용
 * 상태가 공개 채널에 올라가고, Slack 메시지는 되돌릴 수 없다.
 *
 * 그래서 가드는 화이트리스트다 — 모르는 접두사는 통과가 아니라 거부다.
 */
const assert = require('assert');
const { dmTargetProblem, createSlackClient } = require('../lib/slack');

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fails.push(name); console.log('  FAIL ' + name + '\n       ' + e.message); }
}
// console.error 를 받아 적는다 — 거부 사유를 눈으로 확인해야 순서를 검증할 수 있다.
function capture(fn) {
  const logs = []; const real = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  return Promise.resolve(fn()).then((r) => { console.error = real; return { r, logs }; },
    (e) => { console.error = real; throw e; });
}

(async () => {
  console.log('\n대상 ID 판정');
  const ok = ['U09ABC123', 'W09ABC123', 'D09ABC123', '  U09ABC123  '];
  for (const id of ok) {
    check(`사람·DM 은 통과: ${JSON.stringify(id)}`, () => {
      assert.strictEqual(dmTargetProblem(id), null, '막혔다: ' + dmTargetProblem(id));
    });
  }
  const bad = {
    'C09XYZ999': '공개 채널',
    'G09XYZ999': '비공개 채널',
    '#복리후생비': '채널 이름',
    'u09abc123': '소문자 — 모양이 다르면 거부한다',
    'T09ABC123': '모르는 접두사(팀 ID) — 화이트리스트에 없다',
    '': '빈 값',
  };
  for (const [id, why] of Object.entries(bad)) {
    check(`거부: ${JSON.stringify(id)} (${why})`, () => {
      const p = dmTargetProblem(id);
      assert.ok(p, '통과해 버렸다');
    });
  }
  check('null 도 거부', () => { assert.ok(dmTargetProblem(null)); });
  check('undefined 도 거부', () => { assert.ok(dmTargetProblem(undefined)); });

  console.log('\n보내기 — 토큰 확인보다 대상 확인이 먼저다');
  // 토큰이 없어도 서버는 떠야 하므로 disabled 로 만든다 (client 는 null).
  const slack = createSlackClient({ token: null, disabled: true });

  {
    const { r, logs } = await capture(() => slack.send('내역', 'C09XYZ999'));
    check('채널로는 보내지 않는다', () => { assert.strictEqual(r, false); });
    check('거부 사유가 로그에 남는다 (토큰 탓으로 넘기지 않는다)', () => {
      assert.ok(/거부/.test(logs.join('|')), '로그: ' + JSON.stringify(logs));
      assert.ok(!/no token/.test(logs.join('|')),
        '토큰 없음으로 먼저 걸렀다 — 채널 발송 시도가 기록되지 않는다: ' + JSON.stringify(logs));
    });
  }
  {
    const { r, logs } = await capture(() => slack.send('내역', 'U09ABC123'));
    check('사람에게는 가드가 길을 막지 않는다', () => {
      assert.strictEqual(r, false, '토큰이 없으니 false 가 맞다');
      assert.ok(/no token/.test(logs.join('|')),
        '대상이 멀쩡한데 가드에 걸렸다: ' + JSON.stringify(logs));
    });
  }

  console.log('\n파일 올리기도 같은 문을 지난다');
  {
    const { r, logs } = await capture(() => slack.uploadFile('C09XYZ999', 'C:/없는파일.xlsx'));
    check('채널로는 파일을 올리지 않는다', () => {
      assert.strictEqual(r, null);
      assert.ok(/거부/.test(logs.join('|')), '로그: ' + JSON.stringify(logs));
    });
  }
  {
    const { r, logs } = await capture(() => slack.uploadFile('U09ABC123', ''));
    check('파일 경로가 비면 거부한다', () => {
      assert.strictEqual(r, null);
      assert.ok(/경로/.test(logs.join('|')), '로그: ' + JSON.stringify(logs));
    });
  }
  {
    const { r, logs } = await capture(() => slack.uploadFile('U09ABC123', 'C:/없는파일.xlsx'));
    check('사람에게는 가드가 길을 막지 않는다', () => {
      assert.strictEqual(r, null, '토큰이 없으니 null 이 맞다');
      assert.ok(/no token/.test(logs.join('|')),
        '대상이 멀쩡한데 가드에 걸렸다: ' + JSON.stringify(logs));
    });
  }

  console.log('');
  if (fails.length) { console.log(`${pass} passed, ${fails.length} FAILED: ${fails.join(', ')}`); process.exit(1); }
  console.log(`${pass} passed`);
})();
