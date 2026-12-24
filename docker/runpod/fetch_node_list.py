#!/usr/bin/env python3
"""Build step: fetch the registry's list of node packs for ComfyUI Manager.

Manager loads this list at every start and needs minutes for it. Until then, on an
empty volume, it cannot install a pack by name. post_start.sh puts this copy where
Manager looks, if there is none yet; Manager then replaces it with the current one.

  fetch_node_list.py <ComfyUI version> <folder>     writes <folder>/<hash>_nodes.json

Same request and same format as comfyui_manager/common/cnr_utils.py. test_image.sh
checks that Manager really reads the file under this name.
"""
import json
import os
import sys
import time
import urllib.request

URL = "https://api.comfy.org/nodes"
LEAST = 5000            # fewer packs than this is not the whole list
# Of the publisher, Manager needs only these. Contact data does not belong in an image.
PUBLISHER = ("id", "name")


def page(n, version):
    url = f"{URL}?page={n}&limit=30&comfyui_version={version}&form_factor=git-linux"
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return json.load(r)
        except Exception as e:
            if attempt == 4:
                raise
            print(f"page {n}: {e}, trying again", flush=True)
            time.sleep(3 * (attempt + 1))


def simple_hash(text):
    value = 0
    for c in text:
        value = (value * 31 + ord(c)) % 2**32
    return value


def main():
    version, folder = sys.argv[1:]
    nodes, n, pages = {}, 1, 1
    while n <= pages:
        d = page(n, version)
        pages, total = d["totalPages"], d["total"]
        for x in d["nodes"]:
            x.setdefault("latest_version", {"version": "nightly"})
            if isinstance(x.get("publisher"), dict):
                x["publisher"] = {k: x["publisher"].get(k) for k in PUBLISHER}
            nodes[x["id"]] = x
        n += 1
    if len(nodes) < max(LEAST, total * 0.98):
        sys.exit(f"only {len(nodes)} of {total} node packs")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{simple_hash(URL)}_nodes.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"nodes": list(nodes.values())}, f, separators=(",", ":"))
    os.utime(path, (1767225600,) * 2)    # an old date, so nothing takes it for the current list
    print(f"{len(nodes)} of {total} node packs, {os.path.getsize(path)} bytes: {path}")


if __name__ == "__main__":
    main()
