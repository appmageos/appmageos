"""Order of Arch Linux package versions, as pacman's vercmp gives it.

Written out here because vercmp is no part of pacman's package on Debian and Ubuntu, where images are built too.
"""
import re


def _parts(version):
    epoch, colon, rest = version.partition(":")
    if not colon or not epoch.isdigit():
        epoch, rest = "0", version
    rest, dash, release = rest.rpartition("-")
    return epoch, rest if dash else release, release if dash else None


def _compare(one, other):
    """rpmvercmp: pieces of digits or letters, with the length of what stands between them."""
    if one == other:
        return 0
    pieces = [re.findall(r"([^0-9A-Za-z]*)([0-9]+|[A-Za-z]+)", text) for text in (one, other)]
    tails = [re.search(r"[^0-9A-Za-z]*\Z", text).group() for text in (one, other)]
    for (gap, a), (other_gap, b) in zip(*pieces):
        if len(gap) != len(other_gap):
            return -1 if len(gap) < len(other_gap) else 1
        if a.isdigit() != b.isdigit():
            return 1 if a.isdigit() else -1
        a, b = (int(a), int(b)) if a.isdigit() else (a, b)
        if a != b:
            return -1 if a < b else 1
    count = [len(found) for found in pieces]
    if count[0] == count[1]:
        return (len(tails[0]) > len(tails[1])) - (len(tails[0]) < len(tails[1]))
    longer = 0 if count[0] > count[1] else 1
    gap, piece = pieces[longer][min(count)]
    # More digits are newer ("1.0.1" after "1.0"); letters directly after are a pre-release ("1.0rc" before "1.0").
    sign = -1 if piece.isalpha() and not gap else 1
    return sign if longer == 0 else -sign


def compare(version, other):
    """-1, 0 or 1. The package release counts only when both versions have one."""
    (epoch, main, release), (other_epoch, other_main, other_release) = _parts(version), _parts(other)
    result = _compare(epoch, other_epoch) or _compare(main, other_main)
    return result or (_compare(release, other_release) if release is not None and other_release is not None else 0)
