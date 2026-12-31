#!/usr/bin/env python3
"""Every text shown while the computer starts, in every language: can it really be seen?

    scripts/check-start-texts.py                      # check (check-source-rules.sh: the build and `just sync`)
    scripts/check-start-texts.py --measure <folder>   # write the letter widths again from the fonts of the boot image

At the start only Plymouth draws, from the boot image (initrd). It fails without a word:
- its client ends on a text of more than 255 bytes, and nothing is shown;
- of a line that is wider than the screen, nothing is drawn;
- a letter that no font of the boot image has is an empty box.
So each text is measured with the widths of those fonts (boot-text-widths.json), against 255 bytes and the
narrowest screens. The texts come from one place, var-unlock-strings.tsv (generate-initrd-unlock-strings.py);
a program that gives Plymouth a text of its own is refused here, or it would not be measured.
"""
import json
import pathlib
import re
import struct
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
STRINGS = ROOT / "mkosi.initrd.include/mkosi.extra/usr/lib/appmage/var-unlock-strings.tsv"
THEME = ROOT / "mkosi.initrd.include/mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth"
WIDTHS = ROOT / "scripts/lib/boot-text-widths.json"
KEEP_FONTS = ROOT / "scripts/keep-boot-fonts.sh"
LANGUAGES = {"en", "es", "ar", "hi", "ta"}
PLYMOUTH_BYTES = 255
SCREENS = (1024, 1280)
MARGIN = 20  # on each side
LATIN = "AdwaitaSans-Regular.ttf"
# The ranges the five languages are written in: ASCII, Latin-1, Arabic, Devanagari, Tamil, punctuation.
RANGES = ((0x20, 0x7F), (0xA0, 0x180), (0x600, 0x700), (0x900, 0x980), (0xB80, 0xC00), (0x2010, 0x2028))
SENDS = re.compile(r"plymouth\s+(?:--\S+\s+)*(?:display-message|message|ask-for-password|ask-question)|systemd-ask-password(?![-.\w])")
# The one program that sends texts at the start; it reads them from STRINGS.
SENDERS = {"mkosi.initrd.include/mkosi.extra/usr/lib/appmage/appmage-initrd-var-unlock"}


def font_widths(path):
    """{code point: width in em} of a TrueType font (cmap format 4 or 12, hmtx)."""
    data = path.read_bytes()
    tables = {data[12 + 16 * i:16 + 16 * i].decode("latin1"): struct.unpack(">I", data[20 + 16 * i:24 + 16 * i])[0]
              for i in range(struct.unpack(">H", data[4:6])[0])}
    units = struct.unpack(">H", data[tables["head"] + 18:tables["head"] + 20])[0]
    metrics = struct.unpack(">H", data[tables["hhea"] + 34:tables["hhea"] + 36])[0]

    def advance(glyph):
        at = tables["hmtx"] + 4 * min(glyph, metrics - 1)
        return struct.unpack(">H", data[at:at + 2])[0]

    glyphs, cmap = {}, tables["cmap"]
    for i in range(struct.unpack(">H", data[cmap + 2:cmap + 4])[0]):
        table = cmap + struct.unpack(">I", data[cmap + 8 + 8 * i:cmap + 12 + 8 * i])[0]
        kind = struct.unpack(">H", data[table:table + 2])[0]
        if kind == 12:
            for g in range(struct.unpack(">I", data[table + 12:table + 16])[0]):
                first, last, glyph = struct.unpack(">III", data[table + 16 + 12 * g:table + 28 + 12 * g])
                glyphs.update({code: glyph + code - first for code in range(first, last + 1)})
        elif kind == 4:
            count = struct.unpack(">H", data[table + 6:table + 8])[0] // 2
            column = [table + 14 + n * 2 * count + (2 if n else 0) for n in range(4)]
            for n in range(count):
                last, first, delta, offset = (struct.unpack(">H", data[c + 2 * n:c + 2 * n + 2])[0] for c in column)
                for code in range(first, last + 1):
                    if offset:
                        at = column[3] + 2 * n + offset + 2 * (code - first)
                        glyph = struct.unpack(">H", data[at:at + 2])[0]
                        glyph = (glyph + delta) & 0xFFFF if glyph else 0
                    else:
                        glyph = (code + delta) & 0xFFFF
                    if glyph and code != 0xFFFF:
                        glyphs.setdefault(code, glyph)
    return {code: round(advance(glyph) / units, 3) for code, glyph in glyphs.items()}


