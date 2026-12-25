"""All Chromium tests load a private extension copy with loopback-only connections."""
import json
from pathlib import Path
import shutil

import pytest


@pytest.fixture
def extension(tmp_path):
    folder = tmp_path / "extension"
    shutil.copytree(Path(__file__).resolve().parents[1] / "extension", folder)
    (folder / "config.js").write_text(
        'var BILIBILI_SYNC_CONFIG = {serverUrl: "ws://127.0.0.1:8767/ws"};', encoding="utf-8"
    )
    path = folder / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["content_security_policy"]["extension_pages"] = (
        "script-src 'self'; object-src 'self'; connect-src ws://127.0.0.1:8767; img-src 'self' data:;"
    )
    path.write_text(json.dumps(manifest), encoding="utf-8")
    (folder / "qa-helper.html").write_text("<!doctype html><title>Popup QA helper</title>", encoding="utf-8")
    return folder
