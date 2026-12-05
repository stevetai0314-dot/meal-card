/**
 * 刷卡領便當系統 — 後端（Google Apps Script）
 * 第一階段：scan / ping、Sheet 初始化、HR 補發 QR 選單
 *
 * 規則：一卡一餐（同日、同餐別、同員工編號只能領一次）
 */

// ===== 分頁名稱 =====
var SHEET_EMP = '員工名單';
var SHEET_LOG = '領取紀錄';
var SHEET_MEAL = '餐別設定';
var SHEET_CFG = '設定';
var SHEET_REISSUE = '補發紀錄';

// QR 代碼字元：大寫英文＋數字，排除 0 O 1 I（只用大寫，所以沒有小寫 l）
var CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
var CODE_LEN = 10;

// 檢查重複時只讀領取紀錄最後幾列（260 人 × 3 餐 ≈ 780 列/天，5000 列約涵蓋 6 天）
var LOG_TAIL_ROWS = 5000;

// 現在時間（測試時可替換）
function nowDate_() {
  return new Date();
}

// =====================================================================
// Web App 入口
// =====================================================================
function doPost(e) {
  var res;
  try {
    var body = JSON.parse(e.postData.contents);
    var action = body.action;
    if (action === 'scan') res = handleScan_(body);
    else if (action === 'manual') res = handleManual_(body);
    else if (action === 'stats') res = handleStats_();
    else if (action === 'sync') res = handleSync_(body);
    else if (action === 'record') res = handleRecord_(body);
    else if (action === 'ping') res = handlePing_();
    else res = { ok: false, error: 'unknown action' };
  } catch (err) {
    res = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(res))
    .setMimeType(ContentService.MimeType.JSON);
}

// =====================================================================
// 手機本機比對模式
//   sync：手機開啟時下載核可名單（只給 QR 代碼的 SHA-256，不給代碼本身）
//   record：手機在本機判定綠燈後，背景上傳紀錄（可一次多筆，斷網後補傳）
// 兩者都需要「裝置密碼」（指令碼屬性 DEVICE_KEY），手機第一次設定時輸入一次
// =====================================================================
function checkDeviceKey_(body) {
  var k = PropertiesService.getScriptProperties().getProperty('DEVICE_KEY');
  if (!k) return '尚未設定裝置密碼 DEVICE_KEY';
  if (String(body.key || '') !== k) { Utilities.sleep(1500); return '裝置密碼錯誤'; }
  return '';
}

function sha256Hex_(s) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { var h = ((b + 256) % 256).toString(16); return h.length === 1 ? '0' + h : h; }).join('');
}

function minToHHmm_(m) {
  var h = Math.floor(m / 60), mm = m % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
}

function handleSync_(body) {
  var err = checkDeviceKey_(body);
  if (err) return { ok: false, auth: false, error: err };
  var cfg = getConfig_();
  var tz = cfg['時區'] || 'Asia/Ho_Chi_Minh';
  var now = nowDate_();

  var emp = getSheet_(SHEET_EMP).getDataRange().getDisplayValues();
  var employees = [], canon = {};
  for (var i = 1; i < emp.length; i++) {
    if (emp[i][0]) canon[normId_(emp[i][0])] = String(emp[i][0]).trim();
    var code = String(emp[i][3]).trim().toUpperCase();
    if (!emp[i][0] || !code) continue;
    employees.push({
      h: sha256Hex_(code), id: String(emp[i][0]).trim(), name: String(emp[i][1]).trim(),
      dept: String(emp[i][2]).trim(), ok: String(emp[i][4]).trim().toUpperCase() === 'Y'
    });
  }
  var retired = [];
  var rs = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_REISSUE);
  if (rs && rs.getLastRow() >= 2) {
    rs.getRange(2, 4, rs.getLastRow() - 1, 1).getDisplayValues().forEach(function (r) {
      if (r[0]) retired.push(sha256Hex_(String(r[0]).trim().toUpperCase()));
    });
  }

  // 今天與昨天的領取紀錄（跨日夜班餐需要昨天）
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var yesterday = Utilities.formatDate(new Date(now.getTime() - 86400000), tz, 'yyyy-MM-dd');
  var taken = [];
  var sh = getSheet_(SHEET_LOG), last = sh.getLastRow();
  if (last >= 2) {
    var startRow = Math.max(2, last - LOG_TAIL_ROWS + 1);
    sh.getRange(startRow, 1, last - startRow + 1, 5).getDisplayValues().forEach(function (v) {
      if (v[0] === today || v[0] === yesterday) taken.push({ date: v[0], meal: v[1], id: canon[normId_(v[2])] || String(v[2]).trim(), time: v[4] });
    });
  }

  return {
    ok: true,
    server_time: now.getTime(),
    tz: tz,
    display_sec: Number(cfg['結果畫面停留秒數']) || 2,
    dedupe_sec: Number(cfg['重複掃描忽略秒數']) || 3,
    meals: readMeals_().map(function (m) { return { code: m.code, zh: m.zh, vi: m.vi, start: minToHHmm_(m.start), end: minToHHmm_(m.end) }; }),
    employees: employees,
    retired: retired,
    taken: taken
  };
}

