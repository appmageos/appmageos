import importlib.util
import pathlib
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("instance_usb", pathlib.Path(__file__).resolve().parents[1] / "lib/instance-usb.py")
usb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usb)


class UsbHotplugTests(unittest.TestCase):
    def test_identity_is_narrow_and_canonical(self):
        self.assertEqual(usb.device_id("0408:A061"), "appmage_usb_0408_a061")
        for value in ["", "0408:a061;quit", "1:2", "../usb", "0408:a061\n"]:
            with self.assertRaises(ValueError):
                usb.device_id(value)

    def test_invalid_target_never_opens_monitor(self):
        with patch.object(usb, "Monitor") as monitor:
            with self.assertRaises(ValueError):
                usb.hotplug("/tmp/not-used", "attach", "0408:a061,hostbus=9")
            monitor.assert_not_called()

    def test_attach_verifies_device_state(self):
        with patch.object(usb, "host_device", return_value=(1, 2)), patch.object(usb, "Monitor") as factory:
            monitor = factory.return_value
            monitor.command.side_effect = ["no device", "(qemu) ", 'id "appmage_usb_0408_a061"']
            result = usb.hotplug("/tmp/owned-monitor", "attach", "0408:a061")
            self.assertTrue(result["success"])
            self.assertEqual(monitor.command.call_args_list[1].args, ("device_add usb-host,hostbus=1,hostaddr=2,id=appmage_usb_0408_a061",))
            monitor.close.assert_called_once()

    def test_detach_absent_is_idempotent(self):
        with patch.object(usb, "Monitor") as factory, patch.object(usb, "host_device") as host:
            factory.return_value.command.return_value = "no device"
            self.assertFalse(usb.hotplug("/tmp/owned-monitor", "detach", "0408:a061")["changed"])
            host.assert_not_called()

    def test_failed_attach_is_not_success(self):
        with patch.object(usb, "host_device", return_value=(1, 2)), patch.object(usb, "Monitor") as factory:
            factory.return_value.command.side_effect = ["no device", "Error: device unavailable"]
            with self.assertRaises(RuntimeError):
                usb.hotplug("/tmp/owned-monitor", "attach", "0408:a061")
            factory.return_value.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
