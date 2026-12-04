const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const { monthSheetName } = require('./xlsx');

// OS 별 다운로드 폴더. 리눅스는 XDG 설정을 우선한다.
// 폴더가 리다이렉트/삭제된 환경도 있으므로 쓰기 전에 생성한다.
function resolveDownloadsDir({ platform = process.platform, env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  if (platform === 'win32') return path.join(env.USERPROFILE || home, 'Downloads');
  if (platform === 'darwin') return path.join(home, 'Downloads');
  if (env.XDG_DOWNLOAD_DIR) return env.XDG_DOWNLOAD_DIR;
  return path.join(home, 'Downloads');
}

// 캡처한 달의 다음 달 = 매월 1일에 새로 생성된, 아직 비어 있는 진행 중 시트.
function nextYearMonth(yearMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  const d = new Date(y, m, 1); // m 은 1-based 라 그대로 넣으면 다음 달
  return `${d.getFullYear()}-${('0' + (d.getMonth() + 1)).slice(-2)}`;
}

// 예: 2026-11 → "2026년_11월_복리후생비.xlsx"
function archiveFileName(yearMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  return `${y}년_${m}월_복리후생비.xlsx`;
}

function createArchiveExporter({ sourcePath, downloadsDir = null, platform, env } = {}) {
  if (!sourcePath) throw new Error('createArchiveExporter: sourcePath is required');
  const targetDir = downloadsDir || resolveDownloadsDir({ platform, env });

  // 캡처한 달의 확정 사본을 다운로드 폴더에 만든다.
  // 새로 생성된 다음 달 시트는 사본에서만 제거한다 — 원본은 그 시트에 계속 데이터를 쌓는다.
  async function exportArchive({ capturedYearMonth }) {
    if (!capturedYearMonth) throw new Error('exportArchive: capturedYearMonth is required');
    if (!fs.existsSync(sourcePath)) throw new Error(`원본 워크북이 없습니다: ${sourcePath}`);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(sourcePath);

    const removeName = monthSheetName(nextYearMonth(capturedYearMonth));
    const sheet = wb.getWorksheet(removeName);
    if (sheet) wb.removeWorksheet(sheet.id);

    if (!wb.getWorksheet(monthSheetName(capturedYearMonth))) {
      // 정작 아카이브하려는 달의 시트가 없으면 잘못된 사본이다 — 만들지 않는다.
      throw new Error(`아카이브 대상 시트가 없습니다: ${monthSheetName(capturedYearMonth)}`);
    }

    fs.mkdirSync(targetDir, { recursive: true });
    const outPath = path.join(targetDir, archiveFileName(capturedYearMonth));
    await wb.xlsx.writeFile(outPath);
    return {
      ok: true,
      path: outPath,
      removedSheet: sheet ? removeName : null,
      sheets: wb.worksheets.map((w) => w.name),
    };
  }

  return { exportArchive, targetDir, archiveFileName, nextYearMonth };
}

module.exports = { createArchiveExporter, resolveDownloadsDir, archiveFileName, nextYearMonth };