// items: [{id, date, meal, time}]；回傳每筆結果 written / dup / error
function handleRecord_(body) {
  var err = checkDeviceKey_(body);
  if (err) return { ok: false, auth: false, error: err };
  var items = body.items || [];
  var meals = {};
  readMeals_().forEach(function (m) { meals[m.code] = true; });
  var results = [];
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    items.forEach(function (it) {
      var id = String(it.id || '').trim(), date = String(it.date || ''), meal = String(it.meal || ''), time = String(it.time || '');
      var emp = findEmployeeById_(id);
      if (!emp || !meals[meal] || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
        results.push('error'); return;
      }
      if (findTaken_(date, meal, emp.id)) { results.push('dup'); return; }
      appendLog_([date, meal, emp.id, emp.name, time, 'card', '', '']);
      results.push('written');
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return { ok: true, results: results };
}

// ping：回傳連線正常，順便帶前端需要的設定秒數
function handlePing_() {
  var cfg = getConfig_();
  return {
    ok: true,
    display_sec: Number(cfg['結果畫面停留秒數']) || 2,
    dedupe_sec: Number(cfg['重複掃描忽略秒數']) || 3
  };
}

// =====================================================================
// scan：依序檢查 a~e
// =====================================================================
function handleScan_(body) {
  var code = String(body.code || '').trim().toUpperCase();
  var cfg = getConfig_();
  var tz = cfg['時區'] || 'Asia/Ho_Chi_Minh';
  var now = nowDate_();
  var timeStr = Utilities.formatDate(now, tz, 'HH:mm');

  // a. 代碼存在
  var emp = findEmployeeByCode_(code);
  if (!emp) {
    if (code && isRetiredCode_(code)) {
      return red_('已停用卡片', 'Thẻ đã bị hủy', timeStr);
    }
    return red_('無效卡片', 'Thẻ không hợp lệ', timeStr);
  }

  // b. 有資格
  if (emp.eligible !== 'Y') {
    return red_('無資格', 'Không có quyền', timeStr, emp);
  }

  // c. 領餐時段（支援跨日）
  var meal = findCurrentMeal_(now, tz);
  if (!meal) {
    return red_('非領餐時段', 'Ngoài giờ nhận cơm', timeStr, emp);
  }

  // d + e. 檢查重複並寫入，必須加鎖
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var prev = findTaken_(meal.date, meal.code, emp.id);
    if (prev) {
      return red_('已於 ' + prev + ' 領過', 'Đã nhận lúc ' + prev, timeStr, emp, meal);
    }
    appendLog_([meal.date, meal.code, emp.id, emp.name, timeStr, 'card', '', '']);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  return {
    ok: true, color: 'green',
    name: emp.name, dept: emp.dept, photo: emp.photo,
    meal_zh: meal.zh, meal_vi: meal.vi,
    reason_zh: '', reason_vi: '', time: timeStr
  };
}

// =====================================================================
// manual：主管補登（manual＝現場手動、paper＝斷網後依紙本簽名表補登）
// =====================================================================
function handleManual_(body) {
  var cfg = getConfig_();
  var tz = cfg['時區'] || 'Asia/Ho_Chi_Minh';
  var now = nowDate_();
  var timeStr = Utilities.formatDate(now, tz, 'HH:mm');

  // 密碼只存在指令碼屬性 ADMIN_PASSWORD
  var pw = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');
  if (!pw) return red_('尚未設定管理密碼', 'Chưa cài mật khẩu quản lý', timeStr);
  if (String(body.password || '') !== pw) {
    Utilities.sleep(1500); // 拖慢亂猜密碼
    return red_('密碼錯誤', 'Sai mật khẩu', timeStr);
  }

  var source = String(body.source || '');
  if (source !== 'manual' && source !== 'paper') return red_('來源錯誤', 'Nguồn không hợp lệ', timeStr);
  var operator = String(body.operator || '').trim();
  var reason = String(body.reason || '').trim();
  if (!operator) return red_('請填操作人', 'Vui lòng nhập người thao tác', timeStr);
  if (!reason) return red_('請填原因', 'Vui lòng nhập lý do', timeStr);

  var emp = findEmployeeById_(String(body.emp_id || '').trim());
  if (!emp) return red_('查無此員工編號', 'Không tìm thấy mã nhân viên', timeStr);

  var meal = null;
  readMeals_().forEach(function (m) { if (m.code === String(body.meal || '')) meal = m; });
  if (!meal) return red_('餐別錯誤', 'Bữa ăn không hợp lệ', timeStr, emp);

  // 日期：紙本補登可能是前幾天的，未填就用目前這一餐的日期
  var date = String(body.date || '').trim();
  if (!date) {
    var cur = findCurrentMeal_(now, tz);
    date = cur ? cur.date : Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return red_('日期格式錯誤', 'Sai định dạng ngày', timeStr, emp);

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var prev = findTaken_(date, meal.code, emp.id);
    if (prev) {
      return red_('已於 ' + prev + ' 領過', 'Đã nhận lúc ' + prev, timeStr, emp, meal);
    }
    appendLog_([date, meal.code, emp.id, emp.name, timeStr, source, operator, reason]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return {
    ok: true, color: 'green',
    name: emp.name, dept: emp.dept, photo: '',
    meal_zh: meal.zh, meal_vi: meal.vi,
    reason_zh: '補登完成 ' + date, reason_vi: 'Đã ghi bổ sung ' + date, time: timeStr
  };
}

// =====================================================================
// stats：目前餐別＋本日各餐別已領人數（供手機頂部狀態列）
// =====================================================================
function handleStats_() {
  var cfg = getConfig_();
  var tz = cfg['時區'] || 'Asia/Ho_Chi_Minh';
  var now = nowDate_();
  var cur = findCurrentMeal_(now, tz);
  var date = cur ? cur.date : Utilities.formatDate(now, tz, 'yyyy-MM-dd');

  var meals = readMeals_();
  var counts = {};
  meals.forEach(function (m) { counts[m.code] = 0; });

  var sh = getSheet_(SHEET_LOG);
  var last = sh.getLastRow();
  if (last >= 2) {
    var startRow = Math.max(2, last - LOG_TAIL_ROWS + 1);
    var vals = sh.getRange(startRow, 1, last - startRow + 1, 2).getDisplayValues();
    for (var i = 0; i < vals.length; i++) {
      if (vals[i][0] === date && counts.hasOwnProperty(vals[i][1])) counts[vals[i][1]]++;
    }
  }
  return {
    ok: true,
    date: date,
    current: cur ? { code: cur.code, zh: cur.zh, vi: cur.vi, count: counts[cur.code] } : null,
    meals: meals.map(function (m) { return { code: m.code, zh: m.zh, vi: m.vi, count: counts[m.code] }; })
  };
}

function red_(zh, vi, timeStr, emp, meal) {
  return {
    ok: true, color: 'red',
    name: emp ? emp.name : '', dept: emp ? emp.dept : '', photo: '',
    meal_zh: meal ? meal.zh : '', meal_vi: meal ? meal.vi : '',
    reason_zh: zh, reason_vi: vi, time: timeStr
  };
}

// =====================================================================
// 讀資料
// =====================================================================
// 員工編號比對用：去空白、去前導 0。"01083"、"1083"、數字 1083 都算同一人，
// 不管編號是幾碼、Sheet 有沒有把前面的 0 吃掉都對得上。
function normId_(s) {
  return String(s == null ? '' : s).trim().replace(/^0+(?=\d)/, '');
}

// 寫一筆紀錄：整列先設純文字再寫入，員工編號前面的 0 不會被 Sheet 轉成數字吃掉
// （appendRow 會把 "01083" 當數字存成 1083）
function appendLog_(row) { appendText_(SHEET_LOG, row); }
function appendText_(name, row) {
  var sh = getSheet_(name);
  sh.getRange(sh.getLastRow() + 1, 1, 1, row.length).setNumberFormat('@').setValues([row]);
}

function getSheet_(name) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('找不到分頁：' + name);
  return sh;
}

// 設定分頁：A 欄名稱、B 欄值
function getConfig_() {
  var vals = getSheet_(SHEET_CFG).getDataRange().getDisplayValues();
  var cfg = {};
  for (var i = 1; i < vals.length; i++) {
    if (vals[i][0]) cfg[String(vals[i][0]).trim()] = String(vals[i][1]).trim();
  }
  return cfg;
}

// 員工名單：員工編號 | 姓名 | 部門 | QR代碼 | 有資格 | 大頭照網址
function findEmployeeByCode_(code) {
  if (!code) return null;
  var vals = getSheet_(SHEET_EMP).getDataRange().getDisplayValues();
  for (var i = 1; i < vals.length; i++) {
    if (String(vals[i][3]).trim().toUpperCase() === code) {
      return {
        id: String(vals[i][0]).trim(),
        name: String(vals[i][1]).trim(),
        dept: String(vals[i][2]).trim(),
        eligible: String(vals[i][4]).trim().toUpperCase(),
        photo: String(vals[i][5] || '').trim()
      };
    }
  }
  return null;
}

function findEmployeeById_(id) {
  if (!id) return null;
  var key = normId_(id);
  var vals = getSheet_(SHEET_EMP).getDataRange().getDisplayValues();
  for (var i = 1; i < vals.length; i++) {
    if (vals[i][0] !== '' && normId_(vals[i][0]) === key) {
      return { id: String(vals[i][0]).trim(), name: String(vals[i][1]).trim(), dept: String(vals[i][2]).trim() };
    }
  }
  return null;
}

// 是否為補發時作廢的舊代碼（補發紀錄 D 欄 = 舊代碼）
function isRetiredCode_(code) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_REISSUE);
  if (!sh || sh.getLastRow() < 2) return false;
  var vals = sh.getRange(2, 4, sh.getLastRow() - 1, 1).getDisplayValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]).trim().toUpperCase() === code) return true;
  }
  return false;
}

