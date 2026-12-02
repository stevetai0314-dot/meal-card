// 把 Code.gs 的標籤視窗 HTML 輸出成檔案，方便用瀏覽器檢查
const fs = require('fs'), vm = require('vm'), path = require('path');
let html = '';
const ctx = { HtmlService: { createHtmlOutput: h => { html = h; return { setWidth() { return this; }, setHeight() { return this; } }; } },
  SpreadsheetApp: { getUi: () => ({ showModalDialog() {} }) } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), ctx);
const list = [];
for (let i = 1; i <= 16; i++) list.push({ id: 'E' + String(i).padStart(4, '0'), name: i % 3 ? 'Nguyễn Thị Hồng Nhung' : '戴志明', dept: 'Dệt / 織帶', code: 'ABCDEFGH' + (10 + i) });
ctx.showLabels_(list, 'x');
fs.writeFileSync(path.join(__dirname, 'out_labels_dialog.html'), html);
console.log('ok');
