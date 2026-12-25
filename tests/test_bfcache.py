"""Real Chromium BFCache restores, not synthetic pageshow events or reloads."""
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import wave

import pytest

playwright = pytest.importorskip("playwright.sync_api", reason="Cache QA requires Playwright")


def test_back_forward_cache_reconnects_without_extension_errors(tmp_path, extension):
    stream = io.BytesIO()
    with wave.open(stream, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(8000)
        wav.writeframes(b"\x00\x00" * 8000 * 3)
    audio = stream.getvalue()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = audio if self.path == "/tone.wav" else f'''<!doctype html>
                <title>Cache player {self.path}</title>
                <script>window.restored=false;window.loadToken=crypto.randomUUID();
                addEventListener('pageshow',event=>window.restored=event.persisted);</script>
                <h1>Cache player {self.path}</h1><a href="/second">Next page</a>
                <video controls preload="auto" src="/tone.wav"></video>'''.encode()
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav" if self.path == "/tone.wav" else "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    manifest_path = extension / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    # Serve a real local document: request interception disables some cache behavior.
    # Only the test copy gets localhost permissions; production permissions stay unchanged.
    manifest["host_permissions"].append("http://127.0.0.1/*")
    for script in manifest["content_scripts"]:
        script["matches"].append("http://127.0.0.1/*")
    manifest_path.write_text(json.dumps(manifest))
    try:
        with playwright.sync_playwright() as runtime:
            context = runtime.chromium.launch_persistent_context(
                tmp_path / "profile", channel="chromium", headless=True,
                ignore_default_args=["--disable-back-forward-cache"],
                args=["--no-sandbox", f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
            )
            try:
                worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
                errors = []
                context.on("console", lambda message: errors.append(message.text) if "Unchecked runtime.lastError" in message.text else None)
                settings = context.new_page()
                settings.goto("chrome://extensions/")
                settings.evaluate("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})")
                settings.evaluate("id=>chrome.developerPrivate.updateExtensionConfiguration({extensionId:id,errorCollection:true})", worker.url.split("/")[2])
                page = context.new_page()
                page.goto(origin + "/first")
                page.wait_for_function('document.querySelector("video").readyState >= 2')

                def command(name="snapshot", value=None):
                    # Exercise the actual port protocol on localhost; PlayerTabs.command intentionally
                    # rejects non-Bilibili URLs, independently of connection lifecycle handling.
                    return worker.evaluate('''async ([name,value]) => {
                        const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
                        const page = players.pages.get(tab.id);
                        if (!page) throw new Error('No restored content connection');
                        return await players.commands.send(page.port, {type:'tool_command',command:name,value});
                    }''', [name, value])

                page.wait_for_timeout(200)
                original = command()
                first_token = page.evaluate("loadToken")
                assert command("rate", 3)["playbackRate"] == 3
                page.get_by_role("link", name="Next page").click()
                page.wait_for_function('document.querySelector("video").readyState >= 2')
                second_token = page.evaluate("loadToken")
                for _ in range(3):
                    page.go_back(wait_until="commit")
                    page.wait_for_function("window.restored === true")
                    assert page.evaluate("loadToken") == first_token
                    assert page.title() == "Cache player /first"
                    state = command("rate", 1.5)
                    assert state["playbackRate"] == 1.5
                    assert state["pageSessionId"] == original["pageSessionId"]
                    assert state["pageUpdatedAt"] > original["pageUpdatedAt"]
                    assert worker.evaluate("players.ports.size") == 1
                    page.go_forward(wait_until="commit")
                    page.wait_for_function("window.restored === true")
                    assert page.evaluate("loadToken") == second_token
                    assert command("rate", 2)["playbackRate"] == 2
                    assert worker.evaluate("players.ports.size") == 1
                page.close()
                settings.bring_to_front()
                settings.wait_for_timeout(200)
                info = settings.evaluate("chrome.developerPrivate.getExtensionsInfo({includeDisabled:true,includeTerminated:true})")
                extension_info = next(item for item in info if item["id"] == worker.url.split("/")[2])
                assert not extension_info["runtimeErrors"], extension_info["runtimeErrors"]
                assert not errors, errors
            finally:
                context.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
