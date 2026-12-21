"""
Builds the test documents for the per-content-type RAG evaluation.

Two long documents for a fictional company (Northwind Freight), with known
facts placed in every kind of content an uploaded file can hold:
  - body text, including facts buried 25+ pages in
  - tables: simple, a 90-row table that runs over several pages, merged cells
  - charts drawn as images: labelled bar, unlabelled bar, line, pie
  - diagrams as images: org chart, flowchart
  - a "scanned" page: typed memo rendered as a slightly rotated, noisy image

  Northwind_Freight_Operations_Report_2026.pdf  (Word -> PDF via LibreOffice)
  Northwind_Employee_Handbook_2026.docx

Usage: python make_docs.py <out_dir>
Charts are drawn with Pillow so no plotting library is needed.
"""
from __future__ import annotations

import math
import random
import shutil
import subprocess
import sys
from pathlib import Path

from docx import Document
from docx.enum.text import WD_BREAK
from docx.shared import Inches, Pt
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "out").resolve()
ASSETS = OUT / "assets"
random.seed(7)


def font(size: int, bold: bool = False):
    for name in (["arialbd.ttf", "Arial Bold.ttf"] if bold else ["arial.ttf", "Arial.ttf"]):
        for root in ("C:/Windows/Fonts", "/usr/share/fonts/truetype/msttcorefonts", "/Library/Fonts"):
            p = Path(root) / name
            if p.exists():
                return ImageFont.truetype(str(p), size)
    return ImageFont.load_default()


def centered(draw, xy, text, f, fill="black"):
    x, y = xy
    w = draw.textlength(text, font=f)
    draw.text((x - w / 2, y), text, font=f, fill=fill)


# ---------------------------------------------------------------- charts ---

def bar_chart(path, title, labels, values, ylabel, show_values, ymin=0, ymax=None, unit=""):
    W, H, L, R, T, B = 1200, 750, 120, 40, 90, 110
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    centered(d, (W / 2, 25), title, font(34, True))
    ymax = ymax or max(values) * 1.15
    plot_h = H - T - B
    # grid + axis labels every 10% of range
    steps = 5
    for i in range(steps + 1):
        v = ymin + (ymax - ymin) * i / steps
        y = H - B - plot_h * i / steps
        d.line([(L, y), (W - R, y)], fill="#dddddd", width=1)
        d.text((L - 75, y - 12), f"{v:.0f}{unit}", font=font(22), fill="#333333")
    d.line([(L, T), (L, H - B)], fill="black", width=2)
    d.line([(L, H - B), (W - R, H - B)], fill="black", width=2)
    d.text((15, T - 45), ylabel, font=font(22), fill="#333333")
    n = len(values)
    slot = (W - L - R) / n
    for i, (lab, v) in enumerate(zip(labels, values)):
        x0 = L + slot * i + slot * 0.2
        x1 = L + slot * (i + 1) - slot * 0.2
        y = H - B - plot_h * (v - ymin) / (ymax - ymin)
        d.rectangle([x0, y, x1, H - B], fill="#2f6db5")
        centered(d, ((x0 + x1) / 2, H - B + 12), lab, font(24))
        if show_values:
            centered(d, ((x0 + x1) / 2, y - 34), f"{v:g}{unit}", font(24, True))
    img.save(path)


def line_chart(path, title, labels, values, ylabel, ymin, ymax, unit=""):
    W, H, L, R, T, B = 1200, 750, 130, 40, 90, 110
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    centered(d, (W / 2, 25), title, font(34, True))
    plot_h = H - T - B
    for i in range(6):
        v = ymin + (ymax - ymin) * i / 5
        y = H - B - plot_h * i / 5
        d.line([(L, y), (W - R, y)], fill="#dddddd")
        d.text((L - 95, y - 12), f"{v:.2f}{unit}", font=font(22), fill="#333333")
    d.line([(L, T), (L, H - B)], fill="black", width=2)
    d.line([(L, H - B), (W - R, H - B)], fill="black", width=2)
    d.text((15, T - 45), ylabel, font=font(22), fill="#333333")
    slot = (W - L - R) / (len(values) - 1)
    pts = []
    for i, (lab, v) in enumerate(zip(labels, values)):
        x = L + slot * i
        y = H - B - plot_h * (v - ymin) / (ymax - ymin)
        pts.append((x, y))
        centered(d, (x, H - B + 12), lab, font(22))
    d.line(pts, fill="#c0392b", width=4)
    for x, y in pts:
        d.ellipse([x - 7, y - 7, x + 7, y + 7], fill="#c0392b")
    img.save(path)


