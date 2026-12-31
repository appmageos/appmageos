#!/usr/bin/python3
"""scripts/lib/instance-type-secret-guest.py: which element may get a password, and the keys of a US keyboard."""
import base64
import importlib.util
import io
import json
import os
import pathlib
import string
import tempfile
import unittest
from unittest import mock

PATH = pathlib.Path(__file__).resolve().parents[1] / "lib/instance-type-secret-guest.py"
spec = importlib.util.spec_from_file_location("guest", PATH)
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)

SHELL, LOCK, LOGIN, BROWSER = (["/usr/bin/shell", *rest] for rest in ([], ["--lock-mode"], ["--login-mode"], ["--browser-mode"]))
FIELD = {"password": True, "pid": 7, "document": ""}


class WhereItMayBeTyped(unittest.TestCase):
    def test_unlock_only_types_into_the_lock_screen(self):
        field = {**FIELD, "document": "http://localhost:7070/lock"}
        self.assertTrue(guest.is_ours(field, "unlock", LOCK))
        self.assertFalse(guest.is_ours({**field, "document": "unknown"}, "unlock", LOCK))
        for command in (SHELL, LOGIN, BROWSER, [], ["/usr/bin/other", "--lock-mode"]):
            self.assertFalse(guest.is_ours(field, "unlock", command))

    def test_the_dialog_is_ours_and_no_page_or_other_program(self):
        self.assertTrue(guest.is_ours(FIELD, "auth-prompt", SHELL))
        for command in (LOCK, LOGIN, BROWSER, [], ["/usr/bin/firefox"]):
            self.assertFalse(guest.is_ours(FIELD, "auth-prompt", command))
        for page in ("https://example.com/", "http://localhost:7070/settings", "unknown", None):
            self.assertFalse(guest.is_ours({**FIELD, "document": page}, "auth-prompt", SHELL))

    def test_login_only_types_into_the_login_screen(self):
        field = {**FIELD, "document": "http://localhost:7070/login"}
        self.assertTrue(guest.is_ours(field, "login", LOGIN))
        for command in (SHELL, LOCK, BROWSER, []):
            self.assertFalse(guest.is_ours(field, "login", command))

    def test_no_password_field_has_the_keyboard(self):
        for focus in ({}, None, {"pid": 7}):
            self.assertFalse(guest.is_ours(focus, "unlock", LOCK))


class Keys(unittest.TestCase):
    def test_every_printable_character_has_a_key_of_its_own(self):
        text = string.ascii_letters + string.digits + string.punctuation + " "
        self.assertEqual(len(set(guest.keys(text))), len(text))
        self.assertEqual(guest.keys("aA!1/?"), [(30, False), (30, True), (2, True), (2, False), (53, False), (53, True)])

    def test_another_character_is_refused_without_naming_it(self):
        with self.assertRaises(guest.Refused) as raised:
            guest.keys("abc\u00e9")
        self.assertNotIn("\u00e9", str(raised.exception))


class WhileTyping(unittest.TestCase):
    """The focus is asked for before every key: a window can take it at any moment."""

    def unlock(self, focus):
        """Types "word" while `focus` tells, question by question, whether the field has the keyboard."""
        seen, pressed = iter(focus), []
        keyboard = mock.MagicMock()
        keyboard.__enter__.return_value.press = lambda code, holding=0: pressed.append((code, holding))
        locked = iter([True])
        with mock.patch.multiple(guest, Keyboard=mock.MagicMock(return_value=keyboard), check_layout=mock.DEFAULT,
                                 at_the_screen=lambda: "asha", locked_by=lambda _u: next(locked, False),
                                 ready=lambda *_a: next(seen, focus[-1])), \
                mock.patch.object(guest.pwd, "getpwnam"), mock.patch.object(guest.time, "sleep"), \
                mock.patch.object(guest.time, "monotonic", side_effect=iter(range(1000))), \
                mock.patch.object(guest.sys, "stdin", io.StringIO("word")):
            try:
                answer = guest.main("unlock", "asha")
            except guest.Refused:
                answer = "refused"
        return answer, pressed[2:]  # without the key that wakes the screen and Ctrl+A

    def test_the_whole_password_and_enter(self):
        answer, pressed = self.unlock([True])
        self.assertEqual(answer, (0, "unlocked"))
        self.assertEqual(pressed, [*guest.keys("word"), (guest.ENTER, 0)])

    def test_no_key_goes_to_a_window_that_took_the_keyboard(self):
        answer, pressed = self.unlock([True, True, True, False])
        self.assertEqual((answer, pressed), ("refused", guest.keys("wo")))

    def test_what_was_typed_is_removed_when_the_field_has_the_keyboard_again(self):
        answer, pressed = self.unlock([True, True, False, False, True])
        self.assertEqual((answer, pressed), ("refused", [*guest.keys("w"), (guest.KEY_A, guest.LEFT_CTRL), (guest.BACKSPACE, 0)]))

    def test_another_action_is_refused(self):
        with self.assertRaises(guest.Refused):
            guest.main("shutdown", "asha")


