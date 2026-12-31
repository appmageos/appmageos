"""Each format the disk service and Settings offer has its tool in the installed system, not only in the initrd."""
import ast
import configparser
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PACKAGE = {"mkfs.ext4": "e2fsprogs", "mkfs.btrfs": "btrfs-progs", "mkfs.xfs": "xfsprogs", "mkfs.vfat": "dosfstools",
           "mkfs.exfat": "exfatprogs", "mkfs.ntfs": "ntfsprogs"}
# Installed as a dependency of other packages.
IN_BASE = {"e2fsprogs"}


def installed_packages():
    config = configparser.RawConfigParser(strict=False, allow_no_value=True, delimiters=("=",), comment_prefixes=("#",))
    config.optionxform = str
    config.read(ROOT / "mkosi.conf")
    return set(config["Content"]["Packages"].split())


def settings_tools():
    page = (ROOT / "subsystems/web-runtime/apps/settings/src/client/components/panels/DisksPanel.js").read_text()
    choices = re.search(r'<select name="filesystem".*?</select>', page, re.S).group(0)
    return {f"mkfs.{value}" for value in re.findall(r'<option value="(\w+)"', choices)}


def service_tools():
    tree = ast.parse((ROOT / "mkosi.extra/usr/lib/appmage/appmage_disk_server/worker_handlers.py").read_text())
    return {node.value for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and re.fullmatch(r"mkfs\.\w+", node.value)}


class FormatTools(unittest.TestCase):
    def test_each_format_tool_has_its_package(self):
        packages = installed_packages() | IN_BASE
        self.assertIn("mkfs.exfat", settings_tools())
        self.assertIn("mkfs.xfs", service_tools())
        tools = settings_tools() | service_tools()
        self.assertEqual(sorted(tools - set(PACKAGE)), [], "name the package of a new format tool here")
        self.assertEqual([tool for tool in sorted(tools) if PACKAGE[tool] not in packages], [])


if __name__ == "__main__":
    unittest.main()