def pie_chart(path, title, parts):
    W, H = 1200, 750
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    centered(d, (W / 2, 25), title, font(34, True))
    colors = ["#2f6db5", "#e67e22", "#27ae60", "#8e44ad", "#c0392b"]
    box = [120, 110, 720, 710]
    start = -90.0
    cx, cy, r = 420, 410, 300
    for i, (lab, pct) in enumerate(parts):
        end = start + 360 * pct / 100
        d.pieslice(box, start, end, fill=colors[i % len(colors)], outline="white", width=3)
        mid = math.radians((start + end) / 2)
        tx, ty = cx + r * 0.62 * math.cos(mid), cy + r * 0.62 * math.sin(mid)
        centered(d, (tx, ty - 14), f"{pct}%", font(28, True), fill="white")
        start = end
    for i, (lab, pct) in enumerate(parts):
        y = 250 + i * 70
        d.rectangle([800, y, 840, y + 40], fill=colors[i % len(colors)])
        d.text((860, y + 5), lab, font=font(28), fill="black")
    img.save(path)


def org_chart(path, title, boxes, edges):
    """boxes: {key: (x, y, line1, line2)}; edges: [(parent, child)]."""
    W, H = 1400, 820
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    centered(d, (W / 2, 20), title, font(34, True))
    bw, bh = 300, 96
    for p, c in edges:
        px, py = boxes[p][0], boxes[p][1]
        cx, cy = boxes[c][0], boxes[c][1]
        mid = (py + bh + cy) / 2
        d.line([(px, py + bh), (px, mid), (cx, mid), (cx, cy)], fill="black", width=3)
    for key, (x, y, l1, l2) in boxes.items():
        d.rounded_rectangle([x - bw / 2, y, x + bw / 2, y + bh], radius=12, fill="#eaf1fb", outline="#2f6db5", width=3)
        centered(d, (x, y + 14), l1, font(26, True))
        centered(d, (x, y + 52), l2, font(24))
    img.save(path)


def flowchart(path, title, steps):
    W, H = 1500, 560
    img = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(img)
    centered(d, (W / 2, 20), title, font(34, True))
    n = len(steps)
    bw, bh, gap = 240, 170, (W - 60 - len(steps) * 240) / (len(steps) - 1)
    for i, (l1, l2) in enumerate(steps):
        x = 30 + i * (bw + gap)
        d.rounded_rectangle([x, 180, x + bw, 180 + bh], radius=16, fill="#fdf2e9", outline="#e67e22", width=3)
        centered(d, (x + bw / 2, 205), f"{i + 1}. {l1}", font(24, True))
        for j, line in enumerate(l2.split("\n")):
            centered(d, (x + bw / 2, 250 + j * 30), line, font(22))
        if i < n - 1:
            ax = x + bw + 6
            d.line([(ax, 265), (ax + gap - 12, 265)], fill="black", width=4)
            d.polygon([(ax + gap - 12, 255), (ax + gap - 2, 265), (ax + gap - 12, 275)], fill="black")
    img.save(path)


def scanned_page(path, lines):
    W, H = 1700, 2200
    img = Image.new("RGB", (W, H), "#f7f4ec")
    d = ImageDraw.Draw(img)
    y = 160
    for line in lines:
        f = font(46, True) if line.startswith("#") else font(38)
        d.text((150, y), line.lstrip("# "), font=f, fill="#222222")
        y += 78 if line else 40
    img = img.rotate(1.3, expand=False, fillcolor="#f7f4ec")
    noise = Image.effect_noise((W, H), 18).convert("RGB")
    img = Image.blend(img, noise, 0.08).filter(ImageFilter.GaussianBlur(0.8))
    img.save(path, quality=70)


# ------------------------------------------------------------ doc helpers ---

def add_table(doc, header, rows, style="Light Grid Accent 1"):
    t = doc.add_table(rows=1, cols=len(header))
    try:
        t.style = style
    except Exception:
        t.style = "Table Grid"
    for i, h in enumerate(header):
        t.rows[0].cells[i].text = h
    for row in rows:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = str(v)
    return t


def figure(doc, path, caption):
    doc.add_picture(str(path), width=Inches(6.3))
    p = doc.add_paragraph(caption)
    p.runs[0].italic = True


def page_break(doc):
    doc.add_paragraph().add_run().add_break(WD_BREAK.PAGE)


