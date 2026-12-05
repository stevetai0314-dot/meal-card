// 後端邏輯測試：node tests/test_backend.js
const { loadBackend } = require('./gas_mock');

// ---------- 測試 ----------
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + name); }
  else { fail++; console.log('  ✘ ' + name, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const logRows = b => b.ss.sheets['領取紀錄'].data.slice(1);

console.log('ping');
{
  const b = loadBackend();
  const r = b.post({ action: 'ping' });
  check('ping 回 ok 與設定秒數', r.ok === true && r.display_sec === 2 && r.dedupe_sec === 3, r);
}

console.log('正常掃碼 / 重複 / 不同餐別');
{
  const b = loadBackend();
  b.setNow('2026-12-02T12:05:00+07:00');
  let r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('正常員工綠燈', r.color === 'green' && r.name === 'Nguyễn Văn A' && r.meal_zh === '午餐', r);
  check('寫入一筆 card 紀錄', logRows(b).length === 1 && logRows(b)[0].join('|') === '2026-12-02|lunch|E0001|Nguyễn Văn A|12:05|card||', logRows(b));
  check('檢查與寫入有加鎖 10 秒', b.lockLog.join(',') === 'lock10000,unlock', b.lockLog);

  b.setNow('2026-12-02T12:40:00+07:00');
  r = b.post({ action: 'scan', code: 'aaaaa22222 ' });
  check('同人同餐再掃 → 已於 12:05 領過', r.color === 'red' && r.reason_zh === '已於 12:05 領過' && r.reason_vi === 'Đã nhận lúc 12:05', r);
  check('沒有重複寫入', logRows(b).length === 1);

  b.setNow('2026-12-02T18:00:00+07:00');
  r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('同人不同餐別可領', r.color === 'green' && r.meal_zh === '晚餐', r);

  b.setNow('2026-12-03T12:00:00+07:00');
  r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('隔天同餐別可領', r.color === 'green' && logRows(b).length === 3, r);
}

console.log('紅燈原因');
{
  const b = loadBackend();
  b.setNow('2026-12-02T12:00:00+07:00');
  let r = b.post({ action: 'scan', code: 'ZZZZZZZZZZ' });
  check('無效卡片', r.color === 'red' && r.reason_zh === '無效卡片' && r.reason_vi === 'Thẻ không hợp lệ', r);
  r = b.post({ action: 'scan', code: 'BBBBB33333' });
  check('無資格', r.color === 'red' && r.reason_zh === '無資格' && r.reason_vi === 'Không có quyền', r);
  b.setNow('2026-12-02T15:00:00+07:00');
  r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('非領餐時段', r.color === 'red' && r.reason_zh === '非領餐時段' && r.reason_vi === 'Ngoài giờ nhận cơm', r);
  r = b.post({ action: 'scan', code: '' });
  check('空代碼 → 無效卡片', r.reason_zh === '無效卡片', r);
  check('紅燈都沒有寫入', logRows(b).length === 0);
  r = b.post({ action: 'nope' });
  check('未知 action 回 ok:false', r.ok === false, r);
}

console.log('跨日夜班餐');
{
  const b = loadBackend();
  b.setNow('2026-12-02T23:30:00+07:00');
  let r = b.post({ action: 'scan', code: 'CCCCC44444' });
  check('23:30 掃 → 夜班餐，日期 12-02', r.color === 'green' && r.meal_zh === '夜班餐' && logRows(b)[0][0] === '2026-12-02', logRows(b));
  b.setNow('2026-12-03T00:30:00+07:00');
  r = b.post({ action: 'scan', code: 'CCCCC44444' });
  check('過午夜 00:30 再掃 → 算同一餐，已領過', r.color === 'red' && r.reason_zh === '已於 23:30 領過', r);
  r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('00:30 第一次掃 → 日期記前一天 12-02', r.color === 'green' && logRows(b)[1][0] === '2026-12-02', logRows(b));
  b.setNow('2026-12-03T01:31:00+07:00');
  r = b.post({ action: 'scan', code: 'CCCCC44444' });
  check('01:31 超過結束時間 → 非領餐時段', r.reason_zh === '非領餐時段', r);
  b.setNow('2026-12-03T23:05:00+07:00');
  r = b.post({ action: 'scan', code: 'CCCCC44444' });
  check('隔天 23:05 → 新的一餐可領，日期 12-03', r.color === 'green' && logRows(b)[2][0] === '2026-12-03', logRows(b));
}

console.log('時區');
{
  const b = loadBackend();
  b.setNow('2026-12-02T05:00:00Z'); // UTC 05:00 = 越南 12:00
  const r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('UTC 05:00 依越南時間判為午餐 12:00', r.color === 'green' && r.time === '12:00', r);
}

console.log('補發 QR');
{
  const b = loadBackend();
  b.setNow('2026-12-02T12:00:00+07:00');
  b.setActive('員工名單', 2);
  b.ui.prompts.push('遺失');
  b.ctx.menuReissue();
  const newCode = b.ss.sheets['員工名單'].data[1][3];
  const rec = b.ss.sheets['補發紀錄'].data[1];
  check('新代碼 10 碼且只含允許字元', /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/.test(newCode), newCode);
  check('補發紀錄有舊碼、新碼、原因、操作人', rec && rec[3] === 'AAAAA22222' && rec[4] === newCode && rec[5] === '遺失' && rec[6] === 'hr@example.com', rec);
  check('有顯示標籤視窗', b.ui.dialogShown === true);
  let r = b.post({ action: 'scan', code: 'AAAAA22222' });
  check('舊代碼 → 已停用卡片', r.color === 'red' && r.reason_zh === '已停用卡片' && r.reason_vi === 'Thẻ đã bị hủy', r);
  r = b.post({ action: 'scan', code: newCode });
  check('新代碼 → 綠燈', r.color === 'green' && r.name === 'Nguyễn Văn A', r);

  // 在錯的分頁按補發 → 只提示，不改資料
  b.setActive('領取紀錄', 2);
  b.ctx.menuReissue();
  check('不在員工名單分頁 → 不動作', b.ss.sheets['補發紀錄'].data.length === 2);

  // 原因空白 → 取消
  b.setActive('員工名單', 4);
  b.ui.prompts.push('');
  b.ctx.menuReissue();
  check('原因空白 → 取消補發', b.ss.sheets['員工名單'].data[3][3] === 'CCCCC44444');
}

console.log('新進員工產生代碼');
{
  const b = loadBackend();
  b.ss.sheets['員工名單'].data.push(['E0004', 'Phạm D', 'Kho', '', 'Y', '']);
  b.ctx.menuFillNewCodes();
  const c = b.ss.sheets['員工名單'].data[4][3];
  check('空白代碼列已填入新碼', /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/.test(c), c);
  check('其他員工代碼不變', b.ss.sheets['員工名單'].data[1][3] === 'AAAAA22222');
}

console.log('代碼不撞舊碼');
{
  const b = loadBackend();
  b.ss.sheets['補發紀錄'].data.push(['x', 'E9', 'x', 'OLDCODE222', 'NEWCODE333', '', '']);
  const used = b.ctx.collectUsedCodes_();
  check('已用代碼包含名單現有碼與補發紀錄新舊碼', used.AAAAA22222 && used.OLDCODE222 && used.NEWCODE333);
  const seen = {};
  for (let i = 0; i < 2000; i++) b.ctx.newUniqueCode_(seen);
  check('連續產生 2000 組不重複', Object.keys(seen).length === 2000);
}

console.log('手動補登');
{
  const b = loadBackend();
  b.setNow('2026-12-02T12:00:00+07:00');
  const base = { action: 'manual', password: 'secret123', emp_id: 'E0003', meal: 'lunch', reason: '忘記帶卡', source: 'manual', operator: '阿明' };
  let r = b.post({ ...base, password: 'wrong' });
  check('密碼錯誤 → 拒絕', r.color === 'red' && r.reason_zh === '密碼錯誤', r);
  r = b.post({ ...base, operator: '' });
  check('沒填操作人 → 拒絕', r.color === 'red' && r.reason_zh === '請填操作人', r);
  r = b.post({ ...base, reason: '' });
  check('沒填原因 → 拒絕', r.color === 'red' && r.reason_zh === '請填原因', r);
  r = b.post({ ...base, source: 'card' });
  check('來源不是 manual/paper → 拒絕', r.color === 'red' && r.reason_zh === '來源錯誤', r);
  r = b.post({ ...base, emp_id: 'E9999' });
  check('查無員工 → 拒絕', r.color === 'red' && r.reason_zh === '查無此員工編號', r);
  check('以上都沒有寫入', logRows(b).length === 0);
  r = b.post(base);
  check('補登成功，日期預設今天', r.color === 'green' && logRows(b)[0].join('|') === '2026-12-02|lunch|E0003|Lê Văn C|12:00|manual|阿明|忘記帶卡', logRows(b));
  r = b.post({ ...base });
  check('同一餐再補登 → 已領過，不重複寫入', r.color === 'red' && r.reason_zh === '已於 12:00 領過' && logRows(b).length === 1, r);
  r = b.post({ action: 'scan', code: 'CCCCC44444' });
  check('補登後同一餐再刷卡 → 已領過', r.color === 'red' && r.reason_zh === '已於 12:00 領過', r);
  r = b.post({ ...base, source: 'paper', date: '2026-12-01', reason: '斷網紙本' });
  check('紙本補登前一天 → 寫入 paper 與指定日期', r.color === 'green' && logRows(b)[1][0] === '2026-12-01' && logRows(b)[1][5] === 'paper' && logRows(b)[1][6] === '阿明', logRows(b));
  r = b.post({ ...base, date: '12/01/2026' });
  check('日期格式錯 → 拒絕', r.reason_zh === '日期格式錯誤', r);
  b.ctx._pw = null;
  r = b.post(base);
  check('未設定 ADMIN_PASSWORD → 拒絕', r.reason_zh === '尚未設定管理密碼', r);
}

console.log('stats');
{
  const b = loadBackend();
  b.setNow('2026-12-02T12:00:00+07:00');
  b.post({ action: 'scan', code: 'AAAAA22222' });
  b.post({ action: 'scan', code: 'CCCCC44444' });
  b.ss.sheets['領取紀錄'].data.push(['2026-12-01', 'lunch', 'E0009', 'x', '12:00', 'card', '', '']);
  b.setNow('2026-12-02T18:00:00+07:00');
  b.post({ action: 'scan', code: 'AAAAA22222' });
  b.setNow('2026-12-02T18:10:00+07:00');
  const r = b.post({ action: 'stats' });
  check('目前餐別為晚餐、已領 1', r.ok && r.current.code === 'dinner' && r.current.count === 1, r);
  check('今日午餐 2、晚餐 1、夜班 0（不算前一天）', r.meals.map(m => m.count).join(',') === '2,1,0' && r.date === '2026-12-02', r);
  b.setNow('2026-12-03T00:30:00+07:00');
  const r2 = b.post({ action: 'stats' });
  check('00:30 → 目前是夜班餐、日期仍是 12-02', r2.current.code === 'night' && r2.date === '2026-12-02', r2);
}

console.log('24 小時連續時段（預設值）');
{
  const b = loadBackend();
  b.ss.sheets['餐別設定'].data.splice(1, 3,
    ['lunch', '午餐', 'Bữa trưa', '06:00', '15:59'],
    ['dinner', '晚餐', 'Bữa tối', '16:00', '21:59'],
    ['night', '夜班餐', 'Bữa đêm', '22:00', '05:59']);
  const bad = [];
  for (let h = 0; h < 24; h++) for (const mm of ['00', '30', '59']) {
    b.setNow(`2026-12-02T${String(h).padStart(2, '0')}:${mm}:00+07:00`);
    if (!b.post({ action: 'stats' }).current) bad.push(h + ':' + mm);
  }
  check('一天任何時間都歸到某一餐（不會非時段）', bad.length === 0, bad);
  b.setNow('2026-12-03T05:59:00+07:00');
  const s = b.post({ action: 'stats' });
  check('05:59 → 夜班餐，算前一天 12-02', s.current.code === 'night' && s.date === '2026-12-02', s);
  b.setNow('2026-12-03T06:00:00+07:00');
  const s2 = b.post({ action: 'stats' });
  check('06:00 → 午餐，日期 12-03', s2.current.code === 'lunch' && s2.date === '2026-12-03', s2);
}

console.log('列印選取的標籤');
{
  const b = loadBackend();
  b.ss.sheets['員工名單'].data.push(['E0004', 'Phạm D', 'Kho', '', 'Y', '']); // 沒代碼，應跳過
  b.setActive('員工名單', 2);
  b.ss.sheets['員工名單']._ranges = [[1, 2], [4, 2]]; // 選了標題列＋第2列，以及第4~5列
  b.ctx.menuPrintSelected();
  check('只印有代碼的員工（E0001、E0003），跳過標題與沒代碼的', b.ui.dialogTitle === '列印標籤（2 張）' && /AAAAA22222/.test(b.ctx._html) && /CCCCC44444/.test(b.ctx._html) && !/BBBBB33333/.test(b.ctx._html), b.ui.dialogTitle);
  b.ui.dialogShown = false;
  b.ss.sheets['員工名單']._ranges = [[5, 1]];
  b.ctx.menuPrintSelected();
  check('選到的列都沒代碼 → 提示、不開視窗', !b.ui.dialogShown);
}

console.log('首次發卡（整批產生）');
{
  const b = loadBackend();
  const emp = b.ss.sheets['員工名單'].data;
  for (let i = 0; i < 260; i++) emp.push(['N' + i, 'Người ' + i, 'Dệt', '', 'Y', '']);
  b.ctx.menuFillNewCodes();
  const codes = emp.slice(1).map(r => r[3]);
  check('260 人全部產生代碼且不重複', codes.every(c => c) && new Set(codes).size === codes.length, codes.length);
  check('標籤視窗一次 260 張', b.ui.dialogShown && (b.ctx._html.match(/"code":/g) || []).length === 260);
}

console.log('月底對帳報表');
{
  const b = loadBackend();
  const log = b.ss.sheets['領取紀錄'].data;
  log.push(['2026-11-01', 'lunch', 'E0001', 'Nguyễn Văn A', '12:00', 'card', '', '']);
  log.push(['2026-11-01', 'lunch', 'E0003', 'Lê Văn C', '12:01', 'card', '', '']);
  log.push(['2026-11-01', 'dinner', 'E0001', 'Nguyễn Văn A', '18:00', 'manual', '阿明', '忘記帶卡']);
  log.push(['2026-11-30', 'night', 'E0003', 'Lê Văn C', '07:00', 'paper', '阿明', '斷網']);
  log.push(['2026-10-31', 'lunch', 'E0001', 'x', '12:00', 'card', '', '']);   // 上個月，不算
  log.push(['2026-12-01', 'lunch', 'E0001', 'x', '12:00', 'card', '', '']);   // 下個月，不算
  log.push(['2026-11-05', 'lunch', 'E7777', '離職者', '12:00', 'card', '', '']); // 名單已刪除的人
  const rep = b.ctx.buildMonthReport_('2026-11', log, b.ss.sheets['員工名單'].data, b.ctx.readMeals_());
  const [d, dept, det] = rep.blocks;
  check('總份數只算 11 月（5 份）', rep.total === 5, rep.total);
  check('每日表有 30 天＋標題＋合計', d.rows.length === 32, d.rows.length);
  const r1 = d.rows.find(r => r[0] === '2026-11-01');
  // 欄位：日期, 午, 晚, 夜, 合計, 手動, 紙本, 午率, 晚率, 夜率（有資格 2 人：E0001、E0003）
  check('11-01：午 2、晚 1、合計 3、手動 1', r1.slice(1, 7).join(',') === '2,1,0,3,1,0', r1);
  check('11-01 午餐領取率 100%、晚餐 50%', r1[7] === '100%' && r1[8] === '50%', r1);
  const tot = d.rows[d.rows.length - 1];
  check('合計列：午 3、晚 1、夜 1、合計 5、手動 1、紙本 1', tot.slice(1, 7).join(',') === '3,1,1,5,1,1', tot);
  check('沒有紀錄的日子是 0', d.rows.find(r => r[0] === '2026-11-15').slice(1, 5).join(',') === '0,0,0,0');
  const dk = dept.rows.find(r => r[0] === 'Kho'), dd = dept.rows.find(r => r[0] === 'Dệt');
  check('部門 Dệt：1 人、午 1 晚 1、合計 2、平均 2', dd && dd.slice(1).join(',') === '1,1,1,0,2,2', dd);
  check('部門 Kho：午 1 夜 1、合計 2', dk && dk.slice(2, 6).join(',') === '1,0,1,2', dk);
  check('名單查不到的人歸「（查無員工）」', dept.rows.some(r => r[0] === '（查無員工）' && r[5] === 1), dept.rows);
  check('沒有資格者也沒領的部門（Nhuộm）不列出', !dept.rows.some(r => r[0] === 'Nhuộm'), dept.rows);
  check('明細 5 筆，依日期排序', det.rows.length === 6 && det.rows[1][0] === '2026-11-01' && det.rows[5][0] === '2026-11-30', det.rows);
  const feb = b.ctx.buildMonthReport_('2028-02', log, b.ss.sheets['員工名單'].data, b.ctx.readMeals_());
  check('閏年 2 月 29 天', feb.blocks[0].rows.length === 31);
}

console.log('sync（手機下載核可名單）');
{
  const crypto = require('crypto');
  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  const b = loadBackend();
  b.setNow('2026-12-03T00:30:00+07:00');
  b.ss.sheets['領取紀錄'].data.push(['2026-12-02', 'night', 'E0001', 'A', '23:10', 'card', '', '']);
  b.ss.sheets['領取紀錄'].data.push(['2026-11-30', 'lunch', 'E0001', 'A', '12:00', 'card', '', '']);
  b.ss.sheets['補發紀錄'].data.push(['x', 'E0003', 'C', 'OLDCODE222', 'CCCCC44444', '遺失', 'hr']);
  let r = b.post({ action: 'sync', key: 'wrong' });
  check('裝置密碼錯 → 拒絕且 auth:false、不給名單', r.ok === false && r.auth === false && !r.employees, r);
  r = b.post({ action: 'sync', key: 'device456' });
  check('名單只有雜湊、沒有明碼代碼', r.ok && !JSON.stringify(r).includes('AAAAA22222') && r.employees[0].h === sha('AAAAA22222'), r.employees && r.employees[0]);
  check('名單含有資格旗標（E0002 為 N）', r.employees.find(e => e.id === 'E0002').ok === false && r.employees.find(e => e.id === 'E0001').ok === true);
  check('作廢舊碼以雜湊提供', r.retired.length === 1 && r.retired[0] === sha('OLDCODE222'), r.retired);
  check('已領只給今天與昨天（含跨日夜班）', r.taken.length === 1 && r.taken[0].meal === 'night' && r.taken[0].date === '2026-12-02', r.taken);
  check('餐別時段以 HH:mm 提供', r.meals[2].start === '23:00' && r.meals[2].end === '01:30', r.meals);
  b.ctx._dk = null;
  r = b.post({ action: 'sync', key: 'device456' });
  check('未設定 DEVICE_KEY → 拒絕', r.ok === false && /尚未設定/.test(r.error), r);
}

console.log('record（背景上傳）');
{
  const b = loadBackend();
  const items = [
    { id: 'E0001', date: '2026-12-02', meal: 'lunch', time: '12:01' },
    { id: 'E0001', date: '2026-12-02', meal: 'lunch', time: '12:05' },  // 同餐重複
    { id: 'E0003', date: '2026-12-02', meal: 'lunch', time: '12:02' },
    { id: 'E9999', date: '2026-12-02', meal: 'lunch', time: '12:03' },  // 查無員工
    { id: 'E0003', date: '2026-12-02', meal: 'brunch', time: '12:03' }  // 餐別錯
  ];
  let r = b.post({ action: 'record', key: 'nope', items });
  check('裝置密碼錯 → 拒絕、不寫入', r.ok === false && logRows(b).length === 0, r);
  r = b.post({ action: 'record', key: 'device456', items });
  check('逐筆結果 written/dup/written/error/error', r.ok && r.results.join(',') === 'written,dup,written,error,error', r);
  check('寫入 2 筆，時間用手機刷卡時間、來源 card', logRows(b).length === 2 && logRows(b)[0].join('|') === '2026-12-02|lunch|E0001|Nguyễn Văn A|12:01|card||', logRows(b));
  r = b.post({ action: 'record', key: 'device456', items: items.slice(0, 1) });
  check('斷網重送同一筆 → dup，不重複寫入', r.results[0] === 'dup' && logRows(b).length === 2, r);
  check('有加鎖', b.lockLog.includes('lock10000'));
}

console.log('員工編號前導 0（不固定幾碼）');
{
  const extra = [
    ['01083', 'Nguyễn Minh Thiện', 'Dệt', 'DDDDD55555', 'Y', ''],
    ['2401', 'Bốn Số', 'Kho', 'EEEEE66666', 'Y', ''],
    ['000777', 'Sáu Số', 'Kho', 'FFFFF77777', 'Y', '']
  ];
  const b = loadBackend();
  b.ss.sheets['員工名單'].data.push(...extra);
  b.setNow('2026-12-02T12:05:00+07:00');
  let r = b.post({ action: 'scan', code: 'DDDDD55555' });
  check('01083 刷卡綠燈', r.color === 'green', r);
  check('寫入的編號保留 0 → 01083', logRows(b)[0][2] === '01083', logRows(b));
  r = b.post({ action: 'scan', code: 'DDDDD55555' });
  check('01083 再刷 → 已領過', r.color === 'red' && /已於/.test(r.reason_zh), r);
  ['EEEEE66666', 'FFFFF77777'].forEach(c => b.post({ action: 'scan', code: c }));
  check('4 碼、6 碼編號照名單原樣寫入', logRows(b)[1][2] === '2401' && logRows(b)[2][2] === '000777', logRows(b));

  // 舊資料被 Sheet 吃掉 0（1083）也要認得
  const b2 = loadBackend();
  b2.ss.sheets['員工名單'].data.push(...extra);
  b2.setNow('2026-12-02T12:05:00+07:00');
  b2.ss.sheets['領取紀錄'].data.push(['2026-12-02', 'lunch', '1083', 'Nguyễn Minh Thiện', '11:30', 'card', '', '']);
  r = b2.post({ action: 'scan', code: 'DDDDD55555' });
  check('紀錄是 1083、名單是 01083 → 仍判已領', r.color === 'red' && r.reason_zh === '已於 11:30 領過', r);
  r = b2.post({ action: 'record', key: 'device456', items: [{ id: '01083', date: '2026-12-02', meal: 'lunch', time: '12:00' }] });
  check('離線上傳也判 dup', r.results[0] === 'dup', r);
  r = b2.post({ action: 'sync', key: 'device456' });
  check('下載到手機的已領名單換回 01083', r.taken.some(t => t.id === '01083'), r.taken);
  r = b2.post({ action: 'manual', password: 'secret123', source: 'manual', operator: 'x', reason: 'y', emp_id: '1083', meal: 'lunch', date: '2026-12-02' });
  check('補登輸入 1083 也找得到人並判已領', r.color === 'red' && /已於/.test(r.reason_zh), r);
}

console.log(`\n結果：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
