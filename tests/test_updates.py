"""Release publishing, download endpoints, and real PowerShell updater transactions.

Set POWERSHELL to powershell.exe (Windows 5.1) or pwsh to run script tests.
All HTTP requests, signing keys, and extension folders in these tests are isolated.
"""
import base64
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
import zipfile

import pytest
from fastapi.testclient import TestClient

from scripts.package_extension import build, publish, signing_text
from fastapi import FastAPI
from server.updates import router
from scripts.package_extension import stage

ROOT = Path(__file__).resolve().parents[1]
POWERSHELL = os.environ.get("POWERSHELL") or shutil.which("pwsh") or shutil.which("powershell.exe")


@pytest.fixture(scope="module")
def signing_key(tmp_path_factory):
    key = tmp_path_factory.mktemp("signing") / "test.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", str(key)],
                   check=True, capture_output=True)
    return key


def set_version(folder, version):
    path = folder / "manifest.json"
    data = json.loads(path.read_text())
    data["version"] = version
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def prepare_source(folder, key, base="http://127.0.0.1:9876"):
    stage(ROOT / "extension", folder, {"update_base": base, "revision": 1}, key)
    set_version(folder, "0.8.0")
    return folder


def test_release_is_reproducible_signed_and_immutable(tmp_path, signing_key):
    source = prepare_source(tmp_path / "source", signing_key)
    (source / ".bili-update").mkdir()
    (source / ".bili-update" / "secret").write_text("not for distribution")
    first, version = build(source, tmp_path / "releases")
    original = first.read_bytes()
    assert build(source, first.parent)[0].read_bytes() == original
    metadata = publish(first, version, signing_key, "http://127.0.0.1:9876")
    public = tmp_path / "public.pem"
    subprocess.run(["openssl", "pkey", "-in", str(signing_key), "-pubout", "-out", str(public)], check=True, capture_output=True)
    signature = tmp_path / "signature"
    signature.write_bytes(base64.b64decode(metadata["signature"]))
    result = subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(public), "-signature", str(signature)], input=signing_text(metadata), capture_output=True)
    assert result.returncode == 0
    with zipfile.ZipFile(first) as z:
        assert "更新扩展.bat" in z.namelist()
        assert z.read("update.ps1").startswith(b"\xef\xbb\xbf")
        assert all(not name.startswith(".bili-update") and not name.endswith(".pem") for name in z.namelist())
        launcher = z.read("更新扩展.bat")
        assert b"DisableDelayedExpansion" in launcher and b"ExecutionPolicy Bypass" in launcher
        assert b"\r\n" in launcher and b"\n" not in launcher.replace(b"\r\n", b"")
    (source / "background.js").write_text("changed")
    with pytest.raises(ValueError, match="bump the version"):
        build(source, first.parent)
    assert first.read_bytes() == original


def test_fixed_endpoints_and_versioned_downloads(tmp_path, monkeypatch, signing_key):
    source = prepare_source(tmp_path / "source", signing_key)
    releases = tmp_path / "releases"
    monkeypatch.setattr("server.updates.RELEASE_DIR", releases)
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        assert client.get("/updates/latest.json").status_code == 503
        assert client.get("/updates/latest.zip").status_code == 503
        archive, version = build(source, releases)
        metadata = publish(archive, version, signing_key, "http://127.0.0.1:9876")
        response = client.get("/updates/latest.json")
        assert response.json() == metadata
        assert response.headers["cache-control"] == "no-store"
        assert client.get("/updates/latest.zip").content == archive.read_bytes()
        old_bytes = archive.read_bytes()
        set_version(source, "0.9.0")
        newer, version = build(source, releases)
        publish(newer, version, signing_key, "http://127.0.0.1:9876")
        assert client.get("/updates/latest.json").json()["version"] == "0.9.0"
        assert client.get("/updates/latest.zip").content == newer.read_bytes()
        assert client.get(f"/updates/packages/{archive.name}").content == old_bytes
        for name in ("private.pem", "latest.json", "bili-tools-999.zip", "bili-tools-0.8.0.zip.bak"):
            assert client.get("/updates/packages/" + name).status_code == 404
        assert client.post("/updates/latest.json", json={}).status_code == 405