def screen(**marks):
    """A 640x320 picture; each mark fills a rectangle (left, top, width, height) with white."""
    rows = [bytearray(640 * 3) for _ in range(320)]
    for left, top, width, height in marks.values():
        for row in rows[top:top + height]:
            row[left * 3:(left + width) * 3] = b"\xff" * (width * 3)
    return b"P6\n640 320\n255\n" + b"".join(rows)


class ADialogThatWasLookedAt(unittest.TestCase):
    """On a release image: nothing is typed unless this very dialog was pictured and its words were passed on."""

    WORDS = "Administrator Privileges Enter the administrator password for asha. Settings Manage storage settings.system Cancel Continue"
    DIALOG = {"password": True, "pid": 7, "document": "", "pages": 1, "window": "Administrator Privileges", "words": WORDS}

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.pressed, self.focus, self.picture, self.now, self.locked = [], [self.DIALOG], screen(), 100.0, False
        self.windows = [(5, "Files"), (6, "Administrator Privileges")]  # 6 is another program
        self.titles = []  # answers of the compositor that come before self.windows
        keyboard = mock.MagicMock()
        keyboard.__enter__.return_value.press = lambda code, holding=0: self.pressed.append((code, holding))
        person = mock.Mock(pw_name="asha", pw_uid=1000)
        for patch in (
                mock.patch.multiple(guest, LOOK=os.path.join(folder.name, "look"), Keyboard=mock.MagicMock(return_value=keyboard),
                                    check_layout=mock.DEFAULT, at_the_screen=lambda: "asha", locked_by=lambda _u: self.locked,
                                    focus_of=lambda _u: self.focus.pop(0) if len(self.focus) > 1 else self.focus[0],
                                    shell_of=lambda _pid: (5, SHELL), ordinary_windows=lambda _u: self.titles.pop(0) if self.titles else self.windows, picture=lambda _u, _kind: self.picture),
                mock.patch.object(guest.pwd, "getpwnam", return_value=person),
                mock.patch.object(guest.time, "sleep"), mock.patch.object(guest.time, "monotonic", side_effect=self.clock)):
            patch.start()
            self.addCleanup(patch.stop)

    def clock(self):
        self.now += 0.01
        return self.now

    def answer(self, **changed):
        told = {"look": self.look, "requester": "Settings", "purpose": "Manage storage", **changed}
        with mock.patch.object(guest.sys, "stdin", io.StringIO("word")):
            return guest.main("auth-prompt", "asha", base64.b64encode(json.dumps(told).encode()).decode())

    def take_look(self):
        person = mock.Mock(pw_name="asha")
        code, result = guest.look(person, 0)
        self.look = result.get("look")
        return code, result

    def refused(self, because, **changed):
        with self.assertRaisesRegex(guest.Refused, because):
            self.answer(**changed)
        self.assertNotIn((guest.ENTER, 0), self.pressed)

    def test_the_password_goes_to_the_dialog_that_was_pictured(self):
        self.assertEqual(self.take_look()[0], 0)
        self.picture = screen(clock=(600, 0, 30, 10), cursor=(300, 200, 2, 16))
        self.focus = [self.DIALOG] * 7 + [{}]  # the check of the look, the start, four characters and Enter; then it is gone
        self.assertEqual(self.answer(), (0, "answered"))
        self.assertEqual(self.pressed, [(guest.KEY_A, guest.LEFT_CTRL), *guest.keys("word"), (guest.ENTER, 0)])

    def test_the_words_are_not_told_with_the_picture(self):
        self.assertNotIn("Manage storage", json.dumps(self.take_look()[1]))

    def test_without_a_look_or_with_another_one(self):
        self.look = "0" * 16
        self.refused("nobody looked")
        self.take_look()
        self.refused("another look", look="0" * 16)
        self.assertEqual(self.pressed, [])

    def test_a_look_counts_once(self):
        self.take_look()
        self.refused("doesn't say", purpose="Erase the disk")
        self.refused("nobody looked")
        self.assertEqual(self.pressed, [])

    def test_what_the_dialog_does_not_say(self):
        for wrong in ({"requester": "Files"}, {"purpose": ""}, {"requester": None}, {"purpose": "a"}, {"requester": "Setting"},
                      {"requester": "Settings", "purpose": "Continue"}, {"requester": "Manage storage", "purpose": "Settings"}):
            self.take_look()
            self.refused("doesn't say", **wrong)
        self.assertEqual(self.pressed, [])

    def test_an_old_look(self):
        self.take_look()
        self.now += guest.LOOK_SECONDS
        self.refused("too old")
        self.assertEqual(self.pressed, [])

    def test_another_dialog_or_another_screen(self):
        for other in ({**self.DIALOG, "words": self.WORDS + " now"}, {**self.DIALOG, "pid": 8}, {}):
            self.focus = [self.DIALOG]
            self.take_look()
            self.focus = [other]
            self.refused("screen changed")
        self.focus = [self.DIALOG]
        self.take_look()
        self.picture = screen(window=(100, 50, 300, 200))
        self.refused("screen changed")
        self.assertEqual(self.pressed, [])

    def test_the_dialog_changes_while_typing(self):
        self.take_look()
        self.focus = [self.DIALOG] * 4 + [{**self.DIALOG, "words": self.WORDS + " again"}]
        self.refused("lost the keyboard")
        self.assertEqual(self.pressed, [(guest.KEY_A, guest.LEFT_CTRL), *guest.keys("wo")])

    def test_a_locked_screen(self):
        self.take_look()
        self.locked = True
        self.refused("locked")
        self.assertEqual(self.pressed, [])

    def test_a_wrong_password_is_not_tried_again(self):
        self.take_look()
        self.focus = [self.DIALOG] * 7 + [{}, self.DIALOG]
        self.assertEqual(self.answer(), (1, "password-refused"))
        self.assertEqual(self.pressed.count((guest.ENTER, 0)), 1)

    def test_no_dialog(self):
        self.focus = [{}]
        self.assertEqual(self.take_look()[0], 3)

    def not_the_dialog(self, because="not the system's administrator dialog", **changed):
        """Refused at the look, and also when it takes the place of the dialog after the look."""
        other, windows = {**self.DIALOG, **changed}, self.windows
        self.windows, self.focus = [(6, "Administrator Privileges")], [self.DIALOG]
        self.take_look()
        self.windows, self.focus = windows, [other]
        with self.assertRaises(guest.Refused):
            self.answer()
        with self.assertRaisesRegex(guest.Refused, because):
            self.take_look()
        self.assertEqual(self.pressed, [])

    def test_the_wifi_dialog(self):
        self.not_the_dialog(window="Join Wi-Fi", words="Join Wi-Fi Enter the password for Home. Settings Join a network Cancel Join")
        self.not_the_dialog(words="Join Wi-Fi Administrator Privileges Enter the administrator password for asha. Settings Manage storage")

    def test_a_prompt_for_another_user_or_in_another_language(self):
        self.not_the_dialog(words=self.WORDS.replace("asha", "ashan"))
        self.not_the_dialog(words=self.WORDS.replace("asha", "bela"))
        self.not_the_dialog(window="Privilegios de administrador", words="Privilegios de administrador Introduce la contrase\u00f1a")
        self.not_the_dialog(words="")

    def test_a_blank_frame_inside_a_page(self):
        self.not_the_dialog(pages=2)

    def test_a_blank_pop_up_window_with_the_same_words(self):
        self.not_the_dialog(window="")
        self.windows = [(5, "Administrator Privileges")]
        self.not_the_dialog()

    def test_a_window_that_changes_its_title_between_the_questions(self):
        for titles in ([[(5, "Administrator Privileges")], [(5, "Mail")]], [[(5, "Mail")], [(5, "Administrator Privileges")]]):
            self.titles = titles
            with self.assertRaises(guest.Refused):
                self.take_look()

    def test_a_compositor_that_does_not_answer(self):
        self.windows = None
        self.not_the_dialog()

    def test_a_dialog_that_refused_a_password_before(self):
        for said in ("Incorrect password. Try again.", "Too many attempts. Try again in 1:00."):
            self.not_the_dialog(because="already refused", words=self.WORDS + " " + said)