def boot_fonts():
    """The font files the boot image keeps, the theme's own first."""
    return [LATIN, *re.findall(r"^\s*(\S+\.ttf)$", KEEP_FONTS.read_text(), re.M)]


def measure(folder):
    widths, fonts = {}, boot_fonts()
    for name in fonts:
        for code, width in font_widths(folder / name).items():
            if any(first <= code < last for first, last in RANGES):
                widths.setdefault(chr(code), width)
    WIDTHS.write_text(json.dumps({"fonts": fonts, "em": dict(sorted(widths.items()))}, ensure_ascii=False, separators=(",", ":")) + "\n")


def problems(rows, widths, pixels):
    """What can't be seen of ROWS ((language, id, text)), at PIXELS per em."""
    for language, string_id, text in rows:
        where = f"{language} {string_id}"
        size = len(text.encode())
        if size > PLYMOUTH_BYTES:
            yield f"{where}: {size} bytes, Plymouth shows nothing above {PLYMOUTH_BYTES}"
        for line in text.split("\n"):
            unknown = sorted({c for c in line if c not in widths})
            if unknown:
                yield f"{where}: no font of the boot image has {' '.join(f'{c} (U+{ord(c):04X})' for c in unknown)}"
                continue
            width = sum(widths[c] for c in line) * pixels
            for screen in SCREENS:
                if width > screen - 2 * MARGIN:
                    yield f"{where}: a line of {width:.0f} px doesn't fit a screen of {screen} px, Plymouth draws nothing of it: {line}"
                    break


def other_senders(root=ROOT):
    for folder in ("mkosi.extra", "mkosi.initrd.include"):
        for path in sorted((root / folder).rglob("*")):
            name = str(path.relative_to(root))
            if name in SENDERS or path.is_symlink() or not path.is_file() or path.stat().st_size > 1_000_000:
                continue
            for number, line in enumerate(path.read_bytes().decode("utf-8", "ignore").splitlines(), 1):
                if SENDS.search(line) and not line.lstrip().startswith("#"):
                    yield f"{name}:{number}: shows a text at the start that nobody measures; give it a line in scripts/generate-initrd-unlock-strings.py"


def main(argv):
    if argv[1:2] == ["--measure"] and len(argv) == 3:
        measure(pathlib.Path(argv[2]))
        return 0
    data = json.loads(WIDTHS.read_text())
    rows = [(language, string_id, text.replace("\\n", "\n")) for language, string_id, text in
            (line.split("\t") for line in STRINGS.read_text().splitlines() if not line.startswith("#"))]
    points = float(re.search(r"^Font=.*?([0-9.]+)$", THEME.read_text(), re.M).group(1))
    found = [*problems(rows, data["em"], points * 96 / 72), *other_senders()]
    if data["fonts"] != boot_fonts():
        found.append("scripts/lib/boot-text-widths.json is from other fonts: run scripts/check-start-texts.py --measure <folder with the fonts>")
    if {row[0] for row in rows} != LANGUAGES:
        found.append(f"texts for {sorted({row[0] for row in rows})}, expected {sorted(LANGUAGES)}")
    for text in found:
        print(f"start texts: {text}", file=sys.stderr)
    if not found:
        print(f"start texts: {len(rows)} texts fit Plymouth and screens from {SCREENS[0]} px, and the boot image has their letters.")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
