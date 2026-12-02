// 本機模擬：提供 index.html（API 指向本機）與假 API，用來檢查畫面
// 執行：node tests/mock_server.js  然後開 http://localhost:8765/
const http = require('http'), fs = require('fs'), path = require('path');
let offline = false; const taken = {};
http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/toggle') { offline = !offline; res.end('offline=' + offline); return; }
  if (req.method === 'GET') {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8')
      .replace(/const API_URL = "[^"]*";/, 'const API_URL = "http://localhost:8765/api";');
    res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); return;
  }
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    if (offline) { req.socket.destroy(); return; }
    const q = JSON.parse(b); let r;
    if (q.action === 'ping') r = { ok: true, display_sec: 2, dedupe_sec: 3 };
    else if (q.code === 'AAAAA22222') {
      r = taken.A ? { ok: true, color: 'red', name: 'Nguyễn Thị Hồng Nhung', dept: 'Dệt', reason_zh: '已於 ' + taken.A + ' 領過', reason_vi: 'Đã nhận lúc ' + taken.A, time: '12:06' }
                  : { ok: true, color: 'green', name: 'Nguyễn Thị Hồng Nhung', dept: 'Dệt / 織帶', meal_zh: '午餐', meal_vi: 'Bữa trưa', time: '12:05' };
      taken.A = '12:05';
    } else r = { ok: true, color: 'red', reason_zh: '無效卡片', reason_vi: 'Thẻ không hợp lệ', time: '12:05' };
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(r));
  });
}).listen(8765, () => console.log('http://localhost:8765/'));
