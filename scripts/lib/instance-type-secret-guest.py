#!/usr/bin/python3
"""Runs ON a development instance, as root: types a stored password into the lock screen, the login
screen or the administrator dialog with an ordinary (virtual) keyboard, the way a person at the machine does. Sent by
scripts/just/instance-login.sh; nothing of it is installed.

    login <user>         signs in at the login screen; chooses the account first
    unlock <user>        ends the lock screen of the user's session on seat0
    look <user> <wait>   a picture of the screen with the administrator dialog on it; needs no password
    auth-prompt <user> <answer>   answers that dialog. <answer> (base64 of JSON) names the look and says which app asks
                         and for what, as read from the picture. A look counts once and for LOOK_SECONDS; the dialog
                         must still have the same words and the screen must still look the same.

    wallet-prompt <user> <answer>   answers Wallet's own "Confirm it's you" for one entry. <answer> (base64 of JSON) names
                         the entry and how long to wait for it. Development images only.

The password comes on stdin. It is never an argument, never printed, never written to a file.

A keyboard types into whatever has the focus, so nothing is pressed unless the accessibility service says that the
focused element is a password field of our own shell: in the login screen with this account chosen (login), or in the
lock screen (unlock), or in the system's dialog (auth-prompt) or Wallet's (wallet-prompt). It is asked again before every key; when the field lost the keyboard, typing stops, and what was
typed is removed if the field gets it back. One attempt only: a wrong password is never repeated, because repeated
failures lock the account.

Exit codes: 0 done, 1 the password was refused or nothing happened, 2 refused, 3 no dialog open.
"""
import base64
import fcntl
import glob
import json
import os
import pwd
import re
import secrets
import shutil
import socket
import struct
import subprocess
import sys
import time

SHELL = "/usr/bin/shell"
GREETER = "greeter"
PAGES = "http://localhost:7070/"
ADMIN = "Administrator Privileges"  # the dialog of DesktopComponentBase.requestElevation, in English
LOOK = "/run/appmage-auth-look"  # root only, gone after a restart
LOOK_SECONDS = 300
DEV_MARKER = "/usr/lib/appmage/development-mode"
WALLET = PAGES + "wallet"
WALLET_FIELD = "Login password"
WALLET_REFUSED = ("That password isn't right.", "Too many attempts.", "The password couldn't be checked.")
PLAIN = {**{c: k for row, first in (("1234567890-=", 2), ("qwertyuiop[]", 16), ("asdfghjkl;'`", 30), ("\\zxcvbnm,./", 43))
            for k, c in enumerate(row, first)}, " ": 57}
SHIFTED = dict(zip("!@#$%^&*()_+{}:\"~|<>?", "1234567890-=[];'`\\,./"))
LEFT_CTRL, LEFT_SHIFT, ENTER, BACKSPACE, KEY_A, DOWN = 29, 42, 28, 14, 30, 108


class Refused(Exception):
    pass


def keys(text):
    """(key code, with shift) for each character of a US keyboard; raises without naming the character."""
    out = []
    for char in text:
        shift = char in SHIFTED or char.isupper()
        code = PLAIN.get(SHIFTED.get(char, char.lower()))
        if code is None:
            raise Refused("the password has a character that a US keyboard cannot type")
        out.append((code, shift))
    return out


def is_ours(focus, action, command):
    """Whether the focused element is the password field this action is about. `command` is its process's argv."""
    if not focus or not focus.get("password") or not command or command[0] != SHELL:
        return False
    if action == "unlock":
        return "--lock-mode" in command and focus.get("document") == PAGES + "lock"
    if action == "login":
        return "--login-mode" in command and focus.get("document") == PAGES + "login"
    if action == "wallet-prompt":  # Wallet's own page: an installed app or a web page never has this address
        return not {"--browser-mode", "--lock-mode", "--login-mode"} & set(command) and focus.get("name") == WALLET_FIELD \
            and focus.get("pages") == 1 and focus.get("document", "").partition("?")[0] == WALLET
    return action == "auth-prompt" and not {"--browser-mode", "--lock-mode", "--login-mode"} & set(command) \
        and focus.get("document") in ("", "about:blank")  # the dialog is a page without an address


