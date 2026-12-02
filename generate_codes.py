"""
刷卡領便當系統 — QR 代碼與標籤產生工具（第一次全廠發卡用）

用法：
  1) 第一次發卡：
       python generate_codes.py employees.csv
     輸入 employees.csv（欄位：員工編號,姓名,部門，第一列為標題）
     輸出 employee_codes.csv（可整欄貼進「員工名單」）與 labels.pdf

  2) 重印標籤（從 Google Sheet「員工名單」下載成 CSV）：
       python generate_codes.py --labels-only 員工名單.csv
     只讀 員工編號、姓名、部門、QR代碼 四欄，輸出 labels.pdf，不產生新代碼

補發與新進員工請在 Google Sheet 的「領餐系統」選單操作（會自動避開舊代碼）。

安裝：pip install reportlab
"""
import argparse
import csv
import os
import secrets
import sys

from reportlab.graphics.barcode.qr import QrCodeWidget
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

# 與 Code.gs 相同：大寫英文＋數字，排除 0 O 1 I
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
CODE_LEN = 10

# ===== 標籤版面（A4，每頁 2 欄 × 7 列 = 14 張，單張約 85×39mm，可貼員工卡背面）=====
COLS, ROWS = 2, 7
LABEL_W, LABEL_H = 85 * mm, 39 * mm
QR_SIZE = 36 * mm  # 含 4 格靜區；QR 本體約 26mm（≥ 2.5cm）

# ===== 字型：越南文用 Arial，中文用微軟正黑體 =====
FONT_LATIN = "LabelLatin"
FONT_CJK = "LabelCJK"


def register_fonts():
    windir = os.environ.get("WINDIR", r"C:\Windows")
    latin = os.path.join(windir, "Fonts", "arial.ttf")
    cjk = os.path.join(windir, "Fonts", "msjh.ttc")
    if not os.path.exists(latin):
        sys.exit(f"找不到字型 {latin}")
    pdfmetrics.registerFont(TTFont(FONT_LATIN, latin))
    if os.path.exists(cjk):
        pdfmetrics.registerFont(TTFont(FONT_CJK, cjk, subfontIndex=0))
    else:
        pdfmetrics.registerFont(TTFont(FONT_CJK, latin))


def is_cjk(ch):
    return ord(ch) >= 0x2E80


def runs(text):
    """把字串切成同字型的片段：中文用正黑體，其他（含越南文聲調）用 Arial"""
    out = []
    for ch in text:
        f = FONT_CJK if is_cjk(ch) else FONT_LATIN
        if out and out[-1][0] == f:
            out[-1][1] += ch
        else:
            out.append([f, ch])
    return out


def text_width(text, size):
    return sum(pdfmetrics.stringWidth(t, f, size) for f, t in runs(text))


def draw_text(c, x, y, text, size):
    for f, t in runs(text):
        c.setFont(f, size)
        c.drawString(x, y, t)
        x += pdfmetrics.stringWidth(t, f, size)


def new_code(used):
    while True:
        c = "".join(secrets.choice(CODE_CHARS) for _ in range(CODE_LEN))
        if c not in used:
            used.add(c)
            return c


