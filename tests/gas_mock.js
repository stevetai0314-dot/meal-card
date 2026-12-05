// 用 Node 模擬 Google Sheets / Apps Script 環境，載入真正的 Code.gs（測試與本機模擬伺服器共用）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------- 假的試算表 ----------
function makeSheet(name, rows) {
  const data = rows.map(r => r.map(String));
  const sh = {
    data,
    getName: () => name,
    getLastRow: () => data.length,
    getDataRange: () => sh.getRange(1, 1, data.length, Math.max(...data.map(r => r.length))),
    getRange(r, c, nr = 1, nc = 1) {
      return {
        getRow: () => r,
        getDisplayValues: () => {
          const out = [];
          for (let i = 0; i < nr; i++) {
            const row = [];
            for (let j = 0; j < nc; j++) row.push((data[r - 1 + i] || [])[c - 1 + j] ?? '');
            out.push(row);
          }
          return out;
        },
        setValue: v => { data[r - 1][c - 1] = String(v); },
        setNumberFormat(f) { this._fmt = f; return this; },
        setValues(rows) {
          // 模擬 Sheets：沒設純文字時，全數字字串會被當數字存（前導 0 消失）
          rows.forEach((row, i) => row.forEach((v, j) => {
            let x = String(v);
            if (this._fmt !== '@' && /^\d+$/.test(x)) x = String(Number(x));
            (data[r - 1 + i] = data[r - 1 + i] || [])[c - 1 + j] = x;
          }));
          return this;
        }
      };
    },
    getMaxRows: () => Math.max(1000, data.length),
    // 模擬 Sheets：appendRow 會把全數字字串當數字（"01083" → 1083）
    appendRow: row => data.push(row.map(v => /^\d+$/.test(String(v)) ? String(Number(v)) : String(v))),
    getActiveRange: () => sh.getRange(sh._activeRow, 1),
    getActiveRangeList: () => ({ getRanges: () => (sh._ranges || []).map(([r, n]) => ({ getRow: () => r, getNumRows: () => n })) })
  };
  return sh;
}

function makeSpreadsheet() {
  const sheets = {
    '員工名單': makeSheet('員工名單', [
      ['員工編號', '姓名', '部門', 'QR代碼', '有資格(Y/N)', '大頭照網址(選填)'],
      ['E0001', 'Nguyễn Văn A', 'Dệt', 'AAAAA22222', 'Y', ''],
      ['E0002', 'Trần Thị B', 'Nhuộm', 'BBBBB33333', 'N', ''],
      ['E0003', 'Lê Văn C', 'Kho', 'CCCCC44444', 'Y', '']
    ]),
    '領取紀錄': makeSheet('領取紀錄', [['日期', '餐別', '員工編號', '姓名', '時間', '來源', '操作人', '備註']]),
    '餐別設定': makeSheet('餐別設定', [
      ['餐別代碼', '中文名稱', '越南文名稱', '開始時間', '結束時間'],
      ['lunch', '午餐', 'Bữa trưa', '11:00', '13:30'],
      ['dinner', '晚餐', 'Bữa tối', '17:00', '19:30'],
      ['night', '夜班餐', 'Bữa đêm', '23:00', '01:30']
    ]),
    '設定': makeSheet('設定', [['項目', '值'], ['時區', 'Asia/Ho_Chi_Minh'], ['結果畫面停留秒數', '2'], ['重複掃描忽略秒數', '3']]),
    '補發紀錄': makeSheet('補發紀錄', [['補發時間', '員工編號', '姓名', '舊代碼', '新代碼', '原因', '操作人']])
  };
  return { sheets, getSheetByName: n => sheets[n] || null };
}

// ---------- 假的 Apps Script 服務 ----------
function formatDate(d, tz, pattern) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return pattern.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day)
    .replace('HH', p.hour).replace('mm', p.minute);
}

function loadBackend() {
  const ss = makeSpreadsheet();
  const lockLog = [];
  let activeSheet = null;
  const ui = {
    prompts: [], alerts: [],
    ButtonSet: { OK_CANCEL: 'oc' }, Button: { OK: 'ok' },
    prompt(msg) { const v = this.prompts.shift(); return { getSelectedButton: () => 'ok', getResponseText: () => v }; },
    alert(m) { this.alerts.push(m); return 'ok'; },
    showModalDialog(h, title) { this.dialogShown = true; this.dialogTitle = title; }
  };
  const ctx = {
    console,
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      getActiveSheet: () => activeSheet,
      getUi: () => ui,
      flush() {}
    },
    LockService: { getScriptLock: () => ({ waitLock: ms => lockLog.push('lock' + ms), releaseLock: () => lockLog.push('unlock') }) },
    Utilities: {
      formatDate, sleep() {},
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      // 模擬 GAS：回傳有號位元組陣列（-128~127）
      computeDigest: (alg, str) => Array.from(require('crypto').createHash('sha256').update(str, 'utf8').digest()).map(b => (b > 127 ? b - 256 : b))
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === 'ADMIN_PASSWORD' ? ctx._pw : k === 'DEVICE_KEY' ? ctx._dk : null) }) },
    Session: { getActiveUser: () => ({ getEmail: () => 'hr@example.com' }) },
    HtmlService: { createHtmlOutput: h => { ctx._html = h; return { setWidth() { return this; }, setHeight() { return this; } }; } },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: s => ({ setMimeType: () => ({ body: s }) })
    }
  };
  ctx._pw = 'secret123';
  ctx._dk = 'device456';
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), ctx);
  return {
    ctx, ss, ui, lockLog,
    setNow(iso) { ctx.nowDate_ = () => new Date(iso); },
    setActive(name, row) { activeSheet = ss.sheets[name]; activeSheet._activeRow = row; },
    post(body) { return JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).body); }
  };
}


module.exports = { loadBackend, formatDate };
