# PDF samples made by LibreOffice, qpdf and poppler. Usage: generate-pdf-samples.sh <folder>   (needs soffice, qpdf, certutil, pdfsig, pikepdf)
set -euo pipefail
out="$(realpath "$1")"; cd "$(mktemp -d)"
cat > agreement.fodt <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
<office:automatic-styles><style:style style:name="Next" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style></office:automatic-styles>
<office:body><office:text>
<text:p>Rental agreement</text:p>
<text:p>The rent is 950 euros a month.<office:annotation office:name="1"><dc:creator>Reviewer</dc:creator><dc:date>2026-12-01T10:00:00</dc:date><text:p>Is this with heating?</text:p></office:annotation> It is due on the first day of every month, and a payment that arrives after the fifth day counts as late.</text:p>
<text:p text:style-name="Next">Second page</text:p>
<text:p>The notice period is three months.</text:p>
</office:text></office:body></office:document>
X
soffice --headless --convert-to 'pdf:writer_pdf_Export:{"ExportNotes":{"type":"boolean","value":"true"},"UseTaggedPDF":{"type":"boolean","value":"true"}}' agreement.fodt >/dev/null 2>&1
python3 - "$out" <<'X'
import sys, pikepdf
pdf = pikepdf.open("agreement.pdf")
pdf.pages[0].Rotate = 90
pdf.save(f"{sys.argv[1]}/agreement-turned.pdf", object_stream_mode=pikepdf.ObjectStreamMode.generate)
X
cp agreement.pdf "$out/agreement.pdf"
qpdf --encrypt "" owner 256 --modify=none -- agreement.pdf "$out/agreement-no-notes.pdf"
qpdf --encrypt "" owner 256 --modify=annotate -- agreement.pdf "$out/agreement-notes-allowed.pdf"
qpdf --encrypt secret owner 256 -- agreement.pdf "$out/agreement-password.pdf"
mkdir nss; certutil -N -d sql:nss --empty-password; head -c 64 /dev/urandom > noise
certutil -S -d sql:nss -n signer -s "CN=Sample Signer" -x -t "CTu,Cu,Cu" -v 600 -z noise -Z SHA256
pdfsig -add-signature -nssdir sql:nss -nick signer -nss-pwd "" agreement.pdf "$out/agreement-signed.pdf"
