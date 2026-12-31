"""Sample files made by OTHER programs (XlsxWriter, openpyxl, python-docx, python-pptx, LibreOffice) for the
open / change / save / reopen / compare tests. Run by hand; the results are committed in fixtures/foreign.
Needs: python3 with xlsxwriter, openpyxl, python-docx, python-pptx, and LibreOffice."""
import datetime, io, re, struct, subprocess, tempfile, zipfile, zlib
from pathlib import Path

import docx, pptx, xlsxwriter
from docx.shared import Inches, RGBColor
from docx.oxml import parse_xml

OUT = Path(__file__).resolve().parent / "fixtures" / "foreign"
OUT.mkdir(parents=True, exist_ok=True)
TAMIL, ARABIC, HINDI = "வரவு செலவுத் திட்டம்", "ميزانية الشركة", "बजट योजना"


def png(width=8, height=8, rgb=(30, 120, 220)):
  chunk = lambda kind, data: struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
  rows = b"".join(b"\0" + bytes(rgb) * width for _ in range(height))
  return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def rewrite(path, changes):
  source = zipfile.ZipFile(path).read
  names = zipfile.ZipFile(path).namelist()
  parts = {name: source(name) for name in names}
  for name, change in changes.items():
    parts[name] = change(parts[name].decode("utf8")).encode("utf8")
  with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as out:
    for name in names:
      out.writestr(name, parts[name])


# A workbook with nearly everything a saved copy must keep: formats, dates, chart, comment, validation,
# conditional format, merge, defined name, hidden sheet, freeze panes, print setup and formulas across sheets.
book = xlsxwriter.Workbook(str(OUT / "budget-rich.xlsx"))
bold = book.add_format({"bold": True, "bg_color": "#DDEBF7", "border": 1})
money = book.add_format({"num_format": "$#,##0.00"})
date = book.add_format({"num_format": "yyyy-mm-dd"})
percent = book.add_format({"num_format": "0.0%", "italic": True, "font_color": "#C00000"})
sheet = book.add_worksheet("Budget")
sheet.write_row("A1", ["Item", "Quantity", "Price", "Total", "Due", "Share"], bold)
rows = [("Paper & ink", 10, 2.5, datetime.date(2026, 1, 5)), (TAMIL, 3, 199.99, datetime.date(2026, 2, 28)), (ARABIC, 1, 1200, datetime.date(2026, 12, 31)), ("007", 4, 0.1, datetime.date(1999, 12, 31))]
for i, (name, qty, price, due) in enumerate(rows, 1):
  sheet.write_string(i, 0, name)
  sheet.write_number(i, 1, qty)
  sheet.write_number(i, 2, price, money)
  sheet.write_formula(i, 3, f"=B{i+1}*C{i+1}", money, qty * price)
  sheet.write_datetime(i, 4, due, date)
  sheet.write_formula(i, 5, f"=D{i+1}/D$6", percent, qty * price / 1825.37)
sheet.write("A6", "Total", bold)
sheet.write_formula("D6", "=SUM(D2:D5)", money, 1825.37)
sheet.write_boolean("A8", True)
sheet.merge_range("A10:C10", "Merged  note, two  spaces", bold)
sheet.write_comment("B2", "Checked with the supplier")
sheet.data_validation("B2:B5", {"validate": "integer", "criteria": ">=", "value": 0})
sheet.conditional_format("D2:D5", {"type": "data_bar"})
sheet.freeze_panes(1, 0)
sheet.set_column("A:A", 28)
sheet.set_landscape()
chart = book.add_chart({"type": "column"})
chart.add_series({"categories": "=Budget!$A$2:$A$5", "values": "=Budget!$D$2:$D$5"})
sheet.insert_chart("H2", chart)
other = book.add_worksheet(HINDI)
other.write_formula("A1", "=Budget!D6*2", None, 3650.74)
other.write_url("A2", "https://example.org/report")
hidden = book.add_worksheet("Rates")
hidden.write("A1", 1.18)
hidden.hide()
book.define_name("TaxRate", "=Rates!$A$1")
book.close()

