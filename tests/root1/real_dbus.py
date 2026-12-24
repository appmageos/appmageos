"""Stand-ins for D-Bus services that answer in the shape of the real interface.

dbus_interfaces.xml holds the methods Root1 calls, copied from the interface descriptions the services install
(/usr/share/dbus-1/interfaces, or their introspection). A stand-in packs its arguments and its answer into a real
D-Bus message, so a value of another shape fails the test, and hands over what dbus-python makes of it: one value
or a tuple to a caller that waits, one argument per value to a reply handler."""
import pathlib
import xml.etree.ElementTree as ElementTree

from _dbus_bindings import SignalMessage

DESCRIPTION = ElementTree.parse(pathlib.Path(__file__).with_name("dbus_interfaces.xml")).getroot()


def signature(interface, method, direction):
    found = DESCRIPTION.find(f"interface[@name='{interface}']/method[@name='{method}']")
    if found is None:
        raise AssertionError(f"{interface} has no method {method} in dbus_interfaces.xml")
    return "".join(arg.get("type") for arg in found.findall("arg") if arg.get("direction", "in") == direction)


def through_the_bus(types, values):
    """VALUES as the other side of the bus gets them; TypeError or ValueError when they are not of TYPES."""
    message = SignalMessage("/x", "x.y", "Z")
    if types or values:
        message.append(*values, signature=types)
    return message.get_args_list()


def answer(interface, method, *values):
    """What a caller that waits gets."""
    got = through_the_bus(signature(interface, method, "out"), values)
    return None if not got else got[0] if len(got) == 1 else tuple(got)


class StandIn:
    """StandIn("org.freedesktop.home1.Manager", GetHomeByUID=lambda uid: ("ravi", ...)): each function gets the
    arguments and gives the answer, a list for several values. It may raise what the bus would."""

    def __init__(self, interface, **methods):
        self._interface, self._methods = interface, methods
        for method in methods:
            signature(interface, method, "in")

    def interface(self, name):  # dbus.Interface(object, name)
        assert name == self._interface, name
        return self

    def __getattr__(self, method):
        if method.startswith("_") or method not in self._methods:
            raise AttributeError(method)

        def call(*arguments, timeout=None, reply_handler=None, error_handler=None):
            through_the_bus(signature(self._interface, method, "in"), arguments)
            try:
                value = self._methods[method](*arguments)
            except Exception as problem:  # noqa: BLE001
                if error_handler is None:
                    raise
                return error_handler(problem)
            values = value if isinstance(value, list) and signature(self._interface, method, "out")[:1] != "a" else [value]
            if reply_handler is None:
                return answer(self._interface, method, *values)
            return reply_handler(*through_the_bus(signature(self._interface, method, "out"), values))
        return call
