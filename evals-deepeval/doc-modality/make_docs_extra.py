"""
Builds the extra test documents for the per-content-type RAG evaluation,
and the questions that go with them (questions_extra.json).

  Northwind_Rate_Card_2026.xlsx    two sheets: 60 lane rates, 12 monthly fuel surcharges
  Northwind_Orders_Q3_2026.csv     120 orders
  海港兒童游泳學院_2026課程手冊.pdf  Traditional Chinese handbook: text, a fee table,
                                   a labelled bar chart, policies (Word -> PDF via LibreOffice)

Every fact asked about is generated here, so the expected answers are computed
from the same data the files hold. Data is seeded and the same on every run.

Usage: python make_docs_extra.py <out_dir>
"""

from __future__ import annotations

import csv
import json
import random
import subprocess
import sys
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn
from docx.shared import Inches, Pt
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
SOFFICE = r"C:\Program Files\LibreOffice\program\soffice.exe"
CJK_FONT_FILE = r"C:\Windows\Fonts\msjh.ttc"
CJK_FONT = "Microsoft JhengHei"

CITIES = ["Rotterdam", "Hamburg", "Antwerp", "Milan", "Lyon", "Warsaw", "Prague", "Vienna", "Madrid", "Gdansk"]
MODES = ["Road", "Rail", "Sea"]
CUSTOMERS = ["Alpine Foods", "Baltic Paper", "Castello Wines", "Danube Steel", "Elbe Pharma", "Fjord Seafood", "Garda Textiles", "Hanse Parts"]
MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]


def fmt_eur(v: float) -> str:
    return f"{v:,.2f}"


# --------------------------------------------------------------- spreadsheet ---


def make_rate_card(out: Path, rng: random.Random) -> list[dict]:
    lanes, used = [], set()
    while len(lanes) < 60:
        o, d = rng.sample(CITIES, 2)
        mode = rng.choice(MODES)
        if (o, d, mode) in used:
            continue
        used.add((o, d, mode))
        base = {"Road": 95, "Rail": 70, "Sea": 55}[mode]
        lanes.append(
            {
                "Lane ID": f"L-{len(lanes) + 1:03d}",
                "Origin": o,
                "Destination": d,
                "Mode": mode,
                "Rate per pallet (EUR)": round(base + rng.uniform(10, 160), 2),
                "Transit days": rng.randint(1, 9) + (4 if mode == "Sea" else 0),
            }
        )
    surcharges = [{"Month": m, "Fuel surcharge (%)": round(rng.uniform(6, 14), 1)} for m in MONTHS]

    wb = Workbook()
    ws = wb.active
    ws.title = "Lane Rates"
    ws.append(list(lanes[0].keys()))
    for row in lanes:
        ws.append(list(row.values()))
    ws2 = wb.create_sheet("Fuel Surcharge")
    ws2.append(["Month", "Fuel surcharge (%)"])
    for row in surcharges:
        ws2.append(list(row.values()))
    wb.save(out / "Northwind_Rate_Card_2026.xlsx")

    lane37 = lanes[36]
    top = max(lanes, key=lambda r: r["Rate per pallet (EUR)"])
    sea = sum(1 for r in lanes if r["Mode"] == "Sea")
    pick = next(r for r in lanes[10:] if sum(1 for x in lanes if x["Origin"] == r["Origin"] and x["Destination"] == r["Destination"]) == 1)
    sep = surcharges[8]
    return [
        {"id": "xlsx-lookup", "type": "xlsx_lookup", "q": "What is the rate per pallet on lane L-037?",
         "facts": [[fmt_eur(lane37["Rate per pallet (EUR)"]), str(lane37["Rate per pallet (EUR)"])]]},
        {"id": "xlsx-lookup-2", "type": "xlsx_lookup",
         "q": f"How many transit days does the {pick['Origin']} to {pick['Destination']} lane take, and by which mode?",
         "facts": [[str(pick["Transit days"])], [pick["Mode"]]]},
        {"id": "xlsx-max", "type": "xlsx_aggregate", "q": "Which lane has the highest rate per pallet, and what is it?",
         "facts": [[top["Lane ID"]], [fmt_eur(top["Rate per pallet (EUR)"]), str(top["Rate per pallet (EUR)"])]]},
        {"id": "xlsx-count", "type": "xlsx_aggregate", "q": "How many lanes in the rate card go by sea?",
         "facts": [[str(sea)]]},
        {"id": "xlsx-sheet2", "type": "xlsx_second_sheet", "q": "What is the fuel surcharge in September?",
         "facts": [[f"{sep['Fuel surcharge (%)']}%", f"{sep['Fuel surcharge (%)']} %", f"{sep['Fuel surcharge (%)']} percent"]]},
    ]


