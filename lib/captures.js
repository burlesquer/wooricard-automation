const fs = require('fs');
const path = require('path');

// 파일 이름이 되는 값이다 — 모양을 지키지 않으면 상위 폴더로 빠져나간다.
// 예: month 에 "../다른사람/2026-12" 을 넣으면 남의 기록을 가리킨다.
const MONTH = /^\d{4}-\d{2}$/;
function safeMonth(yearMonth) {
  const ym = String(yearMonth == null ? '' : yearMonth);
  if (!MONTH.test(ym)) throw new Error('달은 YYYY-MM 형식이어야 합니다: ' + ym);
  return ym;
}
// 사람 이름도 폴더 이름이 된다. 경로 기호가 섞이면 폴더를 벗어난다.
function safeName(name) {
  const n = String(name == null ? '' : name).trim();
  if (!n || n === '.' || n === '..' || /[\/:*?"<>|]/.test(n)) {
    throw new Error('기록을 저장할 수 없는 이름입니다: ' + n);
  }
  return n;
}

// Per-user monthly screenshot archive.
// Layout: {baseDir}/{name}/{YYYY-MM}.png
// Retention: keeps the N most recent months per user (default 3).
function createCaptureStore(baseDir, { retentionMonths = 3 } = {}) {
  fs.mkdirSync(baseDir, { recursive: true });

  function userDir(name) {
    return path.join(baseDir, safeName(name));
  }

  function filePath(name, yearMonth) {
    return path.join(userDir(name), `${safeMonth(yearMonth)}.png`);
  }

  function ensureUserDir(name) {
    fs.mkdirSync(userDir(name), { recursive: true });
  }

  function save(name, yearMonth, sourcePathOrBuffer) {
    ensureUserDir(name);
    const outPath = filePath(name, yearMonth);
    if (Buffer.isBuffer(sourcePathOrBuffer)) {
      fs.writeFileSync(outPath, sourcePathOrBuffer);
    } else {
      fs.copyFileSync(sourcePathOrBuffer, outPath);
    }
    cleanup(name);
    return outPath;
  }

  function cleanup(name) {
    try {
      const dir = userDir(name);
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir)
        .filter(f => /^\d{4}-\d{2}\.png$/.test(f))
        .sort()
        .reverse();
      const toDelete = files.slice(retentionMonths);
      for (const f of toDelete) {
        try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
  }

  function listMonths(name) {
    try {
      const dir = userDir(name);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir)
        .filter(f => /^\d{4}-\d{2}\.png$/.test(f))
        .map(f => f.replace(/\.png$/, ''))
        .sort().reverse();
    } catch (e) { return []; }
  }

  return { save, cleanup, listMonths, filePath, userDir };
}

module.exports = { createCaptureStore };
