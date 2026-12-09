const fs = require('fs');
const ExcelJS = require('exceljs');

const DEFAULT_COLUMNS = {
  monthLabel: 'B',
  prevBalance: 'H',
  availableAmount: 'I',
  usage: 'J',
  remainingBalance: 'K',
};

// 생성 시트의 최소 행높이(pt). 사람이 정리한 '2026년 8월' / '2026년 12월' 시트 기준.
// 복제 원본이 열화돼 있어도 이 값까지는 올려서 글자가 잘리지 않게 한다.
const DEFAULT_ROW_HEIGHTS = { data: 13.05, sheetDefault: 10.05 };

// Month label written in the B column of each data row (e.g. "6월").
const MONTH_LABEL_REGEX = /^\d{1,2}월$/;

// 셀 값에서 표시 문자열만 뽑는다 (richText 포함).
function plainCellText(v) {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
  return null;
}

// 시트명 규칙 — 다른 모듈(아카이브 export)도 같은 규칙을 써야 하므로 공개한다.
function monthSheetName(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  return `${year}년 ${month}월`;
}

function createXlsxStore(filePath, { columns = DEFAULT_COLUMNS, rowHeights = DEFAULT_ROW_HEIGHTS } = {}) {
  const COL = { ...DEFAULT_COLUMNS, ...columns };
  const ROW_HEIGHTS = { ...DEFAULT_ROW_HEIGHTS, ...rowHeights };

  const sheetName = monthSheetName;

  function exists() {
    return fs.existsSync(filePath);
  }

  async function load() {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    return wb;
  }

  async function save(wb) {
    await wb.xlsx.writeFile(filePath);
  }

  function extractNumeric(cellValue) {
    if (cellValue === null || cellValue === undefined) return null;
    if (typeof cellValue === 'number') return cellValue;
    if (typeof cellValue === 'object') {
      if ('result' in cellValue && typeof cellValue.result === 'number') return cellValue.result;
      if ('value' in cellValue && typeof cellValue.value === 'number') return cellValue.value;
    }
    const n = parseInt(String(cellValue).replace(/,/g, ''), 10);
    return Number.isFinite(n) ? n : null;
  }

  // Resolve a cell to a numeric value, following cross-sheet formula references when needed.
  // Useful when a newly-cloned month sheet has H-column formulas without cached results.
  function resolveCellNumeric(wb, cell, seen) {
    seen = seen || new Set();
    const v = cell.value;
    const direct = extractNumeric(v);
    if (direct !== null) return direct;
    const formula = cell.formula || (v && typeof v === 'object' && v.formula);
    if (!formula) return null;
    // Match patterns like "'Sheet Name'!A1" or "Sheet!A1" or "A1"
    const m = String(formula).match(/^'?([^'!]+)'?!([A-Z]+\d+)$/);
    if (m) {
      const refSheetName = m[1];
      const refCellAddr = m[2];
      const key = refSheetName + '!' + refCellAddr;
      if (seen.has(key)) return null;
      seen.add(key);
      const refSheet = wb.getWorksheet(refSheetName);
      if (refSheet) return resolveCellNumeric(wb, refSheet.getCell(refCellAddr), seen);
    }
    return null;
  }

  // Read prevBalance column (default H) for a row in a given month.
  // Follows cross-sheet formula references if the cell has only formula (no cached result).
  async function readPrevBalance(sheetRow, yearMonth) {
    if (!exists()) return null;
    const wb = await load();
    const sheet = wb.getWorksheet(sheetName(yearMonth));
    if (!sheet) return null;
    return resolveCellNumeric(wb, sheet.getCell(`${COL.prevBalance}${sheetRow}`));
  }

  // Read remainingBalance column (default K) for a row in a given month
  async function readRemainingBalance(sheetRow, yearMonth) {
    if (!exists()) return null;
    const wb = await load();
    const sheet = wb.getWorksheet(sheetName(yearMonth));
    if (!sheet) return null;
    return extractNumeric(sheet.getCell(`${COL.remainingBalance}${sheetRow}`).value);
  }

  // Write usage column (default J) for a row in a given month.
  // Also updates remainingBalance cached value (= availableAmount - usage).
  // 여러 사람분 사용금액(J열)을 한 번에 기록한다 — 워크북을 한 번 열고 한 번 저장한다.
  //
  // 사람마다 load/save 하면 두 가지가 걸린다:
  //   (a) 저장 횟수만큼 파일이 통째로 다시 쓰인다. wb.xlsx.writeFile 은 임시 파일 +
  //       교체가 아니라 대상 파일에 바로 스트리밍하므로, 저장할 때마다 읽는 쪽이
  //       반쪽 파일을 볼 창이 열린다 (`Corrupted zip` 의 경로).
  //   (b) 동시에 두 사람을 수집하면 늦게 저장한 쪽이 먼저 저장한 쪽의 J열을
  //       조용히 덮어쓴다. 오류도 나지 않는다.
  // 그래서 쓰기는 이 함수 하나로만 모은다. 수집(워커)은 xlsx 를 건드리지 않는다.
  //
  // 반환: { ok, written, failed: [{ name, sheetRow, reason }] }
  async function writeUsageBatch(entries, yearMonth) {
    const rows = (entries || []).filter((e) => e && e.sheetRow);
    const skipped = (entries || []).filter((e) => e && !e.sheetRow);
    if (skipped.length) {
      console.error(`  [xlsx] row 미설정으로 건너뜀: ${skipped.map((e) => e.name || '?').join(', ')}`);
    }
    if (rows.length === 0) return { ok: true, written: 0, failed: [] };

    if (!exists()) {
      console.error(`  [xlsx] File missing, skip write: ${filePath}`);
      return { ok: false, written: 0, failed: rows.map((e) => ({ ...e, reason: 'file missing' })) };
    }
    try {
      const wb = await load();
      const sheet = wb.getWorksheet(sheetName(yearMonth));
      if (!sheet) {
        console.error(`  [xlsx] Sheet not found: ${sheetName(yearMonth)}`);
        return { ok: false, written: 0, failed: rows.map((e) => ({ ...e, reason: 'sheet not found' })) };
      }

      for (const e of rows) {
        sheet.getCell(`${COL.usage}${e.sheetRow}`).value = e.amount;

        // Update remainingBalance cached value so readers don't see stale number before Excel recalc
        const avail = extractNumeric(sheet.getCell(`${COL.availableAmount}${e.sheetRow}`).value);
        const remCell = sheet.getCell(`${COL.remainingBalance}${e.sheetRow}`);
        if (remCell.formula || (remCell.value && typeof remCell.value === 'object' && 'formula' in remCell.value)) {
          const existingFormula = remCell.formula || remCell.value.formula;
          remCell.value = { formula: existingFormula, result: (avail !== null ? avail - e.amount : 0) };
        }
      }

      await save(wb); // 저장은 단 한 번
      return { ok: true, written: rows.length, failed: [] };
    } catch (e) {
      console.error(`  [xlsx] writeUsageBatch failed: ${e.message.substring(0, 200)}`);
      return { ok: false, written: 0, failed: rows.map((r) => ({ ...r, reason: e.message.substring(0, 80) })) };
    }
  }

  // 한 사람만 쓰는 경우. 구현을 따로 두면 두 경로가 갈라지므로 batch 를 그대로 쓴다.
  async function writeUsage(sheetRow, yearMonth, amount) {
    const res = await writeUsageBatch([{ sheetRow, amount }], yearMonth);
    return res.ok && res.written === 1;
  }

  // Check if a month sheet exists
  async function sheetExists(yearMonth) {
    if (!exists()) return false;
    const wb = await load();
    return !!wb.getWorksheet(sheetName(yearMonth));
  }

  // Ensure a month sheet exists — creates via createMonthSheet if missing.
  async function ensureMonthSheet(yearMonth) {
    if (await sheetExists(yearMonth)) return yearMonth;
    console.error(`  [xlsx] Month sheet missing: ${sheetName(yearMonth)} — attempting to create`);
    return createMonthSheet(yearMonth);
  }

  // Create new month sheet by duplicating the previous month's sheet and updating H-column formulas.
  // Returns new sheet name on success, null if already exists or on failure.
  async function createMonthSheet(newYearMonth) {
    if (!exists()) {
      console.error(`  [xlsx] File missing, cannot create sheet: ${filePath}`);
      return null;
    }
    try {
      const wb = await load();
      const newName = sheetName(newYearMonth);
      if (wb.getWorksheet(newName)) {
        console.error(`  [xlsx] Sheet already exists: ${newName}`);
        return newName;
      }

      // Compute previous month
      const [year, month] = newYearMonth.split('-').map(Number);
      const prevDate = new Date(year, month - 2, 1);
      const prevName = `${prevDate.getFullYear()}년 ${prevDate.getMonth() + 1}월`;
      const prevSheet = wb.getWorksheet(prevName);
      if (!prevSheet) {
        console.error(`  [xlsx] Previous sheet not found: ${prevName}`);
        return null;
      }

      const newSheet = wb.addWorksheet(newName);

      // 시트 속성을 전부 복사한다. 일부만 복사하면 나머지가 ExcelJS 기본값으로 박히는데,
      // 그중 dyDescent 기본값 55 가 Excel 의 행높이 재계산을 유발해 매달 약 0.8배씩
      // 누적 축소된다 (사람이 만든 시트는 전부 dyDescent=0).
      if (prevSheet.properties) {
        newSheet.properties = { ...newSheet.properties, ...JSON.parse(JSON.stringify(prevSheet.properties)) };
      }
      // 이미 열화된 시트에서 복제해도 읽을 수 있는 높이를 보장한다.
      if (newSheet.properties.defaultRowHeight == null || newSheet.properties.defaultRowHeight < ROW_HEIGHTS.sheetDefault) {
        newSheet.properties.defaultRowHeight = ROW_HEIGHTS.sheetDefault;
      }

      // Copy column widths (iterate by count to avoid sparse-array issues with .columns)
      const colCount = Math.max(prevSheet.columnCount || 0, prevSheet.actualColumnCount || 0);
      for (let i = 1; i <= colCount; i++) {
        const prevCol = prevSheet.getColumn(i);
        const newCol = newSheet.getColumn(i);
        if (prevCol.width != null) newCol.width = prevCol.width;
        if (prevCol.hidden) newCol.hidden = prevCol.hidden;
        if (prevCol.outlineLevel) newCol.outlineLevel = prevCol.outlineLevel;
        if (prevCol.style) newCol.style = JSON.parse(JSON.stringify(prevCol.style));
      }

      // Copy row heights + cells (values, formulas, styles)
      const rowCount = Math.max(prevSheet.rowCount || 0, prevSheet.actualRowCount || 0);
      for (let r = 1; r <= rowCount; r++) {
        const prevRow = prevSheet.getRow(r);
        const newRow = newSheet.getRow(r);
        if (prevRow.height != null) newRow.height = prevRow.height;
        if (prevRow.hidden) newRow.hidden = prevRow.hidden;
        if (prevRow.outlineLevel) newRow.outlineLevel = prevRow.outlineLevel;
        prevRow.eachCell({ includeEmpty: true }, (cell, colNum) => {
          const newCell = newRow.getCell(colNum);
          if (cell.formula) {
            newCell.value = { formula: cell.formula, result: cell.result };
          } else if (cell.value && typeof cell.value === 'object' && 'formula' in cell.value) {
            newCell.value = { formula: cell.value.formula, result: cell.value.result };
          } else {
            newCell.value = cell.value;
          }
          if (cell.style) newCell.style = JSON.parse(JSON.stringify(cell.style));
          if (cell.numFmt) newCell.numFmt = cell.numFmt;
        });
      }

      // Copy merged cells
      if (prevSheet.model && prevSheet.model.merges) {
        for (const merge of prevSheet.model.merges) {
          try { newSheet.mergeCells(merge); } catch (e) { /* ignore */ }
        }
      }

      // 데이터가 있는 행은 바닥값까지 끌어올린다 — 복제 원본이 열화돼 있어도 글자가 잘리지 않는다.
      // 빈 여백행은 장식이라 그대로 둔다.
      newSheet.eachRow({ includeEmpty: false }, (row) => {
        let hasData = false;
        row.eachCell({ includeEmpty: false }, (cell) => {
          const v = cell.value;
          if (v !== null && v !== undefined && v !== '') hasData = true;
        });
        if (!hasData) return;
        if (row.height == null || row.height < ROW_HEIGHTS.data) row.height = ROW_HEIGHTS.data;
      });

      // Update month label column (default B): cloned rows still carry the previous month's label.
      // Only rewrite cells that look like a month label ("6월") — leave "합계" and other text alone.
      const newMonthLabel = `${month}월`;
      newSheet.eachRow({ includeEmpty: false }, (row) => {
        const bCell = row.getCell(COL.monthLabel);
        const v = bCell.value;
        const text = typeof v === 'string'
          ? v
          : (v && typeof v === 'object' && Array.isArray(v.richText) ? v.richText.map((t) => t.text).join('') : null);
        if (!text || !MONTH_LABEL_REGEX.test(text.trim())) return;
        if (v && typeof v === 'object' && Array.isArray(v.richText)) {
          bCell.value = { richText: [{ font: v.richText[0].font, text: newMonthLabel }] };
        } else {
          bCell.value = newMonthLabel;
        }
      });

      // 전월잔액(H) 을 새 이전 달 참조로 건다. 캐시 결과도 미리 채워 Excel 재계산 전에도 읽힌다.
      // 판정 기준은 "원본 H가 수식인가" 가 아니라 "데이터 행인가" 다 —
      // 첫 달 시트는 전월이 없어 H 가 리터럴 0 이라, 수식 기준으로 보면 영원히 이월이 안 걸린다.
      newSheet.eachRow({ includeEmpty: false }, (row, rowNum) => {
        const label = plainCellText(row.getCell(COL.monthLabel).value);
        if (!label || !MONTH_LABEL_REGEX.test(label.trim())) return; // 합계/여백 행 제외
        const head = plainCellText(row.getCell('C').value);
        if (head && head.includes('카드번호')) return;                // 헤더 행 제외
        const refCell = prevSheet.getCell(`${COL.remainingBalance}${rowNum}`);
        const cachedResult = resolveCellNumeric(wb, refCell);
        row.getCell(COL.prevBalance).value = {
          formula: `'${prevName}'!${COL.remainingBalance}${rowNum}`,
          result: cachedResult !== null ? cachedResult : undefined,
        };
      });

      // Clear usage column (새 달은 사용금액 0부터)
      newSheet.eachRow({ includeEmpty: false }, (row) => {
        const jCell = row.getCell(COL.usage);
        if (typeof jCell.value === 'number') {
          jCell.value = null;
        }
      });

      await save(wb);
      console.error(`  [xlsx] Created new month sheet: ${newName} (cloned from ${prevName})`);
      return newName;
    } catch (e) {
      console.error(`  [xlsx] createMonthSheet failed: ${e.message.substring(0, 300)}`);
      return null;
    }
  }

  return { exists, readPrevBalance, readRemainingBalance, writeUsage, writeUsageBatch, createMonthSheet, ensureMonthSheet, sheetExists, sheetName };
}

module.exports = { createXlsxStore, monthSheetName, DEFAULT_ROW_HEIGHTS };
