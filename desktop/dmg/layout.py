# /// script
# requires-python = ">=3.10"
# dependencies = ["ds_store==1.3.4", "mac_alias==2.2.4"]
# ///
"""Writes layout.DS_Store, which tells Finder how to show the Mac download's window.
Run it after a change to the positions:  uv run --script desktop/dmg/layout.py
The result is committed, so a release needs neither this script nor its two libraries."""
import datetime
import pathlib

from ds_store import DSStore
from mac_alias import ALIAS_FIXED_DISK, ALIAS_KIND_FILE, Alias, TargetInfo, VolumeInfo

HERE = pathlib.Path(__file__).parent
VOLUME = "ComfyUI MCP"
PICTURE = ".background.tiff"

# Finder looks the picture up by the names of the volume and the file. The numbers and dates of
# a real file would differ in every build, so they are left at fixed values. 2 is the top folder.
DATE = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
picture = Alias(
    volume=VolumeInfo(VOLUME, DATE, b"H+", ALIAS_FIXED_DISK, 0, b"\0\0", posix_path=f"/Volumes/{VOLUME}"),
    target=TargetInfo(ALIAS_KIND_FILE, PICTURE, 2, 0, DATE, b"\0" * 4, b"\0" * 4,
                      folder_name=VOLUME, carbon_path=f"{VOLUME}:{PICTURE}", posix_path=f"/{PICTURE}"),
).to_bytes()

out = HERE / "layout.DS_Store"
out.unlink(missing_ok=True)
with DSStore.open(str(out), "w+") as d:
    d["."]["vSrn"] = ("long", 1)
    d["."]["icvl"] = (b"type", b"icnv")
    d["."]["bwsp"] = {
        "WindowBounds": "{{200, 200}, {660, 400}}",
        "ShowToolbar": False, "ShowSidebar": False, "ContainerShowSidebar": False, "ShowTabView": False,
        "ShowStatusBar": False, "ShowPathbar": False, "PreviewPaneVisibility": False, "SidebarWidth": 0,
    }
    d["."]["icvp"] = {
        "viewOptionsVersion": 1, "backgroundType": 2, "backgroundImageAlias": picture,
        "backgroundColorRed": 1.0, "backgroundColorGreen": 1.0, "backgroundColorBlue": 1.0,
        "arrangeBy": "none", "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0,
        "scrollPositionX": 0.0, "scrollPositionY": 0.0, "showIconPreview": True, "showItemInfo": False,
        "labelOnBottom": True, "textSize": 13.0, "iconSize": 112.0,
    }
    d[f"{VOLUME}.app"]["Iloc"] = (165, 168)
    d["Applications"]["Iloc"] = (495, 168)
