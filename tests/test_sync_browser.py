"""Two independent Chromium profiles using a loopback service and simulated media pages."""
from contextlib import contextmanager
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import time
import wave
from urllib.request import urlopen

import pytest
from server.shared_library import SharedLibrary

playwright = pytest.importorskip("playwright.sync_api", reason="Room QA requires Playwright")


@contextmanager
def local_service(tmp_path):
    # The browser runner may use a separate Python environment from the server.
    launcher = """
import socket
import uvicorn
from server.app import app

with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    print(sock.getsockname()[1], flush=True)
    uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=[sock])
"""
    process = subprocess.Popen(
        [os.environ.get("SERVER_PYTHON", sys.executable), "-c", launcher],
        stdout=subprocess.PIPE, text=True,
        env=dict(os.environ, LIBRARY_DB=str(tmp_path / "qa.sqlite3"), UPDATES_DIR=str(tmp_path / "releases")),
    )
    try:
        line = process.stdout.readline().strip()
        if not line.isdigit():
            pytest.fail("Cannot start the local service. Set SERVER_PYTHON to the server environment.")
        port = int(line)
        for _ in range(100):
            try:
                with urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as response:
                    if json.load(response)["ok"]:
                        break
            except OSError:
                time.sleep(0.05)
        else:
            pytest.fail("Local sync service did not start")
        yield port
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def wait_for(worker, expression):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        if worker.evaluate(expression):
            return
        time.sleep(0.05)
    debug = worker.evaluate(
        "({activeTab:state.activeTabId,pages:players.pages.size,error:state.error,connected:state.connected})"
    )
    pytest.fail(f"Condition did not become true: {expression}, {debug}")