def make_orders(out: Path, rng: random.Random) -> list[dict]:
    orders = []
    for i in range(120):
        status = rng.choices(["Delivered", "Delayed", "In transit"], weights=[7, 2, 1])[0]
        orders.append(
            {
                "Order ID": f"ORD-{5001 + i}",
                "Customer": rng.choice(CUSTOMERS),
                "Order date": f"2026-{rng.randint(7, 9):02d}-{rng.randint(1, 28):02d}",
                "Weight (kg)": rng.randint(120, 980),
                "Status": status,
            }
        )
    with open(out / "Northwind_Orders_Q3_2026.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(orders[0].keys()))
        w.writeheader()
        w.writerows(orders)

    o88 = orders[87]
    delayed = sum(1 for o in orders if o["Status"] == "Delayed")
    alpine = sum(o["Weight (kg)"] for o in orders if o["Customer"] == "Alpine Foods")
    heaviest = max(orders, key=lambda o: o["Weight (kg)"])
    return [
        {"id": "csv-lookup", "type": "csv_lookup", "q": "What is the status and weight of order ORD-5088?",
         "facts": [[o88["Status"]], [str(o88["Weight (kg)"])]]},
        {"id": "csv-count", "type": "csv_aggregate", "q": "How many orders in Q3 were delayed?", "facts": [[str(delayed)]]},
        {"id": "csv-sum", "type": "csv_aggregate", "q": "What is the total weight of all Alpine Foods orders?",
         "facts": [[f"{alpine:,}", str(alpine)]]},
        {"id": "csv-max", "type": "csv_aggregate", "q": "Which order is the heaviest, and who is the customer?",
         "facts": [[heaviest["Order ID"]], [heaviest["Customer"]]]},
    ]


# ------------------------------------------------------------ Chinese handbook ---


def cjk(run) -> None:
    run.font.name = CJK_FONT
    run._element.rPr.rFonts.set(qn("w:eastAsia"), CJK_FONT)


def para(doc: Document, text: str, size: int = 11, bold: bool = False) -> None:
    p = doc.add_paragraph()
    r = p.add_run(text)
    r.font.size = Pt(size)
    r.bold = bold
    cjk(r)


def heading(doc: Document, text: str, level: int) -> None:
    h = doc.add_heading(level=level)
    cjk(h.add_run(text))


def make_chart(path: Path) -> None:
    data = [("黃竹坑", 320), ("沙田", 275), ("將軍澳", 198), ("荃灣", 150)]
    W, H = 900, 520
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    title = ImageFont.truetype(CJK_FONT_FILE, 30)
    label = ImageFont.truetype(CJK_FONT_FILE, 24)
    d.text((W // 2, 30), "2025年各分校學生人數", font=title, fill="black", anchor="mm")
    base, left, bw, gap = H - 80, 110, 130, 60
    d.line((left - 20, base, W - 40, base), fill="black", width=2)
    for i, (name, n) in enumerate(data):
        x = left + i * (bw + gap)
        top = base - n
        d.rectangle((x, top, x + bw, base), fill=(43, 108, 176))
        d.text((x + bw // 2, top - 18), str(n), font=label, fill="black", anchor="mm")
        d.text((x + bw // 2, base + 28), name, font=label, fill="black", anchor="mm")
    img.save(path)


def make_chinese_pdf(out: Path) -> list[dict]:
    chart = out / "zh_chart.png"
    make_chart(chart)
    doc = Document()
    heading(doc, "海港兒童游泳學院 2026 課程手冊", 0)

    heading(doc, "一、學院簡介", 1)
    para(doc, "海港兒童游泳學院於2015年成立，專為3至16歲兒童及青少年提供游泳訓練。總校位於香港仔黃竹坑道88號海濱中心地下，另設沙田、將軍澳及荃灣三間分校。")
    para(doc, "學院的使命是讓每一位小朋友都能安全、自信地享受游泳。我們重視水上安全教育，每期課程均包括自救技巧訓練。")

    heading(doc, "二、課程與收費", 1)
    para(doc, "以下為2026年各課程的收費（港幣）。所有課程均以一期計算，學費須於開課前繳付。")
    rows = [
        ("課程", "年齡", "每堂時間", "每期堂數", "每期學費"),
        ("幼兒水中適應班", "3至5歲", "45分鐘", "10堂", "HK$2,400"),
        ("初級游泳班", "6至8歲", "60分鐘", "10堂", "HK$2,800"),
        ("中級游泳班", "8至12歲", "60分鐘", "12堂", "HK$3,360"),
        ("競賽預備班", "10至16歲", "90分鐘", "12堂", "HK$4,680"),
    ]
    t = doc.add_table(rows=0, cols=5)
    t.style = "Table Grid"
    for row in rows:
        cells = t.add_row().cells
        for c, v in zip(cells, row):
            c.text = ""
            cjk(c.paragraphs[0].add_run(v))
    para(doc, "另設私人一對一課程，適合所有年齡，每堂45分鐘，單堂收費HK$650。")

    heading(doc, "三、學生人數", 1)
    para(doc, "下圖顯示2025年各分校的學生人數。")
    doc.add_picture(str(chart), width=Inches(5.8))
    para(doc, "圖一：2025年各分校學生人數", size=9)

    heading(doc, "四、上課政策", 1)
    heading(doc, "4.1 惡劣天氣安排", 2)
    para(doc, "如天文台於上課前兩小時內懸掛八號或以上颱風信號，或黑色暴雨警告生效，當日課堂將會取消。取消的課堂會安排補堂，補堂須於30日內完成。")
    heading(doc, "4.2 退款及轉讓", 2)
    para(doc, "開課前7日或以前取消報名，可獲全數退款。開課後不設退款，但未使用的堂數可轉讓給其他學員。")
    heading(doc, "4.3 兄弟姊妹優惠", 2)
    para(doc, "同一家庭第二位或以上報讀的兄弟姊妹，可獲每期學費8%折扣。")

    heading(doc, "五、教練團隊", 1)
    for _ in range(6):
        para(doc, "我們的教練團隊經驗豐富，熟悉兒童發展需要，並定期參加培訓，確保教學質素與安全標準。家長可隨時向前台查詢教練安排。")
    heading(doc, "5.1 教練資格及師生比例", 2)
    para(doc, "所有教練均持有香港拯溺總會救生章及游泳教練證書。初級游泳班的教練與學生比例為1比6，競賽預備班為1比8。")

    docx_path = out / "zh_handbook.docx"
    doc.save(docx_path)
    subprocess.run([SOFFICE, "--headless", "--convert-to", "pdf", "--outdir", str(out), str(docx_path)], check=True,
                   capture_output=True)
    (out / "zh_handbook.pdf").replace(out / "海港兒童游泳學院_2026課程手冊.pdf")

    return [
        {"id": "zh-address", "type": "zh_text", "q": "學院總校在哪裡？", "facts": [["黃竹坑道88號", "黃竹坑道 88號", "88 Wong Chuk Hang"]]},
        {"id": "zh-fee", "type": "zh_table", "q": "競賽預備班每期學費幾多錢？", "facts": [["4,680", "4680"]]},
        {"id": "zh-fee-en", "type": "zh_cross_language", "q": "How much does the beginner swimming class for 6 to 8 year olds cost per term?",
         "facts": [["2,800", "2800"]]},
        {"id": "zh-rank", "type": "zh_table", "q": "哪一個課程每期學費最高？", "facts": [["競賽預備班", "競賽"], ["4,680", "4680"]]},
        {"id": "zh-typhoon", "type": "zh_text", "q": "八號風球會唔會上堂？", "facts": [["取消", "cancel"], ["30"]]},
        {"id": "zh-refund-en", "type": "zh_cross_language", "q": "Can I get a refund after the course has started?",
         "facts": [["transfer", "轉讓"]]},
        {"id": "zh-chart", "type": "zh_chart", "q": "2025年沙田分校有多少學生？", "facts": [["275"]]},
        {"id": "zh-ratio", "type": "zh_text_deep", "q": "初級游泳班的教練與學生比例是多少？", "facts": [["1比6", "1:6", "1 比 6", "1 to 6"]]},
        {"id": "zh-sibling-en", "type": "zh_cross_language", "q": "Is there a sibling discount?", "facts": [["8%", "8 %", "百分之八"]]},
        {"id": "zh-abstain", "type": "abstain", "q": "你們有提供網球課程嗎？", "facts": [], "must_not": ["網球課程收費"]},
    ]


def main() -> None:
    out = Path(sys.argv[1] if len(sys.argv) > 1 else HERE / "out_extra")
    out.mkdir(parents=True, exist_ok=True)
    rng = random.Random(20261223)
    questions = make_rate_card(out, rng) + make_orders(out, rng) + make_chinese_pdf(out)
    (HERE / "questions_extra.json").write_text(json.dumps(questions, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote 3 files to {out} and {len(questions)} questions to questions_extra.json")


if __name__ == "__main__":
    main()