# Shared and array formulas as Excel itself writes them (no library does), and one inline string.
book = xlsxwriter.Workbook(str(OUT / "shared-formulas.xlsx"))
sheet = book.add_worksheet("Data")
for i in range(4):
  sheet.write_number(i, 0, i + 1)
  sheet.write_formula(i, 1, f"=A{i+1}*2", None, (i + 1) * 2)
sheet.write_array_formula("D1:D2", "{=A1:A2*10}", None, 10)
sheet.write_number("D2", 20)
sheet.write_string("F1", "inline")
book.close()


def share(xml):
  xml = xml.replace("<f>A1*2</f>", '<f t="shared" ref="B1:B4" si="0">A1*2</f>')
  xml = re.sub(r"<f>A[234]\*2</f>", '<f t="shared" si="0"/>', xml)
  return re.sub(r'<c r="F1" t="s"><v>\d+</v></c>', '<c r="F1" t="inlineStr"><is><t xml:space="preserve"> inline </t></is></c>', xml)


rewrite(OUT / "shared-formulas.xlsx", {"xl/worksheets/sheet1.xml": share})

# A plain workbook with no formulas or special parts.
book = xlsxwriter.Workbook(str(OUT / "plain-list.xlsx"))
sheet = book.add_worksheet("List")
for i, word in enumerate(["Apples", "Pears", TAMIL, "=not a formula"]):
  sheet.write_string(i, 0, word)
  sheet.write_number(i, 1, i * 1.5)
book.close()

# Everything that points at cells, for adding, deleting and moving rows and columns.
book = xlsxwriter.Workbook(str(OUT / "pointing.xlsx"))
sales, notes, table = book.add_worksheet("Sales"), book.add_worksheet("Year's notes"), book.add_worksheet("Table")
red = book.add_format({"bg_color": "#FFC7CE"})
NOTES = "'Year''s notes'"
sales.write_row("A1", ["Month", "Income", "Costs", "Left", "Share", "Row"])
for i in range(8):
  r = i + 2
  sales.write(i + 1, 0, f"Month {i + 1}")
  sales.write(i + 1, 1, 100 * (i + 1))
  sales.write(i + 1, 2, 30 * (i + 1))
  sales.write_formula(i + 1, 3, f"=B{r}-C{r}", None, 70 * (i + 1))
  sales.write_formula(i + 1, 4, f"=D{r}/D$10", None, (i + 1) / 36)
  sales.write_formula(i + 1, 5, "=ROW()", None, r)
sales.write("A10", "Total")
for column, value in (("B", 3600), ("C", 1080), ("D", 2520)):
  sales.write_formula(f"{column}10", f"=SUM({column}2:{column}9)", None, value)
