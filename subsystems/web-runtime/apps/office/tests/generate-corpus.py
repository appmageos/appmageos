import os
import logging
from pathlib import Path
import subprocess

corpus_dir = str(Path(__file__).resolve().parent / "fixtures")
os.makedirs(corpus_dir, exist_ok=True)

# 1. Create a rich HTML document to convert to DOCX, ODT, PDF
html_doc = """<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>AppMage Annual Business Review</title>
<style>
body { font-family: 'Liberation Sans', sans-serif; margin: 40px; color: #1e293b; }
h1 { color: #1e40af; border-bottom: 2px solid #3b82f6; padding-bottom: 8px; }
h2 { color: #334155; margin-top: 24px; }
table { width: 100%; border-collapse: collapse; margin-top: 16px; }
th, td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }
th { background-color: #f1f5f9; font-weight: 600; }
.highlight { background-color: #fef08a; padding: 2px 4px; border-radius: 2px; }
</style>
</head>
<body>
<h1>AppMage Annual Business Review 2026</h1>
<p>This document summarizes the strategic milestones, product performance, and financial trajectory of AppMageOS 0.2.</p>

<h2>1. Executive Summary</h2>
<p>AppMageOS delivers a modern, web-native, offline-first operating environment combining explicit-sync Wayland graphics with an integrated productivity office suite.</p>

<h2>2. Key Performance Indicators</h2>
<table>
  <tr><th>Metric</th><th>Q1 Actual</th><th>Q2 Target</th><th>YoY Growth</th></tr>
  <tr><td>Active Workstations</td><td>14,250</td><td>28,000</td><td>+96.5%</td></tr>
  <tr><td>Document Creation Rate</td><td>185,400</td><td>320,000</td><td>+72.6%</td></tr>
  <tr><td>Crash Recovery Rate</td><td>99.98%</td><td>99.99%</td><td>+0.01%</td></tr>
</table>

<h2>3. Strategic Recommendations</h2>
<ul>
  <li>Expand native spreadsheet formula capabilities with Univer calculation engine.</li>
  <li>Maintain <span class="highlight">zero-cloud dependency</span> for confidential enterprise editing.</li>
  <li>Ensure bidirectional compatibility with DOCX, XLSX, and PPTX standard specifications.</li>
</ul>
</body>
</html>
"""

html_path = os.path.join(corpus_dir, "report.html")
with open(html_path, "w") as f:
  f.write(html_doc)

# Convert using LibreOffice
subprocess.run(["libreoffice", "--headless", "--convert-to", "docx", html_path, "--outdir", corpus_dir], check=True)
subprocess.run(["libreoffice", "--headless", "--convert-to", "odt", html_path, "--outdir", corpus_dir], check=True)
subprocess.run(["libreoffice", "--headless", "--convert-to", "pdf", html_path, "--outdir", corpus_dir], check=True)

# 2. Create CSV and convert to XLSX and ODS
csv_content = """Department,Q1 Revenue,Q2 Revenue,Q3 Forecast,Q4 Forecast,Total Budget,Growth %
Engineering,1450000,1620000,1750000,1900000,6720000,11.7
Product & Design,620000,680000,750000,820000,2870000,9.7
Operations,430000,450000,470000,500000,1850000,4.7
Marketing & Sales,980000,1150000,1300000,1450000,4880000,17.3
Customer Success,310000,340000,380000,420000,1450000,9.7
Total,3790000,4240000,4650000,5090000,17770000,11.9
"""
csv_path = os.path.join(corpus_dir, "financials.csv")
with open(csv_path, "w") as f:
  f.write(csv_content)

subprocess.run(["libreoffice", "--headless", "--convert-to", "xlsx", csv_path, "--outdir", corpus_dir], check=True)
subprocess.run(["libreoffice", "--headless", "--convert-to", "ods", csv_path, "--outdir", corpus_dir], check=True)

logging.getLogger("office-corpus").info("Synthetic document corpus generated successfully")