REGIONS = ["Benelux", "Nordics", "Iberia", "Central Europe", "Baltics", "Alpine", "Balkans", "British Isles"]
TOPICS = [
    ("customer service", "ticket backlog", "first-response time"),
    ("yard management", "trailer dwell time", "gate throughput"),
    ("route planning", "empty-mile ratio", "stop density"),
    ("maintenance", "unplanned downtime", "parts availability"),
    ("sustainability", "CO2 per tonne-km", "idle reduction"),
    ("procurement", "carrier spot share", "contract renewal rate"),
]


def filler_section(doc, number, title, fact=None):
    """Plausible operational prose; one planted fact when given."""
    doc.add_heading(f"{number} {title}", level=1)
    for k in range(7):
        topic, m1, m2 = random.choice(TOPICS)
        region = random.choice(REGIONS)
        a, b = random.randint(3, 19), random.randint(52, 97)
        doc.add_paragraph(
            f"In {region}, the {topic} team reviewed {m1} against the 2025 baseline and recorded a "
            f"{a}% change over the year. Teams compared site-level dashboards each month, agreed corrective "
            f"actions with depot managers, and tracked {m2}, which closed the year at {b} on the internal index. "
            f"Lessons from the review were shared at the quarterly operations forum and folded into the "
            f"standard operating procedures for {random.choice(REGIONS)} and {random.choice(REGIONS)}."
        )
        if fact and k == 3:
            doc.add_paragraph(fact)


# ------------------------------------------------------------- documents ---

