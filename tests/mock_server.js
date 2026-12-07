// 本機模擬伺服器：載入真正的 Code.gs（用假的 Sheet），提供 index.html 與 API
// 執行：node tests/mock_server.js  →  手機頁 http://localhost:8765/   自動測試 http://localhost:8765/harness.html　三種畫面截圖 /shot
const http = require('http'), fs = require('fs'), path = require('path');
const { loadBackend } = require('./gas_mock');

const b = loadBackend();
// 一天切三段（與正式預設相同），任何時間都能測
b.ss.sheets['餐別設定'].data.splice(1, 3,
  ['lunch', '午餐', 'Bữa trưa', '06:00', '15:59'],
  ['dinner', '晚餐', 'Bữa tối', '16:00', '21:59'],
  ['night', '夜班餐', 'Bữa đêm', '22:00', '05:59']);
b.ss.sheets['補發紀錄'].data.push(['2026-12-01 10:00', 'E0003', 'Lê Văn C', 'OLDCODE222', 'CCCCC44444', '遺失', 'hr']);

let offline = false;
http.createServer((req, res) => {
  if (req.method === 'GET') {
    if (req.url === '/toggle') { offline = !offline; res.end(String(offline)); return; }
    if (req.url === '/log') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(b.ss.sheets['領取紀錄'].data.slice(1))); return; }
    if (req.url.startsWith('/sw.js')) { res.setHeader('Content-Type', 'text/javascript'); res.end(fs.readFileSync(path.join(__dirname, '../sw.js'))); return; }
    const file = req.url.startsWith('/harness') ? 'harness.html' : req.url.startsWith('/shot') ? 'shot.html' : '../index.html';
    let html = fs.readFileSync(path.join(__dirname, file), 'utf8');
    html = html.replace(/const API_URL = "[^"]*";/, 'const API_URL = "http://localhost:8765/api";');
    res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); return;
  }
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    if (offline) { req.socket.destroy(); return; }
    const out = b.ctx.doPost({ postData: { contents: body } }).body;
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Content-Type', 'application/json');
    res.end(out);
  });
}).listen(8765, () => console.log('http://localhost:8765/'));