def is_admin_dialog(focus, name, windows):
    """Whether the field is in the administrator dialog for this person, and that dialog is the system's own.

    An app can show a blank page with the same words in it. So the page must be the outermost one of its window, and that
    window must not be among the compositor's ordinary windows (`windows`: the titles of those of the same shell, None
    when unknown). The real dialog is a layer above them, which no page can open.
    """
    return focus.get("pages") == 1 and focus.get("window") == ADMIN and windows is not None and ADMIN not in windows \
        and bool(re.match(rf"(! )?({ADMIN} )+Enter the administrator password for {re.escape(name)}\. ", focus.get("words", "") + " "))


def is_wallet_question(focus, entry):
    """Whether Wallet asks for this person's own password to show or copy exactly this entry, and has not refused one yet."""
    words = " ".join(focus.get("words", "").split())
    return bool(entry) and any(f" To {what} the password for {entry}, type your login password. " in f" {words} " for what in ("show", "copy")) \
        and not any(refused in words for refused in WALLET_REFUSED)


def says(words, requester, purpose):
    """Whether the dialog says that this app asks for this: the two stand next to each other, the app first."""
    asked = [" ".join(str(part or "").split()) for part in (requester, purpose)]
    return min(map(len, asked)) > 2 and f" {asked[0]} {asked[1]} " in f" {words} "


