#!/usr/bin/env node
// 확정본 아카이브(lib/export.js) 테스트 — OS 별 다운로드 경로, 파일명, 제거 대상 시트.
// 실제 워크북 사본으로 동작을 검증한다 (원본은 건드리지 않는다).
// 실행: node scripts/test-export.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const { createArchiveExporter, resolveDownloadsDir, archiveFileName, nextYearMonth } = require('../lib/export');

let pass = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'export-test-'));
const SOURCE = path.join(__dirname, '..', '복리후생비.xlsx');

(async () => {
  console.log('다운로드 폴더 해석');
  check('win32 → USERPROFILE\Downloads', () => {
    const d = resolveDownloadsDir({ platform: 'win32', env: { USERPROFILE: 'C:\Users\dk' } });
    assert.ok(d.includes('Downloads') && d.includes('dk'));
  });
  check('darwin → $HOME/Downloads', () => {
    const d = resolveDownloadsDir({ platform: 'darwin', env: { HOME: '/Users/dk' } });
    assert.ok(d.includes('Downloads') && d.includes('dk'));
  });
  check('linux → $HOME/Downloads', () => {
    const d = resolveDownloadsDir({ platform: 'linux', env: { HOME: '/home/dk' } });
    assert.ok(d.includes('Downloads'));
  });
  check('linux → XDG_DOWNLOAD_DIR 우선', () => {
    assert.strictEqual(
      resolveDownloadsDir({ platform: 'linux', env: { HOME: '/home/dk', XDG_DOWNLOAD_DIR: '/home/dk/내려받기' } }),
      '/home/dk/내려받기');
  });

  console.log('파일명 / 제거 대상');
  check('2026-11 → 2026년_11월_복리후생비.xlsx', () => assert.strictEqual(archiveFileName('2026-11'), '2026년_11월_복리후생비.xlsx'));
  check('2026-01 → 월에 0 을 붙이지 않음', () => assert.strictEqual(archiveFileName('2026-01'), '2026년_1월_복리후생비.xlsx'));
  check('제거 대상은 캡처한 달의 다음 달', () => assert.strictEqual(nextYearMonth('2026-11'), '2026-12'));
  check('연 경계: 2026-12 → 2027-01', () => assert.strictEqual(nextYearMonth('2026-12'), '2027-01'));

  if (!fs.existsSync(SOURCE)) {
    console.log('\n(워크북이 없어 실제 복사 테스트 skip)');
    console.log(`\n${pass} passed`);
    return;
  }

  console.log('실제 워크북으로 사본 생성');
  {
    // 원본을 건드리지 않도록 사본을 소스로 쓴다.
    const workDir = tmpDir();
    const src = path.join(workDir, 'src.xlsx');
    fs.copyFileSync(SOURCE, src);
    const out = tmpDir();
    const exporter = createArchiveExporter({ sourcePath: src, downloadsDir: out });
    const res = await exporter.exportArchive({ capturedYearMonth: '2026-11' });

    check('지정한 폴더에 올바른 이름으로 생성', () => {
      assert.strictEqual(res.ok, true);
      assert.strictEqual(path.basename(res.path), '2026년_11월_복리후생비.xlsx');
      assert.strictEqual(path.dirname(res.path), out);
      assert.ok(fs.existsSync(res.path));
    });
    check('새로 생긴 다음 달(2026년 12월) 시트를 제거', () => {
      assert.strictEqual(res.removedSheet, '2026년 12월');
      assert.ok(!res.sheets.includes('2026년 12월'));
    });
    check('아카이브 대상 달 시트는 유지', () => assert.ok(res.sheets.includes('2026년 11월')));

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(res.path);
    check('사본을 다시 읽을 수 있고 시트 구성이 일치', () => {
      assert.deepStrictEqual(wb.worksheets.map((w) => w.name), res.sheets);
      assert.ok(!wb.getWorksheet('2026년 12월'));
    });
    check('남은 시트의 수식과 값이 보존', () => {
      const ws = wb.getWorksheet('2026년 11월');
      const h8 = ws.getCell('H8').value;
      assert.ok(h8 && typeof h8 === 'object' && h8.formula, 'H8 은 전월 참조 수식이어야 함');
      assert.strictEqual(typeof ws.getCell('G8').value, 'number');
    });
    const origCheck = new ExcelJS.Workbook();
    await origCheck.xlsx.readFile(src);
    check('원본 워크북 무변경 확인', () => assert.ok(origCheck.getWorksheet('2026년 12월')));

    // 같은 달을 다시 export → 덮어쓰기
    const res2 = await exporter.exportArchive({ capturedYearMonth: '2026-11' });
    check('재실행은 같은 경로에 덮어쓴다', () => assert.strictEqual(res2.path, res.path));
  }
  {
    const workDir = tmpDir();
    const src = path.join(workDir, 'src.xlsx');
    fs.copyFileSync(SOURCE, src);
    const exporter = createArchiveExporter({ sourcePath: src, downloadsDir: tmpDir() });
    let err = null;
    try { await exporter.exportArchive({ capturedYearMonth: '2099-05' }); } catch (e) { err = e; }
    check('아카이브 대상 시트가 없으면 거부', () => {
      assert.ok(err, '에러가 나야 함');
      assert.ok(err.message.includes('2099년 5월'));
    });
  }
  {
    const exporter = createArchiveExporter({ sourcePath: path.join(tmpDir(), 'nope.xlsx'), downloadsDir: tmpDir() });
    let err = null;
    try { await exporter.exportArchive({ capturedYearMonth: '2026-11' }); } catch (e) { err = e; }
    check('원본 워크북이 없으면 거부', () => assert.ok(err && err.message.includes('원본 워크북이 없습니다')));
  }
  check('sourcePath 없이 생성 불가', () => assert.throws(() => createArchiveExporter({})));

  console.log(`\n${pass} passed${process.exitCode ? ', FAILURES above' : ''}`);
})();
