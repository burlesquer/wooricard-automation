#!/usr/bin/env node
// resolveDates() / parseHistoryData() 의 연·월 경계 회귀 테스트.
// 연 1회(12/31→1/1) 에만 터지는 버그라 실시간으로는 검증이 불가능해 시간을 고정해 돌린다.
// 실행: node scripts/test-history-dates.js
const assert = require('assert');
const { createHistoryFetcher } = require('../lib/history');

const RealDate = Date;
// new Date() 만 고정 시각을 반환하고, 인자 있는 생성자/정적 메서드는 원본 동작 유지.
function freezeKst(y, mo, d, h = 0, mi = 0) {
  const fixed = new RealDate(y, mo - 1, d, h, mi);
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixed.getTime()])); }
    static now() { return fixed.getTime(); }
  }
  global.Date = FakeDate;
  return () => { global.Date = RealDate; };
}

const stubSession = { evaluate: async () => '', navigateTo: async () => {}, screenshot: async () => null, sleep: async () => {} };
const stubLogin = { dismissPopups: async () => {}, injectPopupKiller: async () => {} };
const fetcher = (targetYearMonth) => createHistoryFetcher(stubSession, stubLogin, { historyUrl: 'x', targetYearMonth });

let pass = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

console.log('resolveDates — 연 경계');
check('1/1 월별캡처: 전년 12월을 조회한다', () => {
  const restore = freezeKst(2027, 1, 1, 9, 30);
  try {
    const r = fetcher('2026-12').resolveDates();
    assert.strictEqual(r.dateStart, '2026.12.01');
    assert.strictEqual(r.dateEnd, '2026.12.31');
    assert.strictEqual(r.monthLabel, '2026년12월');
    assert.strictEqual(r.yearMonth, '2026-12');
  } finally { restore(); }
});
check('12/31 23:59 → 자정 넘겨도 고정된 연·월 유지 (#15/#24)', () => {
  const locked = '2026-12';
  let restore = freezeKst(2026, 12, 31, 23, 59);
  const h = fetcher(locked);
  const before = h.resolveDates();
  restore();
  restore = freezeKst(2027, 1, 1, 0, 3);
  try {
    const after = h.resolveDates();
    assert.strictEqual(after.yearMonth, '2026-12');
    assert.strictEqual(after.dateStart, '2026.12.01');
    assert.strictEqual(after.dateEnd, '2026.12.31');
    assert.strictEqual(before.yearMonth, after.yearMonth);
  } finally { restore(); }
});
check('당월 조회는 종료일이 오늘', () => {
  const restore = freezeKst(2027, 1, 9, 14, 0);
  try {
    const r = fetcher('2027-01').resolveDates();
    assert.strictEqual(r.dateStart, '2027.01.01');
    assert.strictEqual(r.dateEnd, '2027.01.09');
  } finally { restore(); }
});
check('targetYearMonth 미지정 → 현재 연·월 fallback', () => {
  const restore = freezeKst(2027, 3, 5);
  try {
    const r = fetcher(null).resolveDates();
    assert.strictEqual(r.yearMonth, '2027-03');
    assert.strictEqual(r.dateEnd, '2027.03.05');
  } finally { restore(); }
});

console.log('resolveDates — 말일 계산');
const lastDayCases = [
  ['2028-02', '2028.02.29', '윤년 2월'],
  ['2027-02', '2027.02.28', '평년 2월'],
  ['2026-11', '2026.11.30', '30일 달'],
  ['2026-12', '2026.12.31', '31일 달'],
];
for (const [ym, expected, label] of lastDayCases) {
  check(`${label} (${ym}) → ${expected}`, () => {
    const restore = freezeKst(2029, 6, 15);
    try { assert.strictEqual(fetcher(ym).resolveDates().dateEnd, expected); } finally { restore(); }
  });
}

console.log('입력 검증');
for (const bad of ['12', '2026-13', '2026-00', '2026/12', 'abc', '']) {
  check(`거부: ${JSON.stringify(bad)}`, () => { assert.throws(() => fetcher(bad)); });
}

console.log('parseHistoryData — 필터 prefix');
check('1/1 에 2026.12 거래를 집계한다', () => {
  const restore = freezeKst(2027, 1, 1, 9, 30);
  try {
    const h = fetcher('2026-12');
    const rows = [
      { APV_DY_8: '20261205', APV_NO_8: 'A1', APV_MCH_NM_40: '식당', APV_AM_10: '10000', CAN_AM_10: '0' },
      { APV_DY_8: '20261231', APV_NO_8: 'A2', APV_MCH_NM_40: '카페', APV_AM_10: '5000', CAN_AM_10: '0' },
      { APV_DY_8: '20270102', APV_NO_8: 'A3', APV_MCH_NM_40: '다음달', APV_AM_10: '7000', CAN_AM_10: '0' },
      { APV_DY_8: '20271205', APV_NO_8: 'A4', APV_MCH_NM_40: '내년동월', APV_AM_10: '9000', CAN_AM_10: '0' },
    ];
    const parsed = h.parseHistoryData({ sbgridRows: rows }, { name: 'test' });
    assert.strictEqual(parsed.items.length, 2);
    assert.strictEqual(parsed.totalAmount, 15000);
    assert.deepStrictEqual(parsed.items.map((i) => i.approvalNo), ['A1', 'A2']);
  } finally { restore(); }
});
check('취소금액 차감 후 0원 이하 건은 제외', () => {
  const restore = freezeKst(2026, 12, 10);
  try {
    const parsed = fetcher('2026-12').parseHistoryData({ sbgridRows: [
      { APV_DY_8: '20261201', APV_NO_8: 'B1', APV_MCH_NM_40: '취소', APV_AM_10: '8000', CAN_AM_10: '8000' },
      { APV_DY_8: '20261202', APV_NO_8: 'B2', APV_MCH_NM_40: '부분취소', APV_AM_10: '8000', CAN_AM_10: '3000' },
    ] }, { name: 'test' });
    assert.strictEqual(parsed.items.length, 1);
    assert.strictEqual(parsed.totalAmount, 5000);
  } finally { restore(); }
});

console.log(`\n${pass} passed${process.exitCode ? ', FAILURES above' : ''}`);