def video_fixture(request):
    # Native media state is shared between the page and the isolated content script.
    stream = io.BytesIO()
    with wave.open(stream, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(1)
        wav.setframerate(8000)
        wav.writeframes(bytes([128]) * 8000 * 240)
    silence = base64.b64encode(stream.getvalue()).decode("ascii")
    request.fulfill(content_type="text/html", body=f"""<!doctype html>
        <title>Local trip</title>
        <video id="player" muted width="640" height="360" preload="auto"
               src="data:audio/wav;base64,{silence}"></video>""")


def launch(runtime, extension, profile, name):
    ctx = runtime.chromium.launch_persistent_context(
        profile, channel="chromium", headless=True,
        args=["--no-sandbox", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
              f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
    )
    ctx.route("https://**/*", video_fixture)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    worker.evaluate("""async name => {
        await initialized;
        const open = createTab;
        createTab = async url => {
            const tab = await open("about:blank");
            // Attach the local document route before the first navigation.
            await new Promise(resolve => setTimeout(resolve, 400));
            await chrome.tabs.update(tab.id, {url});
            return tab;
        };
        await handlePopupMessage({type:"set_username",username:name});
    }""", name)
    wait_for(worker, "state.connected && state.sharedReady")
    return ctx, worker


def test_switch_servers_isolates_identical_shared_ids_and_keeps_personal_data(tmp_path, extension):
    first, second = tmp_path / "one", tmp_path / "two"
    first.mkdir()
    second.mkdir()
    url = "https://www.bilibili.com/video/BVtrip/"
    item_id = SharedLibrary(first / "qa.sqlite3").add({"targetUrl": url, "title": "Trip"})
    # Two independent servers can start from the same backup, including IDs and revisions.
    shutil.copyfile(first / "qa.sqlite3", second / "qa.sqlite3")
    with local_service(first) as a, local_service(second) as b, playwright.sync_playwright() as runtime:
        config = extension / "config.js"
        config.write_text(config.read_text().replace(":8767/", f":{a}/"))
        manifest = extension / "manifest.json"
        manifest.write_text(manifest.read_text().replace("ws://127.0.0.1:8767",
                                                         f"ws://127.0.0.1:{a} ws://127.0.0.1:{b}"))
        ctx, worker = launch(runtime, extension, tmp_path / "viewer", "Alex")
        try:
            def change(address):
                worker.evaluate('serverUrl => handlePopupMessage({type:"set_server", serverUrl})', address)
                if address:
                    wait_for(worker, "state.connected && state.sharedReady && state.sharedLibrary.length === 1")
                    assert worker.evaluate("state.sharedLibrary[0].id") == item_id

            worker.evaluate("""async url => {
                self.page = {...BiliMedia.describe(url), videoReady:true, duration:600, playbackRate:1.75,
                             currentTime:123, videoTitle:"Trip"};
                await library.add(page, "local");
                await library.shared.update(page);
                library.resumes.pending.set(77,{scope:"shared",entry:state.sharedLibrary[0]});
            }""", url)
            change(f"ws://127.0.0.1:{b}")
            assert worker.evaluate("state.serverUrl") == f"ws://127.0.0.1:{b}/ws"
            assert worker.evaluate("state.sharedLibrary[0].currentTime") == 0
            assert not worker.evaluate("library.resumes.pending.has(77)")
            worker.evaluate("library.shared.update({...page,currentTime:321})")
            change("")
            assert worker.evaluate("""!state.connected && !state.connecting && !state.serverUrl &&
                !syncConnection.socket && !state.sharedReady && !state.sharedLibrary.length && !state.users.length""")
            worker.evaluate('handlePopupMessage({type:"reconnect"})')
            worker.evaluate("library.pageChanged({state: {...page,currentTime:130}}, {progress:true})")
            assert worker.evaluate("state.library[0].currentTime") == 130
            assert worker.evaluate('chrome.storage.local.get("serverUrl")') == {"serverUrl": ""}
            change(f"ws://127.0.0.1:{a}/ws")
            assert worker.evaluate("state.sharedLibrary[0].currentTime") == 123
            assert worker.evaluate("state.sharedLibrary[0].playbackRate") == 1.75
            change(f"ws://127.0.0.1:{b}/ws")
            assert worker.evaluate("state.sharedLibrary[0].currentTime") == 321
            assert worker.evaluate("state.username") == "Alex"
        finally:
            ctx.close()


def test_isolated_profiles_share_membership_and_keep_independent_progress(tmp_path, extension):
    with local_service(tmp_path) as port, playwright.sync_playwright() as runtime:
        for file in ("config.js", "manifest.json"):
            path = extension / file
            path.write_text(path.read_text().replace("127.0.0.1:8767", f"127.0.0.1:{port}"))
        owner, host = launch(runtime, extension, tmp_path / "host", "Alex")
        guest, follower = launch(runtime, extension, tmp_path / "guest", "Emma")
        try:
            page = owner.new_page()
            page.goto("https://www.bilibili.com/zh-Hans/list/42/?bvid=BVsummer&sid=8&p=2")
            host.evaluate('handlePopupMessage({type:"get_status"})')
            wait_for(host, "state.currentPageState?.videoReady")
            page.evaluate("player.currentTime = 65; player.playbackRate = 1.5")
            wait_for(host, "state.currentPageState.currentTime === 65 && state.currentPageState.playbackRate === 1.5")
            host.evaluate('handlePopupMessage({type:"save_video",scope:"shared"})')
            wait_for(follower, "state.sharedLibrary.length === 1")
            assert host.evaluate("state.sharedLibrary[0].currentTime") == 65
            assert follower.evaluate("state.sharedLibrary[0].currentTime") == 0
            assert follower.evaluate("state.sharedLibrary[0].playbackRate") == 1
            host.evaluate('handlePopupMessage({type:"start_share"})')
            wait_for(follower, "state.users.some(user=>user.username==='Alex' && user.sharing)")
            with guest.expect_page() as opened:
                follower.evaluate('handlePopupMessage({type:"join_user",targetUsername:"Alex"})')
            watching = opened.value
            watching.wait_for_url("**/list/42/**", timeout=5000)
            assert "bvid=BVsummer" in watching.url and "sid=8" in watching.url and "p=2" in watching.url
            watching.wait_for_function("player.currentTime === 65 && player.playbackRate === 1.5", timeout=5000)
            other = owner.new_page()
            other.goto("https://www.bilibili.com/video/BVother/")
            other.wait_for_function("player.readyState >= 2")
            other.evaluate("player.currentTime = 201")
            watching.evaluate("player.currentTime = 18")
            wait_for(follower, "state.sharedLibrary[0].currentTime === 18")
            assert host.evaluate("rooms.me.state.currentTime") == 65
            host.evaluate('handlePopupMessage({type:"reconnect"})')
            page.evaluate("player.currentTime = 112")
            watching.wait_for_function("player.currentTime === 112", timeout=5000)
            page.close()
            wait_for(follower, "!rooms.me.joined && state.applyTabId === null")
            assert host.evaluate("state.shareTabId") is None
        finally:
            guest.close()
            owner.close()