sales.write_formula("H1", "=SUM(B:B)+SUM($2:$2)", None, 9202.027777777777)
sales.write_formula("H2", "=$B$5+B$5+$B5+B5", None, 1600)
sales.write_formula("H3", '=VLOOKUP("Month 4",$A$2:$D$9,4,FALSE)&" A5"', None, "280 A5")
sales.write_formula("H4", "=SUM(Income)*Rate", None, 720)
sales.write_array_formula("J2:J4", "{=B2:B4*2}", None, 200)
sales.write_number("J3", 400)
sales.write_number("J4", 600)
sales.merge_range("A12:C13", "Merged")
sales.conditional_format("B2:D9", {"type": "formula", "criteria": "=$B2>B$10/9", "format": red})
sales.conditional_format("C2:C9", {"type": "cell", "criteria": ">", "value": "=$B$5", "format": red})
sales.conditional_format("D2:D9", {"type": "data_bar", "data_bar_2010": True, "min_type": "formula", "min_value": "=$C$2", "max_type": "formula", "max_value": "=$B$9"})
sales.data_validation("A2:A9", {"validate": "list", "source": f"={NOTES}!$A$2:$A$6"})
sales.data_validation("C2:C9", {"validate": "custom", "value": "=C2<B2"})
sales.write_comment("B5", "About May")
sales.write_comment("C8", "About August")
sales.write_url("A11", f"internal:{NOTES}!A5", string="See the notes")
sales.write_url("A6", "https://example.org/may", string="Month 5")
sales.add_sparkline("G5", {"range": "Sales!B5:D5"})
sales.add_sparkline("G8", {"range": "Sales!B8:D8"})
sales.set_h_pagebreaks([5, 9])
sales.set_row(6, 30)
sales.set_column("B:D", 14)
sales.print_area("A1:F10")
sales.repeat_rows(0)
notes.write_column("A1", ["Months", "Month 1", "Month 4", "Month 5", "Month 8", "Other"])
notes.write_formula("B1", "=Sales!D10+Sales!$B$5+SUM(Sales!B4:B6)", None, 4120)
notes.write_formula("B2", "=SUM(Sales!B2:B9)-Sales!B10", None, 0)
notes.write_formula("B3", "=A3&Sales!A5", None, "Month 4Month 4")
notes.conditional_format("A2:A6", {"type": "formula", "criteria": "=COUNTIF(Sales!$A$2:$A$9,A2)>0", "format": red})
notes.write_url("C1", "internal:Sales!B8", string="To August")
chart = book.add_chart({"type": "line"})
chart.add_series({"name": "=Sales!$B$1", "categories": "=Sales!$A$2:$A$9", "values": "=Sales!$B$2:$B$9"})
chart.add_series({"name": "=Sales!$A$5", "values": "=Sales!$B$5:$D$5"})
notes.insert_chart("E2", chart)
second = book.add_chart({"type": "column"})
second.add_series({"values": "=Sales!$D$2:$D$9"})
sales.insert_chart("L4", second)
table.add_table("B2:D7", {"name": "Orders", "total_row": True, "data": [["a", 1, 2], ["b", 3, 4], ["c", 5, 6], ["d", 7, 8]],
  "columns": [{"header": "Item", "total_string": "Total"}, {"header": "One", "total_function": "sum"}, {"header": "Sum", "formula": "=[@One]+Sales!$B$5"}]})
table.write_formula("F1", "=SUM(Orders[One])", None, 16)
table.write_formula("F2", "=C4+C6", None, 10)
book.define_name("Income", "=Sales!$B$2:$B$9")
book.define_name("Rate", "=Sales!$C$2/150")
book.define_name("Table!Corner", "=Table!$B$2")
book.close()

# Formulas the calculation engine does not know by itself: formatted tables, newer functions, another workbook.
book = xlsxwriter.Workbook(str(OUT / "references.xlsx"))
data, use = book.add_worksheet("Year's data"), book.add_worksheet("Use")
data.add_table("B3:F7", {"name": "Orders", "total_row": True, "data": [["a", 1, 10, None, 5], ["b", 2, 20, None, 6], ["c", 3, 30, None, 7]],
  "columns": [{"header": "Item", "total_string": "Total"}, {"header": "Count"}, {"header": "Price (each)"},
    {"header": "Sum", "formula": "=Orders[[#This Row],[Count]]*Orders[[#This Row],[Price (each)]]", "total_function": "sum"}, {"header": "Tax [%] #1"}]})
for i, value in enumerate((10, 40, 90)):
  data.write_formula(f"E{i + 4}", "=Orders[[#This Row],[Count]]*Orders[[#This Row],[Price (each)]]", None, value)
