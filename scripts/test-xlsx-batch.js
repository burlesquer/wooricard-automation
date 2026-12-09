#!/usr/bin/env node
// 사용금액 일괄 기록(lib/xlsx.js writeUsageBatch) 테스트.
//
// 왜 이걸 검사하는가: 사람마다 워크북을 load/save 하면 (a) 저장 횟수만큼 파일이
// 통째로 다시 쓰여 읽는 쪽이 반쪽 파일을 볼 창이 열리고, (b) 동시 수집에서 늦게
// 저장한 쪽이 먼저 저장한 쪽의 J열을 조용히 덮어쓴다. 그래서 "저장은 1회" 가
// 성능 얘기가 아니라 정합성 조건이다 — 아래 2번이 그걸 못 박는다.
//
// 실행: node scripts/test-xlsx-batch.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const { createXlsxStore } = require('../lib/xlsx');

let pass = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

// 저장 횟수를 센다. ExcelJS 의 writeFile 을 감싸는 게 유일한 솔기다.
const probe = new ExcelJS.Workbook();
const XlsxProto = Object.getPrototypeOf(probe.xlsx);
const origWriteFile = XlsxProto.writeFile;
let writeCount = 0;
XlsxProto.writeFile = function (...a) { writeCount++; return origWriteFile.apply(this, a); };

// 사람 3명이 든 2026년 12월 시트. 행 8·9·10 = 사람, 11 = 합계.
async function makeWorkbook() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-batch-')), 'wb.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('2026년 12월');
  ws.getRow(7).values = [, , '12월', '카드번호', '부서명', '팀명', '이름', '한도금액', '전월잔액', '사용가능금액', '사용금액', '누적잔액'];
  for (let r = 8; r <= 10; r++) {
    const row = ws.getRow(r);
    row.values = [, , '12월', '5532-0000-0000-000' + r, '텝섹', '보안연구소', '사람' + r, 300000];
    row.getCell('H').value = { formula: `'2026년 11월'!K${r}`, result: 1000 * r };
    row.getCell('I').value = { formula: `G${r}+H${r}`, result: 300000 + 1000 * r };
    row.getCell('J').value = 0;
    row.getCell('K').value = { formula: `I${r}-J${r}`, result: 300000 + 1000 * r };
  }
  ws.getRow(11).values = [, , '합계'];
  await wb.xlsx.writeFile(file);
  return file;
}

const read = async (file) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.getWorksheet('2026년 12월');
};
const cached = (cell) => (cell.value && typeof cell.value === 'object' ? cell.value.result : cell.value);

(async () => {
  console.log('여러 사람 일괄 기록');
  {
    const file = await makeWorkbook();
    const store = createXlsxStore(file);
    writeCount = 0;
    const res = await store.writeUsageBatch([
      { name: '사람8', sheetRow: 8, amount: 73500 },
      { name: '사람9', sheetRow: 9, amount: 148060 },
      { name: '사람10', sheetRow: 10, amount: 79200 },
    ], '2026-12');
    const ws = await read(file);

    check('3명 모두 기록되고 ok=true', () => {
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.written, 3);
      assert.deepStrictEqual(res.failed, []);
    });
    check('J열 값이 사람별로 정확하다', () => {
      assert.strictEqual(ws.getCell('J8').value, 73500);
      assert.strictEqual(ws.getCell('J9').value, 148060);
      assert.strictEqual(ws.getCell('J10').value, 79200);
    });
    check('저장은 정확히 1회 (사람 수만큼 저장하지 않는다)', () => {
      assert.strictEqual(writeCount, 1, `저장 ${writeCount}회 — 1회여야 한다`);
    });
    check('K열 캐시값이 사람별로 I-J 로 갱신된다', () => {
      assert.strictEqual(cached(ws.getCell('K8')), 308000 - 73500);
      assert.strictEqual(cached(ws.getCell('K9')), 309000 - 148060);
      assert.strictEqual(cached(ws.getCell('K10')), 310000 - 79200);
    });
    check('K열 수식 자체는 그대로 남는다', () => {
      assert.strictEqual(ws.getCell('K8').value.formula, 'I8-J8');
    });
    check('H열(전월잔액)은 건드리지 않는다 — 전월 시트를 가리키는 값이다', () => {
      assert.strictEqual(ws.getCell('H8').value.formula, "'2026년 11월'!K8");
    });
  }

  console.log('부분 실패 처리');
  {
    const file = await makeWorkbook();
    const store = createXlsxStore(file);
    writeCount = 0;
    const res = await store.writeUsageBatch([
      { name: '행없음', amount: 999 },            // sheetRow 미설정
      { name: '사람9', sheetRow: 9, amount: 5000 },
    ], '2026-12');
    const ws = await read(file);
    check('row 없는 사람은 건너뛰고 나머지는 기록된다', () => {
      assert.strictEqual(res.written, 1);
      assert.strictEqual(ws.getCell('J9').value, 5000);
    });
    check('건너뛴 사람 때문에 저장이 늘지 않는다', () => {
      assert.strictEqual(writeCount, 1, `저장 ${writeCount}회`);
    });
  }

  console.log('시트가 없을 때');
  {
    const file = await makeWorkbook();
    const store = createXlsxStore(file);
    writeCount = 0;
    const res = await store.writeUsageBatch([{ name: '사람8', sheetRow: 8, amount: 1 }], '2027-05');
    check('없는 달이면 ok=false 이고 아무것도 쓰지 않는다 (부분 기록 금지)', () => {
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.written, 0);
      assert.strictEqual(writeCount, 0, `저장 ${writeCount}회 — 0이어야 한다`);
    });
    check('실패한 사람이 이유와 함께 보고된다', () => {
      assert.strictEqual(res.failed.length, 1);
      assert.strictEqual(res.failed[0].name, '사람8');
      assert.ok(res.failed[0].reason, '이유가 비었다');
    });
  }

  console.log('빈 입력');
  {
    const file = await makeWorkbook();
    const store = createXlsxStore(file);
    writeCount = 0;
    const res = await store.writeUsageBatch([], '2026-12');
    check('쓸 게 없으면 파일을 열지도 않는다', () => {
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.written, 0);
      assert.strictEqual(writeCount, 0);
    });
  }

  console.log('단건 writeUsage 계약 유지');
  {
    const file = await makeWorkbook();
    const store = createXlsxStore(file);
    const ok = await store.writeUsage(9, '2026-12', 4242);
    const bad = await store.writeUsage(9, '2027-05', 1);
    const ws = await read(file);
    check('성공 시 true 를 돌려주고 값이 들어간다', () => {
      assert.strictEqual(ok, true);
      assert.strictEqual(ws.getCell('J9').value, 4242);
    });
    check('없는 달이면 false', () => {
      assert.strictEqual(bad, false);
    });
  }

  XlsxProto.writeFile = origWriteFile;
  console.log(`\n${pass} passed`);
})();