def looks_the_same(before, now, tile=32):
    """Whether two pictures (PPM) differ only in a few small places, such as the clock and the text cursor."""
    head, other = before.split(b"\n", 3), now.split(b"\n", 3)
    if len(head) < 4 or len(other) < 4 or head[:3] != other[:3]:
        return False
    width, height = map(int, head[1].split())
    line, step, changed, tiles = width * 3, tile * 3, 0, 0
    for top in range(0, height, tile):
        for left in range(0, line, step):
            tiles += 1
            changed += any(head[3][at:at + step] != other[3][at:at + step]
                           for at in range(top * line + left, min(top + tile, height) * line, line))
    return bool(tiles) and changed <= max(4, tiles // 100)


def command_of(pid):
    try:
        # An update replaces the file under a running shell; the kernel then adds this ending.
        if os.readlink(f"/proc/{pid}/exe").removesuffix(" (deleted)") != SHELL:
            return []
        with open(f"/proc/{pid}/cmdline", "rb") as file:
            return file.read().decode(errors="replace").rstrip("\0").split("\0")
    except OSError:
        return []


def parent_of(pid):
    try:
        with open(f"/proc/{pid}/status") as file:
            return next(int(line.split()[1]) for line in file if line.startswith("PPid:"))
    except (OSError, StopIteration):
        return 0


def shell_of(pid):
    """The shell a page's process belongs to (WebKit pages run in children of it, some inside a sandbox): its id and argv."""
    for _ in range(6):
        command = command_of(pid)
        if command or pid <= 1:
            return pid, command
        pid = parent_of(pid)
    return 0, []


# --- run as the user: only this part talks to the session -------------------------------------------------------

def print_focus():
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
    Atspi.set_timeout(1500, 3000)
    found, chosen, budget = {}, [], [4000]

    def words(node, out):
        """The text of a page; never of a field in it."""
        budget[0] -= 1
        if node is None or budget[0] < 0:
            return out
        role = node.get_role_name()
        if "password" in role or "entry" in role:
            return out
        try:
            out.append(Atspi.Text.get_text(node, 0, -1).replace("\ufffc", " "))
        except Exception:  # an element without text of its own
            out.append(node.get_name() or "")
        for index in range(min(node.get_child_count(), 200)):
            words(node.get_child_at_index(index), out)
        return out

    def walk(node, document, page=None, pages=0, window="", dialog=None):
        budget[0] -= 1
        if node is None or found or budget[0] < 0:
            return
        try:
            states, role = node.get_state_set(), node.get_role_name()
            if role == "document web":
                document, page, pages = node.get_document_attributes().get("URI", "unknown"), node, pages + 1
            if role == "dialog":
                dialog = node
            if role == "combo box":
                chosen.append(node.get_name() or "")
            if states.contains(Atspi.StateType.FOCUSED) and "password" in role:
                found.update(password=True, pid=node.get_process_id(), document=document, account=(chosen or [""])[-1])
                if document in ("", "about:blank"):
                    found.update(pages=pages, window=window, words=" ".join(" ".join(words(page, [])).split()))
                elif dialog is not None and document.partition("?")[0] == WALLET:  # the question only, nothing of the entries behind it
                    found.update(pages=pages, name=node.get_name() or "", words=" ".join(" ".join(words(dialog, [])).split()))
                return
            for index in range(min(node.get_child_count(), 200)):
                child = node.get_child_at_index(index)
                walk(child, document, page, pages, window or (child.get_name() or "" if role == "application" else ""), dialog)
        except Exception:  # a window that closed while being read
            return

    walk(Atspi.get_desktop(0), "unknown")
    print(json.dumps(found))


# --- run as root ------------------------------------------------------------------------------------------------

def run(*command, **options):
    return subprocess.run(command, capture_output=True, text=True, **options)


def focus_of(user):
    runtime = f"/run/user/{user.pw_uid}"
    result = run("runuser", "-u", user.pw_name, "--", "env", f"XDG_RUNTIME_DIR={runtime}",
                 f"DBUS_SESSION_BUS_ADDRESS=unix:path={runtime}/bus", "python3", "-I", "-c", SOURCE, "focus",
                 stdin=subprocess.DEVNULL, timeout=20)
    try:
        return json.loads(result.stdout or "{}")
    except ValueError:
        return {}


def ordinary_windows(user):
    """Every ordinary window as (process, title), from the compositor; None when it doesn't answer. Layers aren't in it."""
    for path in glob.glob(f"/run/user/{user.pw_uid}/wayfire-*.socket"):
        try:
            with socket.socket(socket.AF_UNIX) as line:
                line.settimeout(3)
                line.connect(path)
                ask = json.dumps({"method": "appmage/list-views", "data": {}}).encode()
                line.sendall(struct.pack("<I", len(ask)) + ask)
                with line.makefile("rb") as answer:
                    views = json.loads(answer.read(struct.unpack("<I", answer.read(4))[0]))["views"]
                return [(view["pid"], view["title"]) for view in views]
        except (OSError, ValueError, KeyError, TypeError, struct.error):
            continue
    return None


def ready(user, action, dialog=None, explain=False):
    """The focused field if it is the one this action is about; with `dialog`, only while that dialog is unchanged.
    `explain`: another password dialog of the shell is an error with a reason, not something to wait for."""
    before = ordinary_windows(user) if action == "auth-prompt" else None
    focus = focus_of(user)
    shell, command = shell_of(focus.get("pid", 0))
    if not is_ours(focus, action, command):
        return None
    if action == "auth-prompt":
        after = ordinary_windows(user)  # asked twice, so that a window can't change its title in between
        titles = None if before is None or after is None else [title for pid, title in before + after if pid == shell]
        if not is_admin_dialog(focus, user.pw_name, titles):
            if explain:
                raise Refused(f"the open dialog is not the system's administrator dialog for {user.pw_name}, in English")
            return None
    if dialog and any(focus.get(key) != dialog[key] for key in ("pid", "words")):
        return None
    return focus


def picture(user, kind):
    runtime = f"/run/user/{user.pw_uid}"
    display = next((os.path.basename(path) for path in sorted(glob.glob(runtime + "/wayland-*")) if not path.endswith(".lock")), "")
    result = subprocess.run(["runuser", "-u", user.pw_name, "--", "env", f"XDG_RUNTIME_DIR={runtime}",
                             f"WAYLAND_DISPLAY={display}", "grim", "-t", kind, "-"],
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=20)
    if result.returncode or not result.stdout:
        raise Refused("the screen can't be pictured")
    return result.stdout


def look(user, wait):
    """Keeps what is on the screen for the answer, and gives the picture. The dialog's words are not told: they are to be read."""
    shutil.rmtree(LOOK, ignore_errors=True)
    if not wait_for(lambda: ready(user, "auth-prompt", explain=True), wait):
        return 3, {"state": "no-dialog"}
    dialog = ready(user, "auth-prompt")
    if not dialog:
        raise Refused("the dialog is gone")
    if "Incorrect password" in dialog["words"] or "Too many attempts" in dialog["words"]:
        raise Refused("this dialog already refused a password; another try could lock the account. Close it first")
    shown, kept = picture(user, "png"), picture(user, "ppm")
    if not ready(user, "auth-prompt", dialog):
        raise Refused("the dialog changed while it was pictured")
    name = secrets.token_hex(8)
    os.mkdir(LOOK, 0o700)
    with open(LOOK + "/screen.ppm", "wb") as file:
        file.write(kept)
    with open(LOOK + "/look.json", "w") as file:
        json.dump({"look": name, "user": user.pw_name, "at": time.monotonic(), "pid": dialog["pid"], "words": dialog["words"]}, file)
    return 0, {"state": "look", "look": name, "picture": base64.b64encode(shown).decode()}


def looked_at(user, answer):
    """The dialog that was pictured, if the answer is about it and nothing changed since."""
    try:
        told = json.loads(base64.b64decode(answer))
        with open(LOOK + "/look.json") as file:
            seen = json.load(file)
        with open(LOOK + "/screen.ppm", "rb") as file:
            before = file.read()
    except (OSError, ValueError):
        raise Refused("nobody looked at this dialog yet") from None
    finally:
        shutil.rmtree(LOOK, ignore_errors=True)
    if not isinstance(told, dict) or told.get("look") != seen["look"] or user.pw_name != seen["user"]:
        raise Refused("this answer is about another look")
    if not 0 <= time.monotonic() - seen["at"] <= LOOK_SECONDS:
        raise Refused("the look is too old; look again")
    if not says(seen["words"], told.get("requester"), told.get("purpose")):
        raise Refused("the dialog doesn't say that; look at the picture again")
    if not ready(user, "auth-prompt", seen) or not looks_the_same(before, picture(user, "ppm")):
        raise Refused("the screen changed since the look; look again")
    return seen


def wallet_question(user, answer, wait):
    """The question of Wallet that this answer is about, once it is open."""
    if not os.path.exists(DEV_MARKER):
        raise Refused("only a development image answers Wallet's question this way")
    try:
        told = json.loads(base64.b64decode(answer))
        entry, seconds = " ".join(str(told["entry"]).split()), min(int(told.get("wait", wait)), 120)
    except (ValueError, KeyError, TypeError):
        raise Refused("the answer doesn't name an entry") from None
    asked = {}

    def open_now():
        asked.clear()
        asked.update(ready(user, "wallet-prompt") or {})
        return bool(asked)

    if not wait_for(open_now, seconds):
        return None
    if not is_wallet_question(asked, entry):
        raise Refused("Wallet asks about something else, refused a password already, or isn't in English")
    return asked


def locked_by(user):
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            if os.stat(f"/proc/{pid}").st_uid == user.pw_uid and "--lock-mode" in command_of(pid):
                return True
        except OSError:
            continue
    return False


def at_the_screen():
    session = run("loginctl", "show-seat", "seat0", "-p", "ActiveSession", "--value").stdout.strip()
    owner = run("loginctl", "show-session", session, "-p", "User", "--value").stdout.strip() if session else ""
    return pwd.getpwuid(int(owner)).pw_name if owner.isdigit() else ""


def check_layout():
    layout = [line.split(":", 1)[1].strip() for line in run("localectl", "status").stdout.splitlines() if "X11 Layout" in line]
    if layout and layout[0] not in ("us", ""):
        raise Refused(f"the keyboard layout is '{layout[0]}'; only 'us' can be typed")


class Keyboard:
    def __enter__(self):
        self.file = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
        fcntl.ioctl(self.file, 0x40045564, 1)
        for code in range(1, 128):
            fcntl.ioctl(self.file, 0x40045565, code)
        os.write(self.file, struct.pack("80sHHHHi256i", b"AppMage test keyboard", 3, 1, 2, 1, 0, *([0] * 256)))
        fcntl.ioctl(self.file, 0x5501)
        time.sleep(1.5)  # the compositor has to notice it
        return self

    def __exit__(self, *_):
        time.sleep(0.2)
        fcntl.ioctl(self.file, 0x5502)
        os.close(self.file)

    def event(self, code, down):
        os.write(self.file, struct.pack("llHHi", 0, 0, 1, code, down) + struct.pack("llHHi", 0, 0, 0, 0, 0))
        time.sleep(0.012)

    def press(self, code, holding=0):
        if holding:
            self.event(holding, 1)
        self.event(code, 1)
        self.event(code, 0)
        if holding:
            self.event(holding, 0)


def wait_for(test, seconds):
    end = time.monotonic() + seconds
    while True:
        if test():
            return True
        if time.monotonic() >= end:
            return False
        time.sleep(0.5)


def choose_account(keyboard, screen, name):
    """Down in the password field goes to the next account (OsLoginShell.js)."""
    for _ in range(30):
        if (focus_of(screen).get("account") or "").endswith(f"({name})"):
            return
        keyboard.press(DOWN)
        time.sleep(0.4)
    raise Refused(f"the login screen doesn't offer {name}")


def signed_in(user):
    if at_the_screen() != user.pw_name:
        return False
    return any(os.stat(f"/proc/{pid}").st_uid == user.pw_uid for pid in filter(str.isdigit, os.listdir("/proc"))
               if command_of(pid)[:1] == [SHELL])


def main(action, name, answer=""):
    if action not in ("login", "unlock", "auth-prompt", "wallet-prompt"):
        raise Refused(f"unknown action: {action}")
    user = pwd.getpwnam(name)
    typed = keys(sys.stdin.read())
    if not typed:
        raise Refused("no password was sent")
    present = at_the_screen()
    if action == "login" and present == name:
        return 0, "already-signed-in"
    if action == "login" and present != GREETER:
        raise Refused(f"{present or 'nobody'} is at this screen; sign that person out first")
    if action != "login" and present != name:
        raise Refused(f"{name} has no session on this screen; use: just instance login")
    check_layout()
    screen = pwd.getpwnam(GREETER) if action == "login" else user
    if action == "unlock" and not locked_by(user):
        return 0, "not-locked"
    dialog = None
    if action in ("auth-prompt", "wallet-prompt"):
        if locked_by(user):
            raise Refused("the screen is locked; use: just instance unlock")
        dialog = looked_at(user, answer) if action == "auth-prompt" else wallet_question(user, answer, 30)
        if not dialog:
            return 3, "no-question"
    with Keyboard() as keyboard:
        # The screen may be off, and the lock screen may show its page only after a key.
        if not dialog:
            keyboard.press(LEFT_SHIFT)
        if not wait_for(lambda: ready(screen, action, dialog), 0 if dialog else 15):
            raise Refused(f"the {action} screen's password field does not have the keyboard; nothing was typed")
        if action == "login":
            choose_account(keyboard, screen, name)
        keyboard.press(KEY_A, LEFT_CTRL)
        for code, shift in [*typed, (ENTER, False)]:
            if not ready(screen, action, dialog):
                if wait_for(lambda: ready(screen, action, dialog), 5):
                    keyboard.press(KEY_A, LEFT_CTRL)
                    if ready(screen, action, dialog):
                        keyboard.press(BACKSPACE)
                raise Refused("the password field lost the keyboard while typing; not sent")
            keyboard.press(code, LEFT_SHIFT if shift else 0)
        done, seconds, state = {
            "login": (lambda: signed_in(user), 60, "signed-in"),
            "unlock": (lambda: not locked_by(user), 15, "unlocked"),
            "auth-prompt": (lambda: not ready(user, action), 15, "answered"),
            "wallet-prompt": (lambda: not ready(user, action, dialog), 30, "answered"),
        }[action]
        if wait_for(done, seconds):
            # The dialog takes its field away while it checks the password and gives it back after a wrong one.
            if dialog and wait_for(lambda: ready(user, action), 8):
                return 1, "password-refused"
            return 0, state
    return 1, "password-refused-or-no-answer"


if __name__ == "__main__":
    # Sent as an argument of python3 -c, so there is no file on the instance; the user's part gets the same text.
    if "SOURCE" not in globals():
        SOURCE = open(__file__).read() if "__file__" in globals() else ""
    if sys.argv[1:2] == ["focus"]:
        print_focus()
        sys.exit(0)
    try:
        if sys.argv[1:2] == ["look"]:
            person = pwd.getpwnam(sys.argv[2])
            if at_the_screen() != person.pw_name or locked_by(person):
                raise Refused(f"{person.pw_name}'s desktop is not on this screen")
            code, result = look(person, int(sys.argv[3]))
            print(json.dumps(result))
            sys.exit(code)
        code, state = main(*sys.argv[1:4])
        print(json.dumps({"state": state, "user": sys.argv[2]}))
    except Refused as why:
        print(json.dumps({"state": "refused", "why": str(why)}))
        code = 2
    except Exception as error:  # never a traceback: it could show what was read
        print(json.dumps({"state": "failed", "why": type(error).__name__}))
        code = 1
    sys.exit(code)