// "HH:mm" → 分鐘數
function toMin_(s) {
  var m = String(s).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * 找出現在所屬的餐別。
 * 跨日餐別（開始 > 結束，例如 23:00~01:30）：
 *   23:30 → 日期算今天；00:30 → 日期算前一天（以開始日為準）
 */
// 讀餐別設定：[{code, zh, vi, start, end}]（start/end 為分鐘數）
function readMeals_() {
  var vals = getSheet_(SHEET_MEAL).getDataRange().getDisplayValues();
  var list = [];
  for (var i = 1; i < vals.length; i++) {
    var code = String(vals[i][0]).trim();
    var start = toMin_(vals[i][3]);
    var end = toMin_(vals[i][4]);
    if (!code || start === null || end === null) continue;
    list.push({ code: code, zh: String(vals[i][1]).trim(), vi: String(vals[i][2]).trim(), start: start, end: end });
  }
  return list;
}

function findCurrentMeal_(now, tz) {
  var nowMin = toMin_(Utilities.formatDate(now, tz, 'HH:mm'));
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var yesterday = Utilities.formatDate(new Date(now.getTime() - 86400000), tz, 'yyyy-MM-dd');
  var meals = readMeals_();

  for (var i = 0; i < meals.length; i++) {
    var m = meals[i];
    var date = null;
    if (m.start <= m.end) {
      if (nowMin >= m.start && nowMin <= m.end) date = today;
    } else {
      if (nowMin >= m.start) date = today;          // 跨日：開始當天
      else if (nowMin <= m.end) date = yesterday;   // 跨日：過了午夜
    }
    if (date) return { code: m.code, zh: m.zh, vi: m.vi, date: date };
  }
  return null;
}

// 查同日、同餐、同員工是否已領，有的話回傳領取時間
function findTaken_(date, mealCode, empId) {
  var sh = getSheet_(SHEET_LOG);
  var last = sh.getLastRow();
  if (last < 2) return null;
  var startRow = Math.max(2, last - LOG_TAIL_ROWS + 1);
  var key = normId_(empId);
  var vals = sh.getRange(startRow, 1, last - startRow + 1, 5).getDisplayValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (vals[i][0] === date && vals[i][1] === mealCode && normId_(vals[i][2]) === key) {
      return vals[i][4];
    }
  }
  return null;
}