def read_csv(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def col(row, *names):
    for n in names:
        for k in row:
            if k and k.strip().startswith(n):
                return (row[k] or "").strip()
    return ""


def fit_lines(text, max_size, min_size, width):
    """先縮字級；最小字級仍放不下就斷成兩行"""
    size = max_size
    while size > min_size and text_width(text, size) > width:
        size -= 0.5
    if text_width(text, size) <= width:
        return [text], size
    words = text.split(" ")
    line1 = ""
    for i, wd in enumerate(words):
        test = (line1 + " " + wd).strip()
        if text_width(test, size) > width and line1:
            rest = " ".join(words[i:])
            while rest and text_width(rest, size) > width:
                rest = rest[:-1]
            return [line1, rest], size
        line1 = test
    return [line1], size


def draw_qr(c, x, y, code, size):
    """自己畫 QR 方格（相鄰格稍微重疊，避免列印出白色細縫）"""
    w = QrCodeWidget(code, barLevel="M", barBorder=4)
    w.qr.make()
    n = w.qr.getModuleCount()
    total = n + 8  # 左右各 4 格靜區
    m = size / total
    c.setFillGray(0)
    for r in range(n):
        for col_i in range(n):
            if w.qr.isDark(r, col_i):
                c.rect(x + (col_i + 4) * m, y + size - (r + 5) * m, m + 0.05, m + 0.05, stroke=0, fill=1)


def draw_label(c, x, y, emp):
    # 裁切虛線框
    c.setDash(2, 2)
    c.setLineWidth(0.3)
    c.setStrokeGray(0.6)
    c.rect(x, y, LABEL_W, LABEL_H)
    c.setDash()

    # QR（錯誤修正等級 M，靜區 4 格）
    qx = x + 1.5 * mm
    qy = y + (LABEL_H - QR_SIZE) / 2
    draw_qr(c, qx, qy, emp["code"], QR_SIZE)

    # 文字：姓名（太長自動縮小或換行）、員工編號、部門
    tx = qx + QR_SIZE + 1 * mm
    tw = x + LABEL_W - tx - 2 * mm
    c.setFillGray(0)
    lines, ns = fit_lines(emp["name"], 14, 9, tw)
    top = y + LABEL_H - 12 * mm
    for i, ln in enumerate(lines):
        draw_text(c, tx, top - i * (ns + 1), ln, ns)

    draw_text(c, tx, y + LABEL_H - 22 * mm, emp["id"], 12)

    dl, dsz = fit_lines(emp["dept"], 9, 6, tw)
    c.setFillGray(0.3)
    draw_text(c, tx, y + LABEL_H - 29 * mm, dl[0], dsz)


def make_pdf(emps, path):
    register_fonts()
    c = canvas.Canvas(path, pagesize=A4)
    pw, ph = A4
    mx = (pw - COLS * LABEL_W) / 2
    my = (ph - ROWS * LABEL_H) / 2
    per_page = COLS * ROWS
    for i, emp in enumerate(emps):
        k = i % per_page
        if i and k == 0:
            c.showPage()
        col_i, row_i = k % COLS, k // COLS
        x = mx + col_i * LABEL_W
        y = ph - my - (row_i + 1) * LABEL_H
        draw_label(c, x, y, emp)
    c.save()


def main():
    ap = argparse.ArgumentParser(description="產生領餐 QR 代碼與標籤")
    ap.add_argument("csv", help="employees.csv，或搭配 --labels-only 的員工名單 CSV")
    ap.add_argument("--labels-only", action="store_true", help="只依 CSV 內既有 QR代碼 重印標籤")
    ap.add_argument("--out-csv", default="employee_codes.csv")
    ap.add_argument("--out-pdf", default="labels.pdf")
    a = ap.parse_args()

    rows = read_csv(a.csv)
    emps = []
    if a.labels_only:
        for r in rows:
            e = {"id": col(r, "員工編號"), "name": col(r, "姓名"), "dept": col(r, "部門"), "code": col(r, "QR代碼").upper()}
            if e["id"] and e["code"]:
                emps.append(e)
        if not emps:
            sys.exit("CSV 中沒有同時具備 員工編號 與 QR代碼 的資料列")
    else:
        used, seen_ids = set(), set()
        for r in rows:
            e = {"id": col(r, "員工編號"), "name": col(r, "姓名"), "dept": col(r, "部門")}
            if not e["id"]:
                continue
            if e["id"] in seen_ids:
                sys.exit(f"員工編號重複：{e['id']}")
            seen_ids.add(e["id"])
            e["code"] = new_code(used)
            emps.append(e)
        if not emps:
            sys.exit("employees.csv 沒有資料（需要標題列：員工編號,姓名,部門）")
        # utf-8-sig：Excel 開啟中文/越南文不亂碼
        with open(a.out_csv, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.writer(f)
            w.writerow(["員工編號", "姓名", "部門", "QR代碼"])
            for e in emps:
                w.writerow([e["id"], e["name"], e["dept"], e["code"]])
        print(f"已輸出 {a.out_csv}（{len(emps)} 人）")

    make_pdf(emps, a.out_pdf)
    pages = -(-len(emps) // (COLS * ROWS))
    print(f"已輸出 {a.out_pdf}（{len(emps)} 張，{pages} 頁）")


if __name__ == "__main__":
    main()