data.write_formula("E7", "=SUBTOTAL(109,[Sum])", None, 140)
data.add_table("H3:I5", {"name": "Bare", "header_row": False, "data": [[1, 2], [3, 4], [5, 6]]})
for row, (formula, value) in enumerate([
  ("=SUM(Orders[Sum])", 140), ("=SUM(orders[count])", 6), ("=SUM(Orders[[Count]:[Price (each)]])", 66), ("=ROWS(Orders)", 3), ("=ROWS(Orders[#All])", 5), ("=ROWS(Orders[])", 3),
  ("=Orders[[#Totals],[Sum]]+1", 141), ('=Orders[[#Headers],[Item]]&"!"', "Item!"), ("=ROWS(Orders[[#Headers],[#Data],[Count]])", 4), ("=SUM(Orders[Tax '[%'] '#1])", 18),
  ("=SUM(Bare)", 21), ('=SUMIF(Orders[Item],"b",Orders[Sum])', 40), ('=_xlfn.XLOOKUP("c",Orders[Item],Orders[Sum])', 90), ("=_xlfn.STDEV.S(Orders[Count])", 1), ('=_xlfn.IFS(Orders[[#Totals],[Sum]]>100,"much",TRUE,"little")', "much"),
  ('="Orders[Sum] "&_xlfn.CONCAT("a","b")', "Orders[Sum] ab"), ("=AllSums*2", 280), ("=SUM('[1]Other'!$A$1:$A$3)+A1", 555), ('=CUBEVALUE("Sales","[Year].[2026]")', 777), ("=A18*2", 1110), ("=A20+A1", 1250), ("=INDEX(Orders,2,1)", "b"),
]):
  use.write_formula(row, 0, formula, None, value)
use.write_row("C1", [1, 2])
book.define_name("AllSums", "=SUM(Orders[Sum])")
book.close()

# A Word document with styles, lists, table, picture, header/footer, link, and parts an editor may not know.
doc = docx.Document()
doc.sections[0].header.paragraphs[0].text = "Header stays"
doc.sections[0].footer.paragraphs[0].text = "Footer stays"
doc.add_heading("Annual report", 1)
p = doc.add_paragraph("Plain, ")
p.add_run("bold").bold = True
p.add_run(" and ")
p.add_run("italic").italic = True
r = p.add_run(" red text")
r.font.color.rgb = RGBColor(0xC0, 0, 0)
doc.add_paragraph(TAMIL)
doc.add_paragraph(ARABIC)
doc.add_paragraph("First point", style="List Bullet")
doc.add_paragraph("Second point", style="List Bullet")
table = doc.add_table(rows=2, cols=2, style="Table Grid")
for n, cell in enumerate(c for row in table.rows for c in row.cells):
  cell.text = f"Cell {n+1}"
doc.add_picture(io.BytesIO(png()), width=Inches(1))
doc.add_paragraph("Last line of the report.")
doc.save(OUT / "report-rich.docx")

W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
doc = docx.Document()
doc.add_paragraph("Before the equation.")
doc.element.body.insert(1, parse_xml(f'<w:p {W} {M}><m:oMathPara><m:oMath><m:r><m:t>E=m</m:t></m:r><m:sSup><m:e><m:r><m:t>c</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath></m:oMathPara></w:p>'))
doc.element.body.insert(2, parse_xml(f'<w:sdt {W}><w:sdtPr><w:alias w:val="Client"/><w:text/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Form field</w:t></w:r></w:p></w:sdtContent></w:sdt>'))
doc.element.body.insert(3, parse_xml(f'<w:p {W}><w:r><w:t xml:space="preserve">Signed </w:t></w:r><w:ins w:id="5" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t>today</w:t></w:r></w:ins><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> DATE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>5 Jan</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'))
doc.add_paragraph("After the equation.")
doc.save(OUT / "report-special.docx")

deck = pptx.Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = "Quarterly plan"
deck.save(OUT / "slides.pptx")