// =====================================================================
// Sheet 選單（只有能編輯這份 Sheet 的人看得到，權限給 HR 即可）
// =====================================================================
function onOpen() {
  SpreadsheetApp.getUi().createMenu('領餐系統')
    .addItem('補發 QR（選取的員工列）', 'menuReissue')
    .addItem('產生代碼（QR代碼空白的列：首次發卡／新進員工）', 'menuFillNewCodes')
    .addItem('列印標籤（選取的員工列）', 'menuPrintSelected')
    .addSeparator()
    .addItem('月底對帳報表（輸入月份）', 'menuMonthReport')
    .addSeparator()
    .addItem('初始化分頁（第一次使用）', 'setupSheets')
    .addItem('修正領取紀錄的員工編號（補回前面的 0）', 'menuFixLogIds')
    .addToUi();
}

// 舊紀錄修正：領取紀錄 C 欄改純文字，編號換回員工名單上的寫法（1083 → 01083）
// 名單上找不到的保持原樣並列出來；可重複執行
function menuFixLogIds() {
  var ui = SpreadsheetApp.getUi();
  var canon = {};
  getSheet_(SHEET_EMP).getDataRange().getDisplayValues().slice(1).forEach(function (r) {
    if (r[0]) canon[normId_(r[0])] = String(r[0]).trim();
  });
  var sh = getSheet_(SHEET_LOG), last = sh.getLastRow();
  if (last < 2) { ui.alert('領取紀錄沒有資料。'); return; }
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  var changed = 0, missing = [];
  try {
    var rng = sh.getRange(2, 3, last - 1, 1);
    var vals = rng.getDisplayValues();
    var out = vals.map(function (v) {
      var raw = String(v[0]).trim();
      if (!raw) return [raw];
      var c = canon[normId_(raw)];
      if (!c) { if (missing.indexOf(raw) < 0) missing.push(raw); return [raw]; }
      if (c !== v[0]) changed++;
      return [c];
    });
    sh.getRange(1, 3, sh.getMaxRows(), 1).setNumberFormat('@');
    rng.setValues(out);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  ui.alert('已修正 ' + changed + ' 筆，C 欄已設為純文字。' +
    (missing.length ? '\n員工名單找不到的編號（未改）：' + missing.join('、') : ''));
}

// 產生不重複代碼：避開員工名單現有代碼與所有作廢過的舊代碼
function newUniqueCode_(used) {
  for (var t = 0; t < 1000; t++) {
    var s = '';
    for (var i = 0; i < CODE_LEN; i++) {
      s += CODE_CHARS.charAt(Math.floor(Math.random() * CODE_CHARS.length));
    }
    if (!used[s]) { used[s] = true; return s; }
  }
  throw new Error('產生代碼失敗');
}

function collectUsedCodes_() {
  var used = {};
  var emp = getSheet_(SHEET_EMP).getDataRange().getDisplayValues();
  for (var i = 1; i < emp.length; i++) {
    var c = String(emp[i][3]).trim().toUpperCase();
    if (c) used[c] = true;
  }
  var rs = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_REISSUE);
  if (rs && rs.getLastRow() >= 2) {
    var old = rs.getRange(2, 4, rs.getLastRow() - 1, 2).getDisplayValues();
    for (var j = 0; j < old.length; j++) {
      if (old[j][0]) used[String(old[j][0]).trim().toUpperCase()] = true;
      if (old[j][1]) used[String(old[j][1]).trim().toUpperCase()] = true;
    }
  }
  return used;
}