class WalletsOwnQuestion(unittest.TestCase):
    """Development images only: the password goes to Wallet's own field, for the one entry that was named, once."""

    WORDS = "Confirm it's you To copy the password for Made up 1, type your login password. Login password You won't be asked again for 2 minutes in this window. Cancel Continue"
    FIELD = {"password": True, "pid": 7, "document": "http://localhost:7070/wallet?windowInstanceId=w1", "pages": 1, "name": "Login password", "words": WORDS}

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.marker = os.path.join(folder.name, "development-mode")
        pathlib.Path(self.marker).touch()
        self.pressed, self.focus, self.command, self.now, self.locked = [], [self.FIELD], SHELL, 100.0, False
        keyboard = mock.MagicMock()
        keyboard.__enter__.return_value.press = lambda code, holding=0: self.pressed.append((code, holding))
        for patch in (
                mock.patch.multiple(guest, DEV_MARKER=self.marker, Keyboard=mock.MagicMock(return_value=keyboard), check_layout=mock.DEFAULT,
                                    at_the_screen=lambda: "asha", locked_by=lambda _u: self.locked, shell_of=lambda _pid: (5, self.command),
                                    focus_of=lambda _u: self.focus.pop(0) if len(self.focus) > 1 else self.focus[0]),
                mock.patch.object(guest.pwd, "getpwnam", return_value=mock.Mock(pw_name="asha", pw_uid=1000)),
                mock.patch.object(guest.time, "sleep"), mock.patch.object(guest.time, "monotonic", side_effect=self.clock)):
            patch.start()
            self.addCleanup(patch.stop)

    def clock(self):
        self.now += 0.01
        return self.now

    def answer(self, entry="Made up 1", wait=0):
        with mock.patch.object(guest.sys, "stdin", io.StringIO("word")):
            return guest.main("wallet-prompt", "asha", base64.b64encode(json.dumps({"entry": entry, "wait": wait}).encode()).decode())

    def refused(self, because, entry="Made up 1", **changed):
        self.focus = [{**self.FIELD, **changed}]
        with self.assertRaisesRegex(guest.Refused, because):
            self.answer(entry)
        self.assertEqual(self.pressed, [])

    def test_the_password_goes_to_wallet(self):
        self.focus = [self.FIELD] * 7 + [{}]
        self.assertEqual(self.answer(), (0, "answered"))
        self.assertEqual(self.pressed, [(guest.KEY_A, guest.LEFT_CTRL), *guest.keys("word"), (guest.ENTER, 0)])

    def test_another_entry_or_another_question(self):
        self.refused("something else", entry="Made up 2")
        self.refused("something else", entry="Made up")
        self.refused("something else", entry="")
        self.refused("something else", words=self.WORDS.replace("copy the password for", "export the keyring"))
        self.refused("something else", words="Confirma que eres t\u00fa")

    def test_a_question_that_refused_a_password_before(self):
        for said in guest.WALLET_REFUSED:
            self.refused("refused a password", words=self.WORDS.replace("Cancel", said + " Cancel"))

    def test_a_wrong_password_is_not_tried_again(self):
        self.focus = [self.FIELD] * 7 + [{**self.FIELD, "words": self.WORDS + " That password isn't right."}]
        self.assertEqual(self.answer(), (1, "password-refused"))
        self.assertEqual(self.pressed.count((guest.ENTER, 0)), 1)

    def test_any_other_field_page_or_program(self):
        for changed in ({"name": "Master Passphrase"}, {"pages": 2}, {"document": "http://localhost:7070/files"}, {"document": "http://localhost:7070/wallet2"},
                        {"document": "https://example.com/wallet"}, {"document": "unknown"}, {"password": False}):
            self.focus = [{**self.FIELD, **changed}]
            self.assertEqual(self.answer(), (3, "no-question"))
        self.focus = [self.FIELD]
        for command in ([], ["/usr/bin/firefox"], [*SHELL, "--browser-mode"]):
            self.command = command
            self.assertEqual(self.answer(), (3, "no-question"))
        self.assertEqual(self.pressed, [])

    def test_the_field_loses_the_keyboard_while_typing(self):
        self.focus = [self.FIELD] * 4 + [{}]
        with self.assertRaisesRegex(guest.Refused, "lost the keyboard"):
            self.answer()
        self.assertNotIn((guest.ENTER, 0), self.pressed)

    def test_a_locked_screen_and_a_release_image(self):
        self.locked = True
        self.refused("locked")
        self.locked = False
        os.unlink(self.marker)
        self.refused("development image")


if __name__ == "__main__":
    unittest.main()