def operations_report(path_docx: Path):
    doc = Document()
    doc.styles["Normal"].font.size = Pt(11)
    doc.add_heading("Northwind Freight — Operations Report 2026", 0)
    doc.add_paragraph("Internal annual report covering network, tariffs, performance, fleet and procedures.")

    doc.add_heading("1 Executive Summary", level=1)
    doc.add_paragraph(
        "Northwind Freight was founded in 2009 and is headquartered in Rotterdam. The chief executive "
        "officer is Marisol Okafor. In 2026 the company moved 1.84 million pallets across 14 countries and "
        "employed 2,310 people. Total revenue for the year was €177.6 million."
    )

    doc.add_heading("2 Warehouse Network", level=1)
    add_table(
        doc,
        ["Site code", "City", "Capacity (pallets)", "Site manager", "Opened"],
        [
            ["WH-01", "Rotterdam", "42,000", "Joost van Dalen", "2009"],
            ["WH-03", "Antwerp", "27,500", "Sanne Peeters", "2012"],
            ["WH-04", "Hamburg", "31,200", "Lukas Brandt", "2014"],
            ["WH-07", "Lyon", "18,400", "Ines Varga", "2018"],
            ["WH-09", "Milan", "22,750", "Giulia Ferri", "2019"],
            ["WH-11", "Warsaw", "16,900", "Pawel Nowicki", "2021"],
            ["WH-12", "Madrid", "20,300", "Lucia Ortega", "2023"],
        ],
    )
    doc.add_paragraph("Table 2.1 Warehouse sites, capacity and managers.")

    doc.add_heading("3 Insurance Cover by Cargo Class", level=1)
    t = doc.add_table(rows=2, cols=3)
    t.style = "Table Grid"
    t.cell(0, 0).merge(t.cell(1, 0)).text = "Cargo class"
    top = t.cell(0, 1).merge(t.cell(0, 2))
    top.text = "Maximum cover per pallet"
    t.cell(1, 1).text = "Standard plan"
    t.cell(1, 2).text = "Premium plan"
    for row in [
        ["Electronics", "€1,500", "€4,000"],
        ["Furniture", "€900", "€2,200"],
        ["Pharmaceuticals", "€2,000", "€6,500"],
        ["General goods", "€600", "€1,400"],
    ]:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = v
    doc.add_paragraph("Table 3.1 Insurance cover; the header cell spans both plan columns.")

    doc.add_heading("4 Financial Performance", level=1)
    doc.add_paragraph("Quarterly revenue is shown in Figure 4.1.")
    bar_chart(ASSETS / "revenue.png", "Quarterly revenue 2026 (EUR million)", ["Q1", "Q2", "Q3", "Q4"],
              [41.2, 44.8, 39.5, 52.1], "EUR million", show_values=True, ymin=0, ymax=60)
    figure(doc, ASSETS / "revenue.png", "Figure 4.1 Quarterly revenue 2026.")
    doc.add_paragraph("On-time delivery by region is shown in Figure 4.2.")
    bar_chart(ASSETS / "ontime.png", "On-time delivery rate by region, 2026", ["North", "South", "East", "West"],
              [96, 88, 91, 84], "percent", show_values=False, ymin=80, ymax=100, unit="%")
    figure(doc, ASSETS / "ontime.png", "Figure 4.2 On-time delivery rate by region.")
    months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    line_chart(ASSETS / "diesel.png", "Average diesel price paid per litre, 2026", months,
               [1.62, 1.60, 1.66, 1.71, 1.74, 1.80, 1.88, 1.94, 1.85, 1.76, 1.70, 1.67],
               "EUR per litre", 1.50, 2.00)
    figure(doc, ASSETS / "diesel.png", "Figure 4.3 Diesel price per litre by month.")

    doc.add_heading("5 Fleet", level=1)
    pie_chart(ASSETS / "fleet.png", "Fleet composition, December 2026",
              [("Tractor units", 46), ("Rigid trucks", 31), ("Vans", 17), ("Electric trucks", 6)])
    figure(doc, ASSETS / "fleet.png", "Figure 5.1 Fleet composition.")

    doc.add_heading("6 Organisation", level=1)
    org_chart(ASSETS / "org.png", "Operations leadership",
              {
                  "coo": (700, 80, "Daniel Mbeki", "Chief Operating Officer"),
                  "wh": (300, 300, "Ines Varga", "Head of Warehousing"),
                  "tr": (700, 300, "Tomas Lindqvist", "Head of Transport"),
                  "cs": (1100, 300, "Amara Diallo", "Head of Customer Ops"),
                  "inv": (300, 560, "Felix Moreau", "Inventory Control Lead"),
                  "saf": (700, 560, "Priya Raman", "Fleet Safety Lead"),
                  "cl": (1100, 560, "Noah Fischer", "Claims Desk Lead"),
              },
              [("coo", "wh"), ("coo", "tr"), ("coo", "cs"), ("wh", "inv"), ("tr", "saf"), ("cs", "cl")])
    figure(doc, ASSETS / "org.png", "Figure 6.1 Operations leadership structure.")

    doc.add_heading("7 Damage Claims Procedure", level=1)
    flowchart(ASSETS / "claims.png", "Cargo damage claim process", [
        ("Report", "Customer reports\ndamage within\n48 hours"),
        ("Evidence", "Photos and\ndelivery note\nuploaded"),
        ("Review", "Claims desk\nreviews within\n5 business days"),
        ("Decision", "Approve or\nreject with\nreason"),
        ("Payout", "Approved claims\npaid within\n14 days"),
    ])
    figure(doc, ASSETS / "claims.png", "Figure 7.1 Damage claim process.")

    page_break(doc)
    doc.add_heading("8 Lane Tariffs", level=1)
    doc.add_paragraph("Table 8.1 lists every contracted lane with transit time and the rate per pallet.")
    rows = []
    for i in range(1, 91):
        o, de = random.sample(["Rotterdam", "Antwerp", "Hamburg", "Lyon", "Milan", "Warsaw", "Madrid", "Prague", "Vienna", "Copenhagen"], 2)
        rate = round(random.uniform(95, 260), 2)
        days = random.randint(1, 5)
        if i == 73:
            o, de, rate, days = "Warsaw", "Lyon", 212.40, 4
        if i == 18:
            o, de, rate, days = "Rotterdam", "Copenhagen", 131.75, 2
        rows.append([f"LN-{i:03d}", o, de, str(days), f"€{rate:.2f}"])
    add_table(doc, ["Lane", "Origin", "Destination", "Transit days", "Rate per pallet"], rows)

    page_break(doc)
    for n, (title, fact) in enumerate([
        ("Regional Operations Review", None),
        ("Depot Performance", None),
        ("Network Expansion", "The Gdansk cross-dock opens on 3 March 2027 with 42 dock doors and a planned staff of 85."),
        ("Customer Programmes", None),
        ("Technology Roadmap", None),
        ("Safety Performance", "The lost-time injury frequency rate fell to 1.9 per million hours worked in 2026."),
        ("Sustainability", None),
        ("Procurement", None),
        ("Training", None),
        ("Risk Register", "The highest-rated risk in the register is driver shortage, scored 20 out of 25."),
        ("Quality Audits", None),
        ("Outlook", "For 2027 the company targets revenue of €195 million and an on-time rate of 93%."),
    ], start=9):
        filler_section(doc, str(n), title, fact)

    doc.add_heading("21 Appendix — Peak Season Memo (scanned)", level=1)
    scanned_page(ASSETS / "memo.jpg", [
        "# NORTHWIND FREIGHT — INTERNAL MEMO",
        "To: All commercial and planning staff",
        "From: Pricing Office",
        "Date: 2 October 2026",
        "",
        "# Peak season surcharge",
        "A peak season surcharge of 7.5% applies to all",
        "lanes from 15 November 2026 to 10 January 2027.",
        "",
        "Bookings in this period must be confirmed at",
        "least 72 hours before collection.",
        "",
        "Questions: pricing@northwind-freight.example",
    ])
    doc.add_picture(str(ASSETS / "memo.jpg"), width=Inches(6.0))
    doc.save(path_docx)