(OUT / "semicolon-cp1252.csv").write_bytes("Name;Betrag\r\nMüller;1,50\r\nJosé;2,75\r\n".encode("cp1252"))
(OUT / "quoted.csv").write_bytes(("\ufeffcode,name,note\r\n00123,\"Paper, A4\",\"two\r\nlines\"\r\n00124,%s,\"say \"\"hi\"\"\"\r\n1e5,=1+1,  padded  \r\n" % TAMIL).encode("utf8"))
(OUT / "utf16.csv").write_bytes("a\tb\r\n%s\t2\r\n".replace("%s", ARABIC).encode("utf-16"))
(OUT / "names.tsv").write_bytes(("id\tname\n01\t%s\n02\tplain" % HINDI).encode("utf8"))
(OUT / "notes-crlf.txt").write_bytes(("\ufeffFirst line\r\n\r\n  indented\twith tab\r\n%s\r\n1. Not A Heading\r\n" % TAMIL).encode("utf8"))
(OUT / "readme.md").write_bytes(("# Title\n\nSome *text* with `code`.\n\n- one\n- two\n\n%s\n" % ARABIC).encode("utf8"))
(OUT / "notes-cp1252.txt").write_bytes("Caf\xe9 \x80 5\r\n".encode("latin1"))

lines = docx.Document()   # one line for each Writer command of tests/browser/editors
for number in range(10): lines.add_paragraph(f"Line {number + 1} of ten")
lines.save(OUT / "plain-lines.docx")
with zipfile.ZipFile(OUT / "plain-lines.docx") as source, zipfile.ZipFile(OUT / "plain-lines-no-lists.docx", "w", zipfile.ZIP_DEFLATED) as out:
  for name in source.namelist():   # the same without any list definitions, as many programs write it
    if name == "word/numbering.xml": continue
    data = source.read(name)
    if name in ("[Content_Types].xml", "word/_rels/document.xml.rels"): data = re.sub(rb'<(?:Override|Relationship) [^>]*numbering[^>]*/>', b"", data)
    out.writestr(name, data)

# a table filtered by its first column, with dates, a formula in every row and a total of the shown rows; saved by LibreOffice
import datetime, openpyxl
filtered = openpyxl.Workbook()
sales = filtered.active
sales.title = "Sales"
for row, line in enumerate([["City", "Amount", "Day", "Double"], ["Rome", 30, datetime.date(2026, 3, 5)], ["Paris", 10, datetime.date(2026, 1, 2)], ["Oslo", 20, datetime.date(2026, 2, 7)], ["Paris", 5, datetime.date(2026, 1, 9)], [None, 7, None]], 1):
  for column, value in enumerate(line, 1): sales.cell(row, column, value)
  if row > 1:
    sales.cell(row, 4, f"=B{row}*2")
    sales.cell(row, 3).number_format = "yyyy-mm-dd"
sales["A7"], sales["B7"] = "Total", "=SUBTOTAL(9,B2:B6)"
sales.auto_filter.ref = "A1:D6"
sales.auto_filter.add_filter_column(0, ["Paris"])
for row in (2, 4, 6): sales.row_dimensions[row].hidden = True
with tempfile.TemporaryDirectory() as tmp:
  filtered.save(f"{tmp}/filtered.xlsx")
  subprocess.run(["soffice", f"-env:UserInstallation=file://{tmp}/profile", "--headless", "--convert-to", "xlsx", "--outdir", str(OUT), f"{tmp}/filtered.xlsx"], check=True, stdout=subprocess.DEVNULL)

with tempfile.TemporaryDirectory() as tmp:
  for source, kinds in (("budget-rich.xlsx", ("xls", "ods")), ("report-rich.docx", ("odt", "doc"))):
    for kind in kinds:
      subprocess.run(["soffice", f"-env:UserInstallation=file://{tmp}/profile", "--headless", "--convert-to", kind, "--outdir", str(OUT), str(OUT / source)], check=True, stdout=subprocess.DEVNULL)
data = (OUT / "budget-rich.xlsx").read_bytes()
(OUT / "damaged.xlsx").write_bytes(data[: len(data) // 2])
data = (OUT / "report-rich.docx").read_bytes()
(OUT / "damaged.docx").write_bytes(data[: len(data) // 2])
