#!/usr/bin/env python3
"""What the build and its tools download is checked before anything uses it.

Reads every tracked shell and Python script, Dockerfile, workflow and the Justfile outside the image tree (that one has
scripts/check-root-downloads.py). A download into a file needs a SHA-256 or signature check in the lines after it. A
download that is run directly, a cloned repository, an installed tool or an image named ``latest`` can't have one there.
A cargo command says ``--locked``. Those, and a check that stands elsewhere, need one of these comments within the three lines above:

    # verified-by: <where the hash or signature check happens>
    # unsigned-download: <why what is fetched here never reaches the image, a release or root>

Runs in the build and in ``just sync``. Rule: release-build-provenance-and-development-isolation.md.
"""
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
LOOK_AHEAD = 14  # lines after a download in which its check has to stand
NAMES = re.compile(r"(\.(sh|py|yml|yaml|just)|(^|/)(Justfile|[^/]*(Dockerfile|Containerfile)[^/]*))$")
OUTSIDE = re.compile(r"^(mkosi\.extra/|mkosi\.profiles/.*mkosi\.extra/|project/|scripts/(test|tests|showcase|promo-video)/|.*(/|^)(tests?|node_modules)/|.*[.-]test\.)")
REASON = re.compile(r"#\s*(?:verified-by|unsigned-download):\s*\S.{9,}")
CHECK = re.compile(r"sha256sum\s+(-c|--check|--status)|\$\(sha256sum|gpgv?\b.*(--verify|--keyring)|hashlib\.|hexdigest|pacman-key\s+--verify")
HARMLESS = re.compile(r"\d?>&\d|&?\d?>\s*/dev/null|(?:-o|--output)[ =]/dev/null")
# This computer's own services and a cloud machine's own data are no download.
FETCH = r"(?:curl|wget)\b(?!.*(?://127\.0\.0\.1|//localhost|--unix-socket|\$meta/))"
KINDS = (
    ("runs what it downloads", re.compile(FETCH + r"[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|(?:ba)?sh\s+-c\s+\"\$\(" + FETCH), False),
    ("downloads a file", re.compile(FETCH + r".*(?:\s-[a-zA-Z]*[oO]\b|--output\b|--remote-name\b|\"-o\"|'-o'|\s>\s*\S)|\burlretrieve\("), True),
    ("clones a repository", re.compile(r"\bgit\s+clone\b(?!\s+(?:--\S+\s+)*[\"']?(?:\.|/|\$(?:PWD|\(pwd\))))"), False),
    ("installs a tool", re.compile(r"\b(?:cargo\s+install|npm\s+(?:install|i)\s+(?=.*@)|pip3?\s+install)\b"), False),
    ("builds other crate versions than the lock file's", re.compile(r"\bcargo\s+(?:\+\S+\s+)?(?:build|test|run|check|clippy|rustc|install)\b(?!(?:(?!&&|\|\||;).)*--(?:locked|frozen)\b)"), False),
    # The command says it already, and cargo refuses the option twice.
    ("keeps --locked in a list of options, so a cargo command gets it twice", re.compile(r"\w\+?=\([^)]*--locked\b"), False),
    ("uses an image that changes", re.compile(r"\b[\w.-]+(?:/[\w.-]+)+:latest\b|^FROM\s+(?!scratch\b)(?!.*@sha256:)[\w./-]+(?::[\w.-]+)?(?:\s|$)"), False),
)


def stages(text):
    return set(re.findall(r"(?mi)^FROM\s+\S+\s+AS\s+(\S+)", text))


def problems(text, name):
    raw, found = text.splitlines(), []
    named = stages(text)
    number = 0
    while number < len(raw):
        first, line = number, raw[number]
        while line.endswith("\\") and number + 1 < len(raw):
            number += 1
            line = line[:-1] + " " + raw[number].strip()
        number += 1
        code = HARMLESS.sub(" ", line.strip())
        if not code or code.startswith("#") or re.match(r"(echo|printf|say|fail|die|\w*_log)\b", code):
            continue
        for what, pattern, checkable in KINDS:
            if not pattern.search(code):
                continue
            if code.startswith("FROM") and (not re.search("Dockerfile|Containerfile", name) or code.split()[1] in named):
                continue
            reasoned = any(REASON.search(above) for above in raw[max(0, first - 3):number])
            checked = checkable and any(CHECK.search(after) for after in raw[first:number + LOOK_AHEAD])
            if not reasoned and not checked:
                found.append(f"{name}:{first + 1}: {what} without a check: {code[:110]}")
            break
    return found


def main():
    tracked = subprocess.run(["git", "ls-files"], cwd=ROOT, check=True, capture_output=True, text=True).stdout.split("\n")
    found = []
    for name in tracked:
        path = ROOT / name
        if NAMES.search(name) and not OUTSIDE.search(name) and name != "scripts/check-build-downloads.py" and path.is_file():
            found += problems(path.read_text(errors="replace"), name)
    if found:
        sys.stderr.write("\n".join(found) + f"\n{len(found)} downloads without a check. {__doc__.split('Reads every')[0].strip()}\n")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
