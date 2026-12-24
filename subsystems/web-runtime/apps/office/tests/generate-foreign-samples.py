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

lines = docx.Document()   # one line for each Writer command of tests/browser/writer-formatting
for number in range(10): lines.add_paragraph(f"Line {number + 1} of ten")
lines.save(OUT / "plain-lines.docx")
with zipfile.ZipFile(OUT / "plain-lines.docx") as source, zipfile.ZipFile(OUT / "plain-lines-no-lists.docx", "w", zipfile.ZIP_DEFLATED) as out:
  for name in source.namelist():   # the same without any list definitions, as many programs write it
    if name == "word/numbering.xml": continue
    data = source.read(name)
    if name in ("[Content_Types].xml", "word/_rels/document.xml.rels"): data = re.sub(rb'<(?:Override|Relationship) [^>]*numbering[^>]*/>', b"", data)
    out.writestr(name, data)

with tempfile.TemporaryDirectory() as tmp:
  for source, kinds in (("budget-rich.xlsx", ("xls", "ods")), ("report-rich.docx", ("odt", "doc"))):
    for kind in kinds:
      subprocess.run(["soffice", f"-env:UserInstallation=file://{tmp}/profile", "--headless", "--convert-to", kind, "--outdir", str(OUT), str(OUT / source)], check=True, stdout=subprocess.DEVNULL)
data = (OUT / "budget-rich.xlsx").read_bytes()
(OUT / "damaged.xlsx").write_bytes(data[: len(data) // 2])
data = (OUT / "report-rich.docx").read_bytes()
(OUT / "damaged.docx").write_bytes(data[: len(data) // 2])
