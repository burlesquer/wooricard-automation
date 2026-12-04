#!/usr/bin/env node
// 월 시트 생성(lib/xlsx.js createMonthSheet) 테스트 — 행높이 복구, 시트 속성 복사, B열 라벨, H열 수식.
// 열화된 시트를 인위로 만들어 복제했을 때 읽을 수 있는 높이로 복구되는지 확인한다.
// 실행: node scripts/test-sheet-create.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const { createXlsxStore, monthSheetName, DEFAULT_ROW_HEIGHTS } = require('../lib/xlsx');

let pass = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}

// 행높이가 열화된(7.05pt) 시트를 가진 워크북을 만든다 — 실제 2026년 12월 이전 상태 재현.
async function makeDegradedWorkbook({ rowHeight = 7.05, defaultRowHeight = 4.05 } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-test-')), 'wb.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('2026년 12월');
  ws.properties.defaultRowHeight = defaultRowHeight;
  ws.properties.dyDescent = 0;
  ws.getRow(7).values = [, , '12월', '카드번호', '부서명', '팀명', '이름', '한도금액', '전월잔액', '사용가능금액', '사용금액', '누적잔액'];
  for (let r = 8; r <= 10; r++) {
    const row = ws.getRow(r);
    row.values = [, , '12월', '5532-0000-0000-000' + r, '텝섹', '보안연구소', '사람' + r, 300000];
    row.getCell('H').value = { formula: `'2026년 11월'!K${r}`, result: 1000 * r };
    row.getCell('I').value = { formula: `G${r}+H${r}`, result: 300000 + 1000 * r };
    row.getCell('J').value = 5000;
    row.getCell('K').value = { formula: `I${r}-J${r}`, result: 295000 + 1000 * r };
  }
  ws.getRow(11).values = [, , '합계'];
  for (let r = 7; r <= 13; r++) ws.getRow(r).height = rowHeight;
  ws.getRow(13).height = 3.6; // 빈 여백행
  await wb.xlsx.writeFile(file);
  return file;
}

(async () => {
  console.log('행높이 복구');
  {
    const file = await makeDegradedWorkbook();
    await createXlsxStore(file).createMonthSheet('2027-01');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const src = wb.getWorksheet('2026년 12월');
    const ws = wb.getWorksheet('2027년 1월');
    check('열화된 원본(7.05pt)에서 복제해도 데이터 행은 바닥값까지 복구', () => {
      assert.strictEqual(src.getRow(8).height, 7.05, '원본은 그대로여야 함');
      for (const r of [7, 8, 9, 10]) {
        assert.ok(ws.getRow(r).height >= DEFAULT_ROW_HEIGHTS.data,
          `r${r} = ${ws.getRow(r).height} (기대 >= ${DEFAULT_ROW_HEIGHTS.data})`);
      }
    });
    check('빈 여백행은 건드리지 않음', () => assert.strictEqual(ws.getRow(13).height, 3.6));
    check('시트 defaultRowHeight 도 바닥값까지 복구', () => {
      assert.ok(ws.properties.defaultRowHeight >= DEFAULT_ROW_HEIGHTS.sheetDefault,
        `${ws.properties.defaultRowHeight} (기대 >= ${DEFAULT_ROW_HEIGHTS.sheetDefault})`);
    });
    check('dyDescent 는 원본 값을 물려받는다 (ExcelJS 기본 55 가 박히지 않음)', () => {
      assert.strictEqual(ws.properties.dyDescent, 0);
    });
  }
  {
    // 이미 여유로운 원본은 그대로 둔다 (불필요하게 키우지 않음)
    const file = await makeDegradedWorkbook({ rowHeight: 19.2, defaultRowHeight: 15 });
    await createXlsxStore(file).createMonthSheet('2027-01');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.getWorksheet('2027년 1월');
    check('원본이 이미 바닥값보다 크면 그 값을 유지', () => {
      assert.strictEqual(ws.getRow(8).height, 19.2);
      assert.strictEqual(ws.properties.defaultRowHeight, 15);
    });
  }
  {
    const file = await makeDegradedWorkbook();
    await createXlsxStore(file, { rowHeights: { data: 25, sheetDefault: 20 } }).createMonthSheet('2027-01');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.getWorksheet('2027년 1월');
    check('바닥값은 설정으로 덮어쓸 수 있다', () => {
      assert.strictEqual(ws.getRow(8).height, 25);
      assert.strictEqual(ws.properties.defaultRowHeight, 20);
    });
  }

  console.log('기존 동작 유지');
  {
    const file = await makeDegradedWorkbook();
    await createXlsxStore(file).createMonthSheet('2027-01');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.getWorksheet('2027년 1월');
    check('B열 월 라벨이 새 달로 갱신', () => {
      assert.strictEqual(ws.getCell('B7').value, '1월');
      assert.strictEqual(ws.getCell('B8').value, '1월');
      assert.strictEqual(ws.getCell('B11').value, '합계');
    });
    check('H열이 새 전월 시트를 참조', () => {
      const h8 = ws.getCell('H8').value;
      assert.strictEqual(h8.formula, "'2026년 12월'!K8");
    });
    check('J열(사용금액) 초기화', () => assert.strictEqual(ws.getCell('J8').value, null));
  }
  {
    const file = await makeDegradedWorkbook();
    const store = createXlsxStore(file);
    await store.createMonthSheet('2027-01');
    const again = await store.createMonthSheet('2027-01');
    check('같은 달을 또 요청하면 기존 시트명을 돌려준다', () => assert.strictEqual(again, '2027년 1월'));
  }
  check('monthSheetName 규칙', () => {
    assert.strictEqual(monthSheetName('2027-01'), '2027년 1월');
    assert.strictEqual(monthSheetName('2026-12'), '2026년 12월');
  });

  console.log(`\n${pass} passed${process.exitCode ? ', FAILURES above' : ''}`);
})();
