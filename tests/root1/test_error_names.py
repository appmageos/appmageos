"""What D-Bus carries of Root1's refusals: the name of the reason apart from the text, never inside it."""
import pathlib
import sys
import unittest
from unittest import mock

import dbus
import dbus.service

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "mkosi.extra/usr/lib/appmage"))
from appmage_dbus_server import administrators, needed_processes  # noqa: E402


class ErrorNames(unittest.TestCase):
    def test_the_name_goes_beside_the_text(self):
        sent = []
        connection = mock.Mock(send_message=sent.append)
        call = mock.Mock(get_no_reply=lambda: False)
        for name, text in ((administrators.LAST, administrators.MESSAGE), (needed_processes.ERROR, needed_processes.MESSAGE)):
            with mock.patch.object(dbus.service, "ErrorMessage", lambda _call, *what: what):  # what goes on the bus
                dbus.service._method_reply_error(connection, call, dbus.exceptions.DBusException(text, name=name))
            self.assertEqual(sent[-1], (name, text))
            self.assertNotIn("org.appmage", text)