@pytest.fixture
def update_env(tmp_path, signing_key):
    if not POWERSHELL:
        pytest.skip("Set POWERSHELL to run the actual updater")
    releases = tmp_path / "releases"
    releases.mkdir()
    requests = []

    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def translate_path(self, path):
            requests.append(path)
            if path == "/updates/latest.json":
                return str(releases / "latest.json")
            if path.startswith("/updates/packages/"):
                return str(releases / path.rsplit("/", 1)[1])
            return str(releases / "missing")

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{http.server_port}"
    source = prepare_source(tmp_path / "source", signing_key, base)
    installed = tmp_path / "中文 空格 [test] & ! % '" / "扩展"
    shutil.copytree(source, installed)
    set_version(installed, "0.7.0")
    (installed / "background.js").write_text("old background", encoding="utf-8")
    (installed / "obsolete.js").write_text("obsolete")
    (installed / "old-dir").mkdir()
    (installed / "old-dir" / "old.txt").write_text("old")
    (source / "课程 标题.txt").write_text("新版", encoding="utf-8")
    archive, version = build(source, releases)
    publish(archive, version, signing_key, base)
    # Stand in for Chrome's external profile: updater must never traverse it.
    profile = tmp_path / "Chrome profile"
    profile.mkdir()
    (profile / "storage.json").write_text('{"username":"Alex","local":[1],"sharedProgress":{"a":123}}')
    env = dict(source=source, installed=installed, releases=releases, archive=archive, key=signing_key,
               requests=requests, root=tmp_path, base=base, profile=profile)
    try:
        yield env
    finally:
        http.shutdown()
        http.server_close()
        thread.join(timeout=3)


def files(folder):
    return {str(p.relative_to(folder)): p.read_bytes() for p in folder.rglob("*")
            if p.is_file() and ".bili-update" not in p.relative_to(folder).parts}


def run_updater(env, override=""):
    # As in BAT, execute a copy outside the directory that will be updated.
    script = env["root"] / "runner.ps1"
    shutil.copyfile(env["installed"] / "update.ps1", script)
    if override:
        harness = env["root"] / "harness.ps1"
        harness.write_text(". $env:BILI_TEST_SCRIPT\n" + override + "\ntry { Invoke-ExtensionUpdate $env:BILI_TEST_ROOT; exit 0 } catch { Write-Host $_; exit 1 }\n", encoding="utf-8-sig")
        command = [POWERSHELL, "-NoLogo", "-NoProfile", "-File", str(harness)]
    else:
        command = [POWERSHELL, "-NoLogo", "-NoProfile", "-File", str(script), "-InstallDir", str(env["installed"])]
    return subprocess.run(command, env={**os.environ, "BILI_TEST_SCRIPT": str(script), "BILI_TEST_ROOT": str(env["installed"])},
                          capture_output=True, text=True, encoding="utf-8", timeout=30)


def assert_clean(env):
    assert not (env["installed"] / ".bili-update").exists()
    assert (env["profile"] / "storage.json").read_text() == '{"username":"Alex","local":[1],"sharedProgress":{"a":123}}'


def resign(env, **changes):
    metadata = json.loads((env["releases"] / "latest.json").read_text())
    metadata.update(changes)
    metadata["signature"] = base64.b64encode(subprocess.check_output(
        ["openssl", "dgst", "-sha256", "-sign", str(env["key"])], input=signing_text(metadata))).decode()
    (env["releases"] / "latest.json").write_text(json.dumps(metadata))