function operatorName_(ui) {
  var email = '';
  try { email = Session.getActiveUser().getEmail(); } catch (e) {}
  if (email) return email;
  var r = ui.prompt('請輸入操作人姓名', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return null;
  return r.getResponseText().trim() || null;
}

// 補發：選取員工名單的一列 → 填原因 → 換新代碼、寫補發紀錄 → 顯示新標籤
function menuReissue() {
  var ui = SpreadsheetApp.getUi();
  var sh = SpreadsheetApp.getActiveSheet();
  if (sh.getName() !== SHEET_EMP) {
    ui.alert('請先到「' + SHEET_EMP + '」分頁，點選要補發的員工那一列。');
    return;
  }
  var row = sh.getActiveRange().getRow();
  if (row < 2) { ui.alert('請點選員工那一列（不是標題列）。'); return; }

  var r = sh.getRange(row, 1, 1, 4).getDisplayValues()[0];
  var empId = r[0], name = r[1], dept = r[2], oldCode = String(r[3]).trim().toUpperCase();
  if (!empId) { ui.alert('這一列沒有員工編號。'); return; }

  var ans = ui.prompt('補發 QR',
    '員工：' + empId + ' ' + name + '（' + dept + '）\n' +
    '舊代碼 ' + (oldCode || '(無)') + ' 會立即失效。\n\n請輸入補發原因（例如：遺失、損壞）：',
    ui.ButtonSet.OK_CANCEL);
  if (ans.getSelectedButton() !== ui.Button.OK) return;
  var reason = ans.getResponseText().trim();
  if (!reason) { ui.alert('未填原因，已取消。'); return; }
  var operator = operatorName_(ui);
  if (!operator) { ui.alert('未填操作人，已取消。'); return; }

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  var newCode;
  try {
    newCode = newUniqueCode_(collectUsedCodes_());
    sh.getRange(row, 4).setValue(newCode);
    var tz = getConfig_()['時區'] || 'Asia/Ho_Chi_Minh';
    appendText_(SHEET_REISSUE, [
      Utilities.formatDate(nowDate_(), tz, 'yyyy-MM-dd HH:mm'),
      String(empId).trim(), name, oldCode, newCode, reason, operator
    ]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  showLabels_([{ id: empId, name: name, dept: dept, code: newCode }], '補發完成，請列印新標籤');
}

// 新進員工：為 QR代碼空白的列產生代碼
function menuFillNewCodes() {
  var ui = SpreadsheetApp.getUi();
  var sh = getSheet_(SHEET_EMP);
  var vals = sh.getDataRange().getDisplayValues();
  var targets = [];
  for (var i = 1; i < vals.length; i++) {
    if (vals[i][0] && !String(vals[i][3]).trim()) targets.push(i + 1);
  }
  if (!targets.length) { ui.alert('沒有 QR代碼 空白的員工。'); return; }
  var ok = ui.alert('將為 ' + targets.length + ' 位員工產生代碼，繼續？', ui.ButtonSet.OK_CANCEL);
  if (ok !== ui.Button.OK) return;

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  var labels = [];
  try {
    var used = collectUsedCodes_();
    targets.forEach(function (row) {
      var code = newUniqueCode_(used);
      sh.getRange(row, 4).setValue(code);
      var v = vals[row - 1];
      labels.push({ id: v[0], name: v[1], dept: v[2], code: code });
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  showLabels_(labels, '已產生 ' + labels.length + ' 張，請列印標籤');
}

// 標籤預覽視窗（QR 在瀏覽器端產生，可直接列印）
function showLabels_(list, title) {
  var data = JSON.stringify(list).replace(/</g, '\u003c');
  // 標籤樣式：A4 每頁 2 欄 × 7 列，單張 85×39mm，QR 本體約 26mm
  var css =
    'body{font-family:Arial,"Microsoft JhengHei",sans-serif;margin:8px}' +
    '.bar{margin-bottom:8px;font-size:13px;color:#444}.bar button{font-size:16px;padding:6px 18px;margin-right:8px}' +
    '.wrap{display:flex;flex-wrap:wrap;width:170mm}' +
    '.lb{width:85mm;height:39mm;box-sizing:border-box;border:1px dashed #999;display:flex;align-items:center;padding:1mm;break-inside:avoid;page-break-inside:avoid}' +
    '.qr{width:36mm;height:36mm;flex:none}.qr svg{width:36mm;height:36mm;display:block}' +
    '.tx{padding-left:2mm;overflow:hidden}.nm{font-size:13pt;font-weight:bold;line-height:1.2}' +
    '.id{font-size:11pt;margin-top:2mm}.dp{font-size:9pt;color:#444;margin-top:1mm}' +
    '@media print{.bar{display:none}body{margin:0}@page{size:A4;margin:10mm 20mm}}';
  var html =
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js"></script>' +
    '<style>' + css + '</style></head><body>' +
    '<div class="bar"><button onclick="window.print()">列印 / In</button>' +
    '<button onclick="openWin()">開新視窗列印</button>' +
    '共 <b id="n"></b> 張｜印表機請選「實際大小 / 100%」｜按「列印」沒反應時，改按「開新視窗列印」</div>' +
    '<div class="wrap" id="w"></div>' +
    '<script>' +
    'var list=' + data + ';var CSS=' + JSON.stringify(css) + ';' +
    'function esc(s){return String(s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}' +
    'var w=document.getElementById("w");document.getElementById("n").textContent=list.length;' +
    'list.forEach(function(p){' +
    ' var q=qrcode(0,"M");q.addData(p.code);q.make();' +
    ' var d=document.createElement("div");d.className="lb";' +
    ' d.innerHTML=\'<div class="qr">\'+q.createSvgTag({cellSize:1,margin:4,scalable:true})+\'</div>\'+' +
    '  \'<div class="tx"><div class="nm">\'+esc(p.name)+\'</div><div class="id">\'+esc(p.id)+\'</div><div class="dp">\'+esc(p.dept)+\'</div></div>\';' +
    ' w.appendChild(d);});' +
    // 備援：開一個新視窗放同樣的標籤再列印
    'function openWin(){var x=window.open("","_blank");if(!x){alert("瀏覽器擋住了新視窗，請允許彈出視窗");return;}' +
    ' x.document.write("<!doctype html><html><head><meta charset=utf-8><title>領餐標籤</title><style>"+CSS+"</style></head><body>' +
    '<div class=bar><button onclick=window.print()>列印 / In</button></div><div class=wrap>"+w.innerHTML+"</div></body></html>");' +
    ' x.document.close();}' +
    '</script></body></html>';
  var out = HtmlService.createHtmlOutput(html).setWidth(760).setHeight(560);
  SpreadsheetApp.getUi().showModalDialog(out, title);
}

// 列印標籤：員工名單上選取的列（可多選，例如按住 Ctrl 點多列，或拖曳選一整段）
function menuPrintSelected() {
  var ui = SpreadsheetApp.getUi();
  var sh = SpreadsheetApp.getActiveSheet();
  if (sh.getName() !== SHEET_EMP) {
    ui.alert('請先到「' + SHEET_EMP + '」分頁，選取要列印標籤的員工列。');
    return;
  }
  var vals = sh.getDataRange().getDisplayValues();
  var rows = {};
  sh.getActiveRangeList().getRanges().forEach(function (rg) {
    for (var r = rg.getRow(); r < rg.getRow() + rg.getNumRows(); r++) if (r >= 2) rows[r] = true;
  });
  var list = [];
  Object.keys(rows).map(Number).sort(function (a, b) { return a - b; }).forEach(function (r) {
    var v = vals[r - 1];
    if (v && v[0] && String(v[3]).trim()) list.push({ id: v[0], name: v[1], dept: v[2], code: String(v[3]).trim() });
  });
  if (!list.length) { ui.alert('選取的列沒有 QR代碼。全部印請先點 A 欄的欄標題選整欄。'); return; }
  showLabels_(list, '列印標籤（' + list.length + ' 張）');
}

// =====================================================================
// 初始化分頁（只補缺的分頁，不會覆蓋已有資料）
// =====================================================================
function setupSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var made = [];

  function ensure(name, header, rows, textCols) {
    var sh = ss.getSheetByName(name);
    if (sh) return;
    sh = ss.insertSheet(name);
    // 指定欄位設為純文字，避免日期/時間/代碼被自動轉換
    (textCols || []).forEach(function (c) {
      sh.getRange(1, c, sh.getMaxRows(), 1).setNumberFormat('@');
    });
    sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
    if (rows && rows.length) sh.getRange(2, 1, rows.length, header.length).setValues(rows);
    sh.setFrozenRows(1);
    made.push(name);
  }

  ensure(SHEET_EMP, ['員工編號', '姓名', '部門', 'QR代碼', '有資格(Y/N)', '大頭照網址(選填)'],
    [], [1, 4]);
  ensure(SHEET_LOG, ['日期', '餐別', '員工編號', '姓名', '時間', '來源', '操作人', '備註'],
    [], [1, 2, 3, 5]);
  // 三段接起來剛好 24 小時：任何時間掃卡都歸到某一餐，不會出現「非領餐時段」
  // 第一列的開始時間＝一天的分界（06:00 前算前一天的夜班餐）
  ensure(SHEET_MEAL, ['餐別代碼', '中文名稱', '越南文名稱', '開始時間', '結束時間'], [
    ['lunch', '午餐', 'Bữa trưa', '06:00', '15:59'],
    ['dinner', '晚餐', 'Bữa tối', '16:00', '21:59'],
    ['night', '夜班餐', 'Bữa đêm', '22:00', '05:59']
  ], [4, 5]);
  ensure(SHEET_CFG, ['項目', '值'], [
    ['時區', 'Asia/Ho_Chi_Minh'],
    ['結果畫面停留秒數', '2'],
    ['重複掃描忽略秒數', '3']
  ], [2]);
  ensure(SHEET_REISSUE, ['補發時間', '員工編號', '姓名', '舊代碼', '新代碼', '原因', '操作人'],
    [], [1, 2, 4, 5]);

  ss.setSpreadsheetTimeZone('Asia/Ho_Chi_Minh');
  setupTodaySheet_(ss, made);

  // QR代碼欄重複時標紅
  var emp = ss.getSheetByName(SHEET_EMP);
  var rules = emp.getConditionalFormatRules();
  if (!rules.length) {
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND($D2<>"",COUNTIF($D:$D,$D2)>1)')
      .setBackground('#f4c7c3')
      .setRanges([emp.getRange('D2:D')])
      .build());
    emp.setConditionalFormatRules(rules);
  }

  SpreadsheetApp.getUi().alert(made.length
    ? '已建立分頁：' + made.join('、')
    : '分頁都已存在，未做變更。');
}

// =====================================================================
// 今日名單：有資格的員工＋各餐別領取時間（全部用公式，HR 打開就是最新）
// B1 日期預設為「今天」（06:00 前算前一天），可手動改成別的日期查看
// 餐別欄固定對應「餐別設定」第 2~4 列；餐別超過 3 個時，把 F 欄往右複製即可
// =====================================================================
function setupTodaySheet_(ss, made) {
  var name = '今日名單';
  if (ss.getSheetByName(name)) return;
  var sh = ss.insertSheet(name, 0);
  var M = "'" + SHEET_MEAL + "'!", L = "'" + SHEET_LOG + "'!", E = "'" + SHEET_EMP + "'!";

  sh.getRange('A1').setValue('日期');
  sh.getRange('B1').setFormula('=TEXT(NOW()-TIMEVALUE(' + M + 'D2),"yyyy-mm-dd")');
  sh.getRange('C1').setValue('←可改日期查看 / 下方為已領 / 應領');
  sh.getRange('A2').setValue('餐別代碼');
  sh.getRange('A3:C3').setValues([['員工編號', '姓名', '部門']]);
  sh.getRange('A4').setFormula('=IFERROR(FILTER(' + E + 'A2:C,' + E + 'E2:E="Y"),"")');

  ['D', 'E', 'F'].forEach(function (c, i) {
    var r = i + 2; // 餐別設定第 2~4 列
    sh.getRange(c + '2').setFormula('=' + M + 'A' + r);
    sh.getRange(c + '3').setFormula('=' + M + 'B' + r);
    sh.getRange(c + '1').setFormula(
      '=IF(' + c + '2="","","已領 "&COUNTIFS(' + L + 'A:A,$B$1,' + L + 'B:B,' + c + '2)&" / "&COUNTIF($A$4:$A,"?*"))');
    sh.getRange(c + '4').setFormula(
      '=ARRAYFORMULA(IF(($A4:$A="")+(' + c + '$2=""),"",IFERROR(VLOOKUP($B$1&"|"&' + c + '$2&"|"&$A4:$A,' +
      '{' + L + '$A$2:$A&"|"&' + L + '$B$2:$B&"|"&' + L + '$C$2:$C,' + L + '$E$2:$E},2,FALSE),"")))');
  });

  sh.getRange('A1:F3').setFontWeight('bold');
  sh.getRange('A2:F2').setFontColor('#999999');
  sh.setFrozenRows(3);
  // 已領的格子標綠
  sh.setConditionalFormatRules([SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=D4<>""').setBackground('#c8e6c9')
    .setRanges([sh.getRange('D4:F')]).build()]);
  made.push(name);
}

// =====================================================================
// 第三階段：月底對帳報表
// 選單輸入月份（yyyy-MM）→ 產生分頁「對帳 yyyy-MM」（數值快照，不是公式）
//   一、每日份數（各餐別、合計、其中手動/紙本補登）＋每日領取率
//   二、部門統計（各餐別份數、合計、平均每人份數）
//   三、明細（該月全部領取紀錄）
// 領取率 = 已領份數 ÷ 目前「有資格=Y」人數（系統不保留歷史資格，以產生報表當下為準）
// =====================================================================
function menuMonthReport() {
  var ui = SpreadsheetApp.getUi();
  var tz = getConfig_()['時區'] || 'Asia/Ho_Chi_Minh';
  // 預設上個月
  var d = nowDate_();
  var prev = new Date(d.getTime() - (Number(Utilities.formatDate(d, tz, 'd')) + 1) * 86400000);
  var def = Utilities.formatDate(prev, tz, 'yyyy-MM');
  var ans = ui.prompt('月底對帳報表', '請輸入月份（格式 yyyy-MM，留白＝' + def + '）：', ui.ButtonSet.OK_CANCEL);
  if (ans.getSelectedButton() !== ui.Button.OK) return;
  var month = ans.getResponseText().trim() || def;
  if (!/^\d{4}-\d{2}$/.test(month)) { ui.alert('月份格式錯誤，請輸入例如 2026-12'); return; }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var name = '對帳 ' + month;
  var old = ss.getSheetByName(name);
  if (old) {
    if (ui.alert('「' + name + '」已存在，要重新產生（覆蓋）嗎？', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
    ss.deleteSheet(old);
  }

  var report = buildMonthReport_(month,
    getSheet_(SHEET_LOG).getDataRange().getDisplayValues(),
    getSheet_(SHEET_EMP).getDataRange().getDisplayValues(),
    readMeals_());

  var sh = ss.insertSheet(name);
  var row = 1;
  report.blocks.forEach(function (b) {
    sh.getRange(row, 1).setValue(b.title).setFontWeight('bold').setFontSize(12);
    row++;
    var w = b.rows[0].length;
    // 日期欄（明細則整塊）設成文字，避免被轉成日期；份數保持數字，下載 Excel 可加總
    sh.getRange(row, 1, b.rows.length, b.allText ? w : 1).setNumberFormat('@');
    sh.getRange(row, 1, b.rows.length, w).setValues(b.rows);
    sh.getRange(row, 1, 1, w).setFontWeight('bold').setBackground('#e8eaf6');
    if (b.totalRow) sh.getRange(row + b.rows.length - 1, 1, 1, w).setFontWeight('bold');
    row += b.rows.length + 1;
  });
  sh.setFrozenRows(0);
  sh.autoResizeColumns(1, 12);
  ss.setActiveSheet(sh);
  ui.alert('已產生「' + name + '」：共 ' + report.total + ' 份。\n' +
    '要給廠商：檔案 > 下載 > PDF 或 Microsoft Excel（選「目前的工作表」）。');
}

// 純計算（方便測試）：回傳 {total, blocks:[{title, rows, totalRow}]}
function buildMonthReport_(month, logVals, empVals, meals) {
  var y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  var days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  var mealCodes = meals.map(function (x) { return x.code; });

  // 員工：編號 → 部門；有資格人數（全廠、各部門）
  var deptOf = {}, eligible = 0, eligDept = {};
  for (var i = 1; i < empVals.length; i++) {
    var id = String(empVals[i][0]).trim();
    if (!id) continue;
    var dept = String(empVals[i][2]).trim() || '（未填部門）';
    deptOf[normId_(id)] = dept;
    if (String(empVals[i][4]).trim().toUpperCase() === 'Y') {
      eligible++;
      eligDept[dept] = (eligDept[dept] || 0) + 1;
    }
  }

  // 每日統計
  var daily = {};
  for (var dd = 1; dd <= days; dd++) {
    var key = month + '-' + (dd < 10 ? '0' : '') + dd;
    daily[key] = { manual: 0, paper: 0 };
    mealCodes.forEach(function (c) { daily[key][c] = 0; });
  }
  var deptStat = {}, detail = [], total = 0;
  for (var r = 1; r < logVals.length; r++) {
    var v = logVals[r];
    var date = String(v[0]).trim();
    if (!daily[date]) continue;                 // 不是這個月
    var meal = String(v[1]).trim(), src = String(v[5]).trim();
    if (daily[date][meal] === undefined) daily[date][meal] = 0;
    daily[date][meal]++;
    if (src === 'manual' || src === 'paper') daily[date][src]++;
    var dp = deptOf[normId_(v[2])] || '（查無員工）';
    if (!deptStat[dp]) deptStat[dp] = {};
    deptStat[dp][meal] = (deptStat[dp][meal] || 0) + 1;
    total++;
    detail.push([date, meal, v[2], v[3], deptOf[normId_(v[2])] || '', v[4], src, v[6], v[7]]);
  }
  detail.sort(function (a, b) { return (a[0] + a[1] + a[5]).localeCompare(b[0] + b[1] + b[5]); });

  function pct(n, base) { return base ? (Math.round(n / base * 1000) / 10) + '%' : ''; }
  var mealNames = meals.map(function (x) { return x.zh; });

  // 一、每日份數＋領取率
  var head1 = ['日期'].concat(mealNames, ['合計', '其中手動', '其中紙本'], mealNames.map(function (n) { return n + '領取率'; }));
  var rows1 = [head1], sum = { manual: 0, paper: 0, all: 0 };
  mealCodes.forEach(function (c) { sum[c] = 0; });
  Object.keys(daily).sort().forEach(function (k) {
    var o = daily[k], all = 0;
    var counts = mealCodes.map(function (c) { all += o[c]; sum[c] += o[c]; return o[c]; });
    sum.manual += o.manual; sum.paper += o.paper; sum.all += all;
    rows1.push([k].concat(counts, [all, o.manual, o.paper], mealCodes.map(function (c) { return pct(o[c], eligible); })));
  });
  rows1.push(['合計'].concat(mealCodes.map(function (c) { return sum[c]; }), [sum.all, sum.manual, sum.paper],
    mealCodes.map(function (c) { return pct(sum[c], eligible * days); })));

  // 二、部門統計
  var rows2 = [['部門', '有資格人數'].concat(mealNames, ['合計', '平均每人份數'])];
  var depts = Object.keys(eligDept).concat(Object.keys(deptStat)).filter(function (x, i, a) { return a.indexOf(x) === i; }).sort();
  depts.forEach(function (dp) {
    var st = deptStat[dp] || {}, all = 0;
    var counts = mealCodes.map(function (c) { all += st[c] || 0; return st[c] || 0; });
    var n = eligDept[dp] || 0;
    rows2.push([dp, n].concat(counts, [all, n ? Math.round(all / n * 10) / 10 : '']));
  });

  // 三、明細
  var rows3 = [['日期', '餐別', '員工編號', '姓名', '部門', '時間', '來源', '操作人', '備註']].concat(detail);

  return {
    total: total,
    blocks: [
      { title: '一、每日份數與領取率（' + month + '，有資格人數 ' + eligible + '）', rows: rows1, totalRow: true },
      { title: '二、部門統計', rows: rows2 },
      { title: '三、明細（共 ' + detail.length + ' 筆）', rows: rows3, allText: true }
    ]
  };
}
