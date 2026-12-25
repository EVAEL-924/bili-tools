"""Read-only release endpoints. Publishing replaces latest.json atomically."""
import json
import os
from pathlib import Path
import re

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse, JSONResponse


router = APIRouter(prefix="/updates")
RELEASE_DIR = Path(os.environ.get("UPDATES_DIR", Path(__file__).resolve().parents[1] / "dist"))
PACKAGE_NAME = re.compile(r"bili-tools-(\d+(?:\.\d+){1,3})\.zip")


def latest_release():
    try:
        data = json.loads((RELEASE_DIR / "latest.json").read_text(encoding="utf-8"))
        name = f"bili-tools-{data['version']}.zip"
        if not PACKAGE_NAME.fullmatch(name) or not (RELEASE_DIR / name).is_file():
            raise ValueError
        return data, name
    except (OSError, ValueError, KeyError, TypeError):
        raise HTTPException(503, "尚未发布更新") from None


@router.get("/latest.json")
def latest():
    data, _ = latest_release()
    return JSONResponse(data, headers={"Cache-Control": "no-store"})


@router.get("/latest.zip")
def latest_package():
    _, name = latest_release()
    return FileResponse(RELEASE_DIR / name, media_type="application/zip", filename=name,
                        headers={"Cache-Control": "no-store"})


@router.get("/packages/{name}")
def package(name: str):
    if not PACKAGE_NAME.fullmatch(name) or not (RELEASE_DIR / name).is_file():
        raise HTTPException(404, "安装包不存在")
    return FileResponse(RELEASE_DIR / name, media_type="application/zip", filename=name,
                        headers={"Cache-Control": "public, max-age=31536000, immutable"})
