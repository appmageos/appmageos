#!/usr/bin/env python3
"""Percentage of 'lit' pixels in a region of a PNG: the cheap proof that something is actually DRAWN (structural checks cannot prove it).
usage: screen-lit.py shot.png x0 y0 x1 y1"""
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB").crop(tuple(int(v) for v in sys.argv[2:6]))
px = im.getdata()
print(f"{100 * sum(1 for r, g, b in px if r + g + b > 150) / len(px):.1f}")