def employee_handbook(path_docx: Path):
    doc = Document()
    doc.styles["Normal"].font.size = Pt(11)
    doc.add_heading("Northwind Freight — Employee Handbook 2026", 0)
    doc.add_heading("1 Working Hours", level=1)
    doc.add_paragraph(
        "Standard office hours are 08:30 to 17:00, Monday to Friday. Overtime is paid at 150% of the "
        "hourly rate on weekdays and 200% on Sundays and public holidays. Overtime must be approved "
        "in advance by the line manager."
    )
    doc.add_heading("2 Leave Entitlements", level=1)
    t = doc.add_table(rows=2, cols=4)
    t.style = "Table Grid"
    t.cell(0, 0).merge(t.cell(1, 0)).text = "Leave type"
    t.cell(0, 1).merge(t.cell(0, 3)).text = "Days per year by length of service"
    t.cell(1, 1).text = "Under 2 years"
    t.cell(1, 2).text = "2 to 5 years"
    t.cell(1, 3).text = "Over 5 years"
    for row in [["Annual leave", "25", "27", "30"], ["Sick leave (paid)", "10", "12", "15"], ["Study leave", "3", "5", "5"]]:
        cells = t.add_row().cells
        for i, v in enumerate(row):
            cells[i].text = v
    doc.add_paragraph("Table 2.1 Leave entitlements.")
    doc.add_heading("3 Workforce", level=1)
    pie_chart(ASSETS / "workforce.png", "Workforce by function, 2026",
              [("Drivers", 52), ("Warehouse", 28), ("Office & IT", 14), ("Management", 6)])
    figure(doc, ASSETS / "workforce.png", "Figure 3.1 Workforce by function.")
    bar_chart(ASSETS / "training.png", "Average training hours per employee", ["2023", "2024", "2025", "2026"],
              [14, 18, 22, 27], "hours", show_values=False, ymin=0, ymax=30)
    figure(doc, ASSETS / "training.png", "Figure 3.2 Average training hours per employee.")
    for n, (title, fact) in enumerate([
        ("Conduct", None),
        ("Health and Safety", None),
        ("Family Leave", "Parental leave is 20 weeks at full pay for the primary carer and 6 weeks for the second parent."),
        ("Expenses", "Meal allowance on overnight trips is €38 per day; receipts are required above €15."),
        ("Performance Reviews", None),
        ("Remote Work", "Office staff may work remotely up to 2 days per week with manager approval."),
    ], start=4):
        filler_section(doc, str(n), title, fact)
    doc.add_heading("10 Appendix — Signed Policy Notice (scanned)", level=1)
    scanned_page(ASSETS / "notice.jpg", [
        "# POLICY NOTICE 2026-14",
        "Subject: Night shift allowance",
        "",
        "From 1 July 2026 the night shift allowance",
        "for warehouse staff rises to €4.20 per hour",
        "for hours worked between 22:00 and 06:00.",
        "",
        "Signed: HR Director, Elena Kovac",
    ])
    doc.add_picture(str(ASSETS / "notice.jpg"), width=Inches(6.0))
    doc.save(path_docx)


def soffice() -> str:
    for p in [r"C:\Program Files\LibreOffice\program\soffice.exe", "soffice"]:
        if Path(p).exists() or shutil.which(p):
            return p
    raise SystemExit("LibreOffice not found")


def main():
    ASSETS.mkdir(parents=True, exist_ok=True)
    report_docx = OUT / "Northwind_Freight_Operations_Report_2026.docx"
    operations_report(report_docx)
    subprocess.run([soffice(), "--headless", "--convert-to", "pdf", "--outdir", str(OUT), str(report_docx)],
                   check=True, capture_output=True, timeout=300)
    report_docx.unlink()
    employee_handbook(OUT / "Northwind_Employee_Handbook_2026.docx")
    for p in sorted(OUT.glob("Northwind_*")):
        print(p.name, p.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    main()