def test_update_unicode_paths_obsolete_files_and_repeat(update_env):
    env = update_env
    result = run_updater(env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "已更新到 0.8.0" in result.stdout and "重新加载" in result.stdout
    assert files(env["installed"]) == files(env["source"])
    assert_clean(env)
    env["requests"].clear()
    result = run_updater(env)
    assert result.returncode == 0 and "已是最新版" in result.stdout, result.stdout + result.stderr
    assert env["requests"] == ["/updates/latest.json"]
    assert_clean(env)


@pytest.mark.parametrize("bad", ["signature", "hash", "truncated", "offline", "traversal", "case_collision", "wrong_manifest"])
def test_bad_downloads_never_change_installation(update_env, bad):
    env = update_env
    before = files(env["installed"])
    if bad == "signature":
        data = json.loads((env["releases"] / "latest.json").read_text())
        data["sha256"] = "0" * 64
        (env["releases"] / "latest.json").write_text(json.dumps(data))
    elif bad == "hash":
        data = bytearray(env["archive"].read_bytes()); data[100] ^= 1
        env["archive"].write_bytes(data)
    elif bad == "truncated":
        env["archive"].write_bytes(env["archive"].read_bytes()[:20])
    elif bad == "offline":
        (env["releases"] / "latest.json").unlink()
    else:
        with zipfile.ZipFile(env["archive"], "a") as z:
            if bad == "traversal": z.writestr("../escape.txt", "no")
            elif bad == "case_collision": z.writestr("MANIFEST.JSON", "{}")
            else: z.writestr("unexpected.txt", "placeholder")
        if bad == "wrong_manifest":
            # Valid signed archive, but a different internal version.
            original = env["archive"].read_bytes()
            import io
            with zipfile.ZipFile(io.BytesIO(original)) as old, zipfile.ZipFile(env["archive"], "w") as new:
                for item in old.infolist():
                    data = old.read(item)
                    if item.filename == "manifest.json":
                        manifest = json.loads(data); manifest["version"] = "0.9.0"; data = json.dumps(manifest).encode()
                    new.writestr(item, data)
        resign(env, size=env["archive"].stat().st_size, sha256=hashlib.sha256(env["archive"].read_bytes()).hexdigest())
    result = run_updater(env)
    assert result.returncode != 0, result.stdout
    assert files(env["installed"]) == before
    assert not (env["installed"] / "escape.txt").exists()
    if bad == "signature": assert env["requests"] == ["/updates/latest.json"]
    assert_clean(env)


FAULT = '''
$script:RealInstall = ${function:Install-File}
$script:Failed = $false
function Install-File([string]$Source, [string]$Destination) {
    if (-not $script:Failed -and $Destination.EndsWith('content.js')) {
        $script:Failed = $true
        FAULT_ACTION
    }
    & $script:RealInstall $Source $Destination
}
'''


def test_mid_update_failure_restores_all_old_files(update_env):
    env = update_env
    before = files(env["installed"])
    result = run_updater(env, FAULT.replace("FAULT_ACTION", "throw 'simulated file lock'"))
    assert result.returncode == 1 and "已恢复原版本" in result.stdout and "simulated file lock" in result.stdout, result.stdout + result.stderr
    assert files(env["installed"]) == before
    assert_clean(env)


def test_interrupted_update_recovers_on_next_double_click(update_env):
    env = update_env
    result = run_updater(env, FAULT.replace("FAULT_ACTION", "[Environment]::Exit(19)"))
    assert result.returncode == 19, result.stdout + result.stderr
    work = env["installed"] / ".bili-update"
    assert json.loads((work / "journal.json").read_text())["phase"] == "applying"
    assert (work / "backup" / "background.js").read_text() == "old background"
    assert (env["installed"] / "update.ps1").is_file() and (env["installed"] / "更新扩展.bat").is_file()
    result = run_updater(env)
    assert result.returncode == 0 and "恢复上次未完成" in result.stdout, result.stdout + result.stderr
    assert files(env["installed"]) == files(env["source"])
    assert_clean(env)


def test_older_signed_release_does_not_downgrade(update_env):
    env = update_env
    before = files(env["installed"])
    resign(env, version="0.6.0", url=env["base"] + "/updates/packages/bili-tools-0.6.0.zip")
    result = run_updater(env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert files(env["installed"]) == before
    assert env["requests"] == ["/updates/latest.json"]
    assert_clean(env)


def test_failed_rollback_keeps_backup_and_next_run_recovers(update_env):
    env = update_env
    override = FAULT.replace("FAULT_ACTION", "throw 'simulated write failure'")
    override = override.replace("& $script:RealInstall $Source $Destination", "if ($script:Failed -and $Source.EndsWith('restore.tmp')) { throw 'simulated restore lock' }; & $script:RealInstall $Source $Destination")
    result = run_updater(env, override)
    assert result.returncode == 1 and "备份保留" in result.stdout, result.stdout + result.stderr
    work = env["installed"] / ".bili-update"
    assert (work / "backup" / "background.js").read_text() == "old background"
    result = run_updater(env)
    assert result.returncode == 0 and "恢复上次未完成" in result.stdout, result.stdout + result.stderr
    assert files(env["installed"]) == files(env["source"])
    assert_clean(env)


def test_interrupted_backup_cleanup_keeps_committed_version(update_env):
    env = update_env
    override = '''
$script:RealClear = ${function:Clear-Work}
function Clear-Work([string]$Work) {
    if ([IO.File]::Exists((Join-Path $Work 'journal.json')) -and (Read-Json (Join-Path $Work 'journal.json')).phase -eq 'committed') {
        Remove-Item -LiteralPath (Join-Path $Work 'backup') -Recurse -Force
        [Environment]::Exit(20)
    }
    & $script:RealClear $Work
}
'''
    result = run_updater(env, override)
    assert result.returncode == 20, result.stdout + result.stderr
    assert files(env["installed"]) == files(env["source"])
    result = run_updater(env)
    assert result.returncode == 0 and "已是最新版" in result.stdout, result.stdout + result.stderr
    assert_clean(env)


def test_concurrent_run_does_not_touch_active_transaction(update_env):
    import time
    env = update_env
    work = env["installed"] / ".bili-update"
    work.mkdir()
    sentinel = work / "do-not-delete"
    sentinel.write_text("active transaction")
    ready = env["root"] / "lock-ready"
    holder = env["root"] / "lock.ps1"
    holder.write_text('''$lock = [IO.File]::Open($env:BILI_TEST_LOCK, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
[IO.File]::WriteAllText($env:BILI_TEST_READY, 'ready')
Start-Sleep -Seconds 30
$lock.Dispose()
''', encoding="utf-8-sig")
    process = subprocess.Popen([POWERSHELL, "-NoLogo", "-NoProfile", "-File", str(holder)],
        env={**os.environ, "BILI_TEST_LOCK": str(work / "update.lock"), "BILI_TEST_READY": str(ready)}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        for _ in range(100):
            if ready.exists(): break
            time.sleep(.05)
        assert ready.exists()
        result = run_updater(env)
        assert result.returncode == 1 and "更新正在运行" in result.stdout, result.stdout + result.stderr
        assert sentinel.read_text() == "active transaction"
    finally:
        process.terminate()
        process.wait(timeout=5)
    result = run_updater(env)
    assert result.returncode == 0, result.stdout + result.stderr
    assert_clean(env)


@pytest.mark.parametrize("name", ["background/rooms.js", "popup/tools.js", "popup/lists.css", "requests.js"])
def test_missing_transitive_asset_prevents_packaging(tmp_path, name):
    source = tmp_path / "source"
    shutil.copytree(ROOT / "extension", source)
    (source / name).unlink()
    with pytest.raises(ValueError, match="Missing extension asset"):
        build(source, tmp_path / "archives")


def test_refuse_private_files_and_omit_local_configuration(tmp_path):
    source = tmp_path / "source"
    shutil.copytree(ROOT / "extension", source)
    (source / ".env.local").write_text("example")
    archives = tmp_path / "archives"
    for name in ["example.key", "example.pem", "library.sqlite3"]:
        path = source / name
        path.write_text("example")
        with pytest.raises(ValueError, match="Refusing to package"):
            build(source, archives)
        path.unlink()
    archive, _ = build(source, archives)
    with zipfile.ZipFile(archive) as package:
        assert ".env.local" not in package.namelist()


def test_public_package_is_local_only_and_self_contained(tmp_path):
    public = tmp_path / "public"
    stage(ROOT / "extension", public)
    archive, version = build(public, tmp_path / "releases")
    with zipfile.ZipFile(archive) as z:
        assert z.read("config.js").decode().strip() == 'var BILIBILI_SYNC_CONFIG = { serverUrl: "" };'
        assert "update.ps1" not in z.namelist() and "更新扩展.bat" not in z.namelist()
        assert json.loads(z.read("manifest.json"))["version"] == version
        assert z.read("LICENSE") == (ROOT / "LICENSE").read_bytes()
        assert "icons/lucide/LICENSE" in z.namelist()
    assert not (archive.parent / "latest.json").exists()


def test_distribution_staging_does_not_change_public_sources(tmp_path, signing_key):
    source = tmp_path / "extension"
    shutil.copytree(ROOT / "extension", source)
    before = files(source)
    custom = tmp_path / "custom"
    profile = {"update_base": "https://updates.example.org", "server_url": "wss://sync.example.org/ws", "revision": 2}
    stage(source, custom, profile, signing_key)
    assert files(source) == before
    assert json.loads((custom / "manifest.json").read_bytes())["version"].endswith(".2")
    assert profile["server_url"] in (custom / "config.js").read_text()
    assert profile["update_base"] in (custom / "update.ps1").read_text(encoding="utf-8-sig")
    (source / "extra.txt").write_text("unintended file")
    with pytest.raises(ValueError, match="Unexpected"):
        stage(source, tmp_path / "public")
    (source / "extra.txt").unlink()
    (source / "config.js").write_text((custom / "config.js").read_text())
    with pytest.raises(ValueError, match="local-only"):
        stage(source, tmp_path / "public")
