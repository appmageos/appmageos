import configparser
from pathlib import Path

cfg_path = "/var/lib/waydroid/waydroid.cfg"
config = configparser.ConfigParser()
config.optionxform = str
config.read(cfg_path)

if not config.has_section("properties"):
    config.add_section("properties")

config.remove_option("properties", "persist.waydroid.multi_window")
config.set("properties", "persist.waydroid.multi_windows", "true")
config.set("properties", "persist.waydroid.ui_mode", "desktop")
config.set("properties", "persist.waydroid.suspend", "true")

# The Technical Preview's supported VM profile uses virtio-gpu. Waydroid's
# hardware composer is not reliable on every virgl capability combination, so
# follow the upstream VM fallback and use SwiftShader only for virtio GPUs.
# Physical GPUs keep Waydroid's native accelerated renderer.
virtio_gpu = any(
    vendor.read_text(encoding="utf-8").strip().lower() == "0x1af4"
    for vendor in Path("/sys/class/drm").glob("card*/device/vendor")
    if vendor.is_file()
)
if virtio_gpu:
    config.set("properties", "ro.hardware.gralloc", "default")
    config.set("properties", "ro.hardware.egl", "swiftshader")

with open(cfg_path, "w") as f:
    config.write(f)
