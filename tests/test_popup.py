"""Exercise Chrome's actual toolbar popup and its automatic size calculation.

Optional: install Playwright and its Chromium browser to run this regression.
Opening popup.html in a regular tab does not exercise this behavior.
"""
import json
import time

import pytest

playwright = pytest.importorskip("playwright.sync_api", reason="Popup QA requires Playwright")
POPUP = 'chrome.extension.getViews({type: "popup"})[0]'
POPUP_WIDTH = 340


def wait_for(helper, expression):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        value = helper.evaluate(expression)
        if value:
            return value
        helper.wait_for_timeout(50)
    pytest.fail(f"Popup condition did not become true: {expression}")


def geometry(helper):
    return helper.evaluate(
        f"""() => {{
            const w = {POPUP};
            const tools = w.document.querySelector('#tools-controls');
            return {{
                width: w.innerWidth,
                height: w.innerHeight,
                bodyWidth: w.document.body.getBoundingClientRect().width,
                bodyHeight: w.document.body.getBoundingClientRect().height,
                clientWidth: w.document.documentElement.clientWidth,
                scrollWidth: w.document.documentElement.scrollWidth,
                scrollY: w.scrollY,
                toolsHeight: tools?.clientHeight,
                toolsScrollHeight: tools?.scrollHeight,
                title: w.document.title
            }};
        }}"""
    )


def assert_geometry(helper):
    size = geometry(helper)
    assert size["title"] == "Bilibili"
    assert size["bodyWidth"] == size["clientWidth"] == size["width"] == POPUP_WIDTH, size
    assert size["scrollWidth"] == POPUP_WIDTH and size["scrollY"] == 0, size
    assert 200 <= size["height"] <= 600, size
    assert size["bodyHeight"] <= size["height"], size
    if size["toolsHeight"] and size["height"] >= 510:
        assert size["toolsScrollHeight"] <= size["toolsHeight"], size
    return size


def wait_for_toolbar_geometry(helper):
    # Chrome can expose the tabs one frame before it resizes the native popup.
    wait_for(helper, f"""() => {{
        const w = {POPUP};
        return w?.document.querySelector('#tabs')?.hidden === false &&
            w.document.body.offsetHeight === w.innerHeight;
    }}""")
    return assert_geometry(helper)


def click(helper, selector):
    helper.evaluate(
        f"selector => {POPUP}.document.querySelector(selector).click()", selector
    )


def assert_navigation(helper, tab):
    # An absolutely positioned indicator spanning the whole grid can enlarge
    # Chrome's actual popup as soon as the second or third tab is selected.
    layout = helper.evaluate(f"""() => {{
        const w = {POPUP}, d = w.document;
        const nav = d.querySelector('#tabs');
        const selected = nav.querySelector('[aria-current="page"]');
        const page = d.querySelector('.page:not([inert])');
        const button = selected.getBoundingClientRect();
        const line = w.getComputedStyle(nav, '::after');
        return {{
            tab: selected.dataset.tab,
            page: page.dataset.page,
            offset: page.getBoundingClientRect().left - d.querySelector('#content').getBoundingClientRect().left,
            buttonCenter: button.left + button.width / 2,
            lineCenter: nav.getBoundingClientRect().left + parseFloat(line.left) +
                parseFloat(line.width) / 2 + new w.DOMMatrixReadOnly(line.transform).m41,
            lineHeight: parseFloat(line.height)
        }};
    }}""")
    assert layout["tab"] == layout["page"] == tab, layout
    assert abs(layout["offset"]) < 0.5, layout
    assert 0 < layout["lineHeight"] <= 4, layout
    assert abs(layout["buttonCenter"] - layout["lineCenter"]) < 0.5, layout


def popup_rect(helper, selector):
    return helper.evaluate(f"""selector => {{
        const w = {POPUP};
        const box = w.document.querySelector(selector).getBoundingClientRect();
        return [box.x, box.y, box.width, box.height];
    }}""", selector)


@pytest.mark.parametrize("screen", ["1024x600", "1800x1500"])
def test_toolbar_popup_size_through_setup_tabs_and_browser_restart(tmp_path, extension, screen):
    with playwright.sync_playwright() as runtime:
        for restarting in (False, True):
            context = runtime.chromium.launch_persistent_context(
                tmp_path / "profile",
                channel="chromium",
                headless=True,
                # A viewport override would hide the popup's sizing regression.
                viewport=None,
                args=[
                    "--no-sandbox",
                    f"--screen-info={{{screen}}}",
                    f"--disable-extensions-except={extension}",
                    f"--load-extension={extension}",
                ],
            )
            try:
                worker = (
                    context.service_workers[0]
                    if context.service_workers
                    else context.wait_for_event("serviceworker")
                )
                helper = context.new_page()
                helper.goto(worker.url.replace("background.js", "qa-helper.html"))
                worker.evaluate("chrome.action.openPopup()")
                if not restarting:
                    wait_for(helper, f"Boolean({POPUP}?.document.querySelector('.profile'))")
                    assert_geometry(helper)
                    # Submit the actual first-use form through its input handlers.
                    helper.evaluate(
                        f"""() => {{
                            const w = {POPUP};
                            const input = w.document.querySelector('#username');
                            input.value = 'Alex';
                            input.dispatchEvent(new w.Event('input', {{bubbles: true}}));
                            w.document.querySelector('#profile-form').requestSubmit();
                        }}"""
                    )
                dimensions = wait_for_toolbar_geometry(helper)
                if screen == "1024x600":
                    assert dimensions["height"] < 600
                else:
                    assert dimensions["height"] == 600
                save = popup_rect(helper, ".save-button")
                assert 0 < save[1] < save[1] + save[3] <= dimensions["height"]
                for tab in ("tools", "library", "sync", "library", "tools"):
                    click(helper, f'[data-tab="{tab}"]')
                    helper.wait_for_timeout(100)
                    assert_geometry(helper)
                    # Both in motion and at rest, Chrome must keep the same frame.
                    for moving in (True, False):
                        if not moving:
                            wait_for(helper, f"""!{POPUP}.document.getAnimations().some(
                                animation => animation.transitionProperty === 'transform')""")
                        size = geometry(helper)
                        for key in ("width", "height", "bodyHeight"):
                            assert size[key] == dimensions[key], (tab, size, dimensions)
                    assert_navigation(helper, tab)
                click(helper, "#account")
                wait_for(helper, f"!{POPUP}.document.querySelector('#settings').hidden")
                assert_geometry(helper)
                assert popup_rect(helper, "#settings") == [0, 0, 340, dimensions["height"]]
                reload = popup_rect(helper, '[data-setting="reload"]')
                assert reload[1] + reload[3] <= dimensions["height"]
                assert helper.evaluate(f"{POPUP}.document.querySelector('.settings-person b').textContent") == "Alex"
                click(helper, '[data-setting="back"]')
                helper.evaluate(f"{POPUP}.close()")
                wait_for(helper, f"!{POPUP}")
                worker.evaluate("chrome.action.openPopup()")
                reopened = wait_for_toolbar_geometry(helper)
                assert reopened["height"] == dimensions["height"], (reopened, dimensions)
            finally:
                context.close()


def check_track_layout(helper):
    bar = popup_rect(helper, "#tools-media .progress")
    title = popup_rect(helper, ".speed-section h2")
    helper.evaluate(f"""() => {{
        const w = {POPUP};
        w.originalMedia = w.document.querySelector('#tools-media .current-media');
    }}""")
    for kind, count in (("video", 13), ("audio", 3), ("video", 13)):
        click(helper, f'[data-kind="{kind}"]')
        wait_for(helper, f"{POPUP}.document.querySelectorAll('.resource-row').length === {count}")
        wait_for(helper, f"!{POPUP}.document.querySelector('.resource-list').getAnimations().length")
        assert_geometry(helper)
        assert popup_rect(helper, "#download-title")[:2] == title[:2]
        layout = helper.evaluate(f"""() => {{
            const w = {POPUP}, d = w.document;
            const list = d.querySelector('.resource-list');
            return {{
                sameMedia: w.originalMedia === d.querySelector('#tools-media .current-media'),
                mediaCount: d.querySelectorAll('#tools-panel .current-media').length,
                top: list.scrollTop, height: list.clientHeight, scrollHeight: list.scrollHeight,
                width: list.clientWidth, scrollWidth: list.scrollWidth, outerWidth: list.offsetWidth,
                scrollbar: w.getComputedStyle(list).scrollbarWidth
            }};
        }}""")
        assert layout["sameMedia"] and layout["mediaCount"] == 1, layout
        assert layout["scrollbar"] == "none" and layout["top"] == 0, layout
        assert layout["width"] == layout["scrollWidth"] == layout["outerWidth"], layout
        assert layout["height"] > 0, layout
        assert (layout["scrollHeight"] > layout["height"]) == (kind == "video"), layout
        before = popup_rect(helper, ".copy-all")
        back = popup_rect(helper, '[data-action="close_resources"]')
        helper.evaluate(f"""() => {{
            const list = {POPUP}.document.querySelector('.resource-list');
            list.scrollTop = list.scrollHeight;
        }}""")
        last = popup_rect(helper, ".resource-row:last-child")
        assert 0 <= before[1] - last[1] - last[3] <= 16
        assert popup_rect(helper, ".copy-all") == before
        assert popup_rect(helper, '[data-action="close_resources"]') == back
        assert popup_rect(helper, "#tools-media .progress") == bar
        click(helper, '[data-action="close_resources"]')
        assert popup_rect(helper, "#tools-media .progress") == bar


@pytest.mark.parametrize("mode", ["layout", "full", "range", "cancel"])
def test_toolbar_downloads(tmp_path, extension, mode):
    origin = "https://www.bilibili.com"
    cdn = "https://upos.bilivideo.com/"
    attempts = []
    waiting = []
    payload = b"local fixture bytes" * 10000

    def route(r):
        url = r.request.url
        if url.startswith(origin + "/video/"):
            r.fulfill(content_type="text/html", headers={"Referrer-Policy": "no-referrer"}, body="""
                <!doctype html><title>Example</title><video autoplay muted></video>
                <script>
                window.__INITIAL_STATE__ = {videoData:{bvid:"BVtest",aid:123,title:"Example",
                    pages:[{page:1,cid:100},{page:2,cid:200}]}};
                const canvas = document.createElement('canvas');
                document.querySelector('video').srcObject = canvas.captureStream();
                canvas.getContext('2d').fillRect(0,0,10,10);
                </script>""")
        elif "/x/player/playurl?" in url:
            assert "cid=200" in url
            data = ({"durl": [{"url": cdn + "main.mp4", "backup_url": [
                cdn + "broken.mp4", cdn + "error.mp4", cdn + "short.mp4", cdn + "ok.mp4?token=abc%2Bdef"]}]}
                if "fnval=1&" in url else {"dash": {
                    "video": [{"baseUrl": cdn + f"picture{i}.m4s", "height": 1080, "codecid": 7}
                              for i in range(12)],
                    "audio": [{"baseUrl": cdn + f"audio{b}.m4s", "bandwidth": b * 1000}
                              for b in (192, 132, 64)]}})
            r.fulfill(headers={"Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true"},
                      json={"code": 0, "data": data})
        elif url.startswith(cdn):
            attempts.append((url[len(cdn):], r.request.headers))
            if "main.mp4" in url:
                waiting.append(r)
            elif "broken.mp4" in url:
                r.abort("failed")
            elif "error.mp4" in url:
                r.fulfill(content_type="text/html", headers={"Access-Control-Allow-Origin": "*"}, body="Error")
            elif "short.mp4" in url or mode == "range":
                body = payload[:32] if "short.mp4" in url else payload
                r.fulfill(status=206, content_type="video/mp4", body=body, headers={
                    "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Range",
                    "Content-Range": f"bytes 0-{len(body)-1}/{len(payload)}",
                })
            else:
                r.fulfill(content_type="video/mp4", headers={"Access-Control-Allow-Origin": "*"}, body=payload)
        else:
            r.abort()

    with playwright.sync_playwright() as runtime:
        context = runtime.chromium.launch_persistent_context(
            tmp_path / "profile", channel="chromium", headless=True, viewport=None,
            args=["--no-sandbox", f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
        )
        try:
            context.route("https://**/*", route)
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            worker.evaluate('handlePopupMessage({type:"set_username", username:"Alex"})')
            helper = context.new_page()
            helper.goto(worker.url.replace("background.js", "qa-helper.html"))
            page = context.new_page()
            page.goto(origin + "/video/BVtest/?p=2")
            page.wait_for_function('document.querySelector("video").readyState >= 1', timeout=5000)
            worker.evaluate("chrome.action.openPopup()")
            wait_for(helper, f'''!!{POPUP}?.document.querySelector('[data-kind="video"]:enabled')''')
            if mode == "layout":
                check_track_layout(helper)
                return
            click(helper, '[data-kind="video"]')
            wait_for(helper, f'''!!{POPUP}?.document.querySelector('[data-save-track="1"]')''')
            assert_geometry(helper)
            assert "音画合一" in helper.evaluate(f"{POPUP}.document.querySelector('.resource-row').textContent")
            with page.expect_request(cdn + "main.mp4", timeout=5000):
                click(helper, '[data-save-track="0"]')
            helper.evaluate(f"{POPUP}.close()")
            wait_for(helper, f"!{POPUP}")
            if mode == "cancel":
                # Locate the button inside the isolated world's closed shadow root.
                x, y = worker.evaluate("""async () => {
                    const [tab] = await chrome.tabs.query({currentWindow:true, active:true});
                    const [{result}] = await chrome.scripting.executeScript({
                        target: {tabId:tab.id}, func: () => {
                            const button = globalThis.biliDownloads.panel.querySelector("button");
                            const box = button.getBoundingClientRect();
                            return [box.left + box.width/2, box.top + box.height/2];
                        }
                    });
                    return result;
                }""")
                with page.expect_event("requestfailed", predicate=lambda r: r.url == cdn + "main.mp4", timeout=5000):
                    page.mouse.click(x, y)
                page.wait_for_timeout(200)
                assert [path for path, _ in attempts] == ["main.mp4"]
                return
            with page.expect_download(timeout=5000) as event:
                waiting[0].fulfill(status=403, headers={"Access-Control-Allow-Origin": "*"}, body="Forbidden")
            downloaded = event.value
            assert "P2" in downloaded.suggested_filename and downloaded.suggested_filename.endswith(".mp4")
            assert downloaded.path().read_bytes() == payload
            assert [path for path, _ in attempts] == [
                "main.mp4", "broken.mp4", "error.mp4", "short.mp4", "ok.mp4?token=abc%2Bdef"]
            for _, headers in attempts:
                assert headers["referer"] == origin + "/" and headers["origin"] == origin
                assert headers["range"] == "bytes=0-"
                assert "cookie" not in headers
        finally:
            context.close()


def test_toolbar_keeps_focused_controls_scroll_and_confirms_shared_removal(tmp_path, extension):
    with playwright.sync_playwright() as runtime:
        context = runtime.chromium.launch_persistent_context(
            tmp_path / "profile", channel="chromium", headless=True, viewport=None,
            args=["--no-sandbox", "--force-prefers-reduced-motion",
                  f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
        )
        try:
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            helper = context.new_page()
            helper.goto(worker.url.replace("background.js", "qa-helper.html"))
            worker.evaluate("chrome.action.openPopup()")
            wait_for(helper, f"!!{POPUP}?.document.querySelector('#profile-form')")
            # Feed status through the real port. Keep the sample user and all updates in memory.
            worker.evaluate("""() => {
                const title = '海边的列车 ' + '很长的标题 <img id=untrusted> '.repeat(6);
                const page = {...BiliMedia.describe('https://www.bilibili.com/video/BVtrip/'),
                    pageSessionId:'fixture', videoReady:true, currentTime:55, duration:600,
                    playbackRate:1.5, videoTitle:title, title, volume:80, frameRate:60};
                coverStore.get = async () => '';
                self.removed = [];
                library.remove = async (id, scope) => { self.removed.push([id, scope]); };
                Object.assign(state, {username:'Alex',connected:true,users:[{username:'Alex'}],
                    sharedReady:true, currentPageState:page, sharedLibrary:[{...page,id:'shared'}],
                    library:Array.from({length:12}, (_,i) => ({...page, id:String(i)}))});
                self.refresh = () => { for (const port of popupPorts) postStatus(port); };
                self.refresh();
            }""")
            wait_for(helper, f"!!{POPUP}?.document.querySelector('#speed:enabled')")
            assert_geometry(helper)
            save_rect = popup_rect(helper, ".save-button")
            assert helper.evaluate(f"""() => {{
                const d = {POPUP}.document;
                return !d.querySelector('#frame-rate') && d.querySelector('[data-frame="1"]').title === "60 fps" &&
                    !d.querySelector('[data-frame="-1"]').disabled;
            }}""")
            assert helper.evaluate(f"""() => {{
                const w = {POPUP}, d = w.document;
                const title = d.querySelector('#tools-panel .media-title');
                const bar = d.querySelector('#tools-panel .progress').getBoundingClientRect();
                const cover = d.querySelector('#tools-panel .media-icon').getBoundingClientRect();
                return title.scrollWidth > title.clientWidth && w.getComputedStyle(title).textOverflow === 'ellipsis'
                    && bar.width > 0 && bar.left === title.getBoundingClientRect().left && bar.left > cover.right;
            }}""")
            helper.evaluate(f"""() => {{
                const w = {POPUP}, d = w.document;
                w.speed = d.querySelector('#speed');
                w.cover = d.querySelector('.media-icon');
                w.speed.focus();
                w.speed.value = '1.75';
                w.speed.dispatchEvent(new w.Event('input', {{bubbles:true}}));
            }}""")
            worker.evaluate("state.currentPageState.currentTime = 90; self.refresh()")
            wait_for(helper, f"{POPUP}.document.querySelector('.meta').textContent.includes('1:30')")
            assert helper.evaluate(f"""() => {{
                const w = {POPUP}, d = w.document;
                return d.activeElement === w.speed && w.speed.value === '1.75' &&
                    w.cover === d.querySelector('.media-icon') && !d.querySelector('#untrusted') &&
                    d.querySelector('#library-panel').childElementCount === 0;
            }}""")
            click(helper, '[data-tab="library"]')
            assert helper.evaluate(f"""() => {{
                const w = {POPUP}, d = w.document;
                return w.matchMedia('(prefers-reduced-motion: reduce)').matches &&
                    w.getComputedStyle(d.querySelector('#tabs'), '::after').transitionDuration === '0s' &&
                    w.getComputedStyle(d.querySelector('#pages')).transitionDuration === '0s';
            }}""")
            assert_navigation(helper, "library")
            assert helper.evaluate(f"""Array.from({POPUP}.document.querySelectorAll('.library-heading h2'),
                title => title.textContent)""") == ["本地待看", "共享待看"]
            assert_geometry(helper)
            helper.evaluate(f"""() => {{
                const w = {POPUP}, panel = w.document.querySelector('#library-panel');
                panel.scrollTop = 240;
                w.row = panel.querySelector('.library-row');
                w.scroll = panel.scrollTop;
            }}""")
            worker.evaluate("state.library[0].currentTime = 140; self.refresh()")
            wait_for(helper, f"{POPUP}.document.querySelector('.library-row .meta').textContent.includes('2:20')")
            assert helper.evaluate(f"""() => {{
                const w = {POPUP}, panel = w.document.querySelector('#library-panel');
                return w.row === panel.querySelector('.library-row') && w.scroll > 0 &&
                    panel.scrollTop === w.scroll && panel.scrollWidth <= panel.clientWidth &&
                    w.getComputedStyle(panel).scrollbarWidth === 'none';
            }}""")
            click(helper, '[data-remove="shared"]')
            wait_for(helper, f"!!{POPUP}.document.querySelector('.confirm-actions')")
            assert not worker.evaluate("self.removed")
            click(helper, '[data-action="cancel_remove"]')
            assert not worker.evaluate("self.removed")
            click(helper, '[data-remove="shared"]')
            click(helper, '[data-action="confirm_remove"]')
            wait_for(helper, f"!{POPUP}.document.querySelector('#toast').hidden")
            assert popup_rect(helper, "#toast") == save_rect
            assert worker.evaluate("self.removed") == [["shared", "shared"]]
            click(helper, '[data-tab="sync"]')
            assert_navigation(helper, "sync")
            assert_geometry(helper)
            assert helper.evaluate(f"""() => {{
                const panel = {POPUP}.document.querySelector('#sync-panel');
                return panel.querySelector('.status').tagName === 'SPAN' &&
                    panel.querySelector('[data-action="reconnect"]').hidden;
            }}""")
        finally:
            context.close()


@pytest.fixture
def toolbar(tmp_path, extension):
    with playwright.sync_playwright() as runtime:
        context = runtime.chromium.launch_persistent_context(
            tmp_path / "settings", channel="chromium", headless=True, viewport=None,
            args=["--no-sandbox", "--window-size=1280,1000", "--screen-info={1800x1500}",
                  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                  f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
        )
        try:
            # Reloading an unpacked extension requires developer mode even if
            # Chromium allowed the initial command-line load without it.
            manager = context.pages[0]
            manager.goto("chrome://extensions/")
            manager.evaluate("chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})")
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            helper = context.new_page()
            helper.goto(worker.url.replace("background.js", "qa-helper.html"))
            worker.evaluate("""async () => {
                await initialized;
                await handlePopupMessage({type:"set_server",serverUrl:""});
                await handlePopupMessage({type:"set_username",username:"Alex"});
                self.trip = {...BiliMedia.describe("https://www.bilibili.com/video/BVtrip/"),
                    videoReady:true,videoTitle:"Trip",currentTime:55,duration:600,playbackRate:1.5};
                await library.add(trip, "local");
                coverStore.get = async () => "";
                await chrome.action.openPopup();
            }""")
            wait_for(helper, f"!!{POPUP}?.document.querySelector('#speed')")
            yield context, worker, helper
        finally:
            context.close()


def test_settings_can_edit_discard_and_reload_updated_files(toolbar, extension):
    context, worker, helper = toolbar
    doc = f"{POPUP}.document"

    def control(action):
        click(helper, f'[data-setting="{action}"]')

    def fill(value):
        helper.evaluate(f"""value => {{
            const w = {POPUP}, field = w.document.querySelector('#setting-value');
            field.value = value;
            field.dispatchEvent(new w.Event('input', {{ bubbles: true }}));
        }}""", value)

    click(helper, '[data-tab="sync"]')
    wait_for(helper, f"!!{doc}.querySelector('.local-only:not([hidden])')")
    click(helper, '[data-action="configure_server"]')
    fill("https://example.org/ws")
    click(helper, '#setting-editor [type=submit]')
    wait_for(helper, f"!{doc}.querySelector('#setting-editor .inline-error').hidden")
    assert worker.evaluate("state.serverUrl") == ""
    control("cancel")
    assert helper.evaluate(f"{doc}.querySelector('#settings-confirm').open")
    control("keep")
    control("default")
    assert helper.evaluate(f"{doc}.querySelector('#setting-value').value") == "ws://127.0.0.1:8767/ws"
    click(helper, '#setting-editor [type=submit]')
    wait_for(helper, f"!{doc}.querySelector('#setting-editor').open")
    assert worker.evaluate("state.serverUrl === state.defaultServerUrl")
    control("server")
    control("clear")
    click(helper, '#setting-editor [type=submit]')
    wait_for(helper, f"{doc}.querySelector('#server-status').textContent === '仅本地'")
    wait_for(helper, f"!{doc}.querySelector('#setting-editor').open")
    control("name")
    fill("  ")
    click(helper, '#setting-editor [type=submit]')
    wait_for(helper, f"!{doc}.querySelector('#setting-editor .inline-error').hidden")
    control("shuffle")
    assert helper.evaluate(f"{doc}.querySelector('#setting-value').value.trim().length > 0")
    fill("未保存")
    control("cancel")
    assert helper.evaluate(f"{doc}.querySelector('#settings-confirm').open")
    control("accept")
    assert worker.evaluate("state.username") == "Alex"
    control("name")
    fill("  小夏   Test  ")
    worker.evaluate("broadcastStatus()")
    assert helper.evaluate(f"{doc}.querySelector('#setting-value').value") == "  小夏   Test  "
    click(helper, '#setting-editor [type=submit]')
    wait_for(helper, f"{doc}.querySelector('.settings-person b').textContent === '小夏 Test'")
    wait_for(helper, f"!{doc}.querySelector('#setting-editor').open")
    control("notes")
    notes = helper.evaluate(f"{doc}.querySelector('.settings-notes').textContent")
    assert "GitHub Releases" in notes and "更新扩展.bat" not in notes
    control("back")
    control("back")
    assert helper.evaluate(f"{doc}.querySelector('.username').textContent") == "小夏 Test"
    assert helper.evaluate(f"{doc}.querySelector('.tab.active').dataset.tab") == "sync"
    click(helper, "#account")
    control("reload")
    control("keep")
    assert not helper.evaluate(f"{doc}.querySelector('#settings-confirm').open")
    assert_geometry(helper)

    # Simulate the updater replacing the unpacked manifest. Chrome must reread
    # files without discarding the original profile, data or extension ID.
    manifest = extension / "manifest.json"
    config = json.loads(manifest.read_text(encoding="utf-8"))
    running = config["version"]
    config["version"] = "9.9.9"
    manifest.write_text(json.dumps(config), encoding="utf-8")
    previous = worker.url
    control("back")
    # A still-running older worker has no configurable server field.
    worker.evaluate("delete state.serverUrl; broadcastStatus()")
    click(helper, "#account")
    wait_for(helper, f"""{doc}.querySelector('[data-setting="reload"] .setting-value').textContent === '启用 9.9.9'""")
    assert helper.evaluate(f"{doc}.querySelector('.extension-version').textContent") == running
    assert helper.evaluate(f"""{doc}.querySelector('[data-setting="server"]').disabled""")
    assert helper.evaluate(f"{doc}.querySelector('#server-status').textContent") != "仅本地"
    control("reload")
    with context.expect_event("serviceworker", timeout=6500) as event:
        # Return from evaluate before reload closes both the popup and helper.
        helper.evaluate(f"""() => {{
            const w = {POPUP};
            w.setTimeout(() => w.document.querySelector('[data-setting="accept"]').click(), 20);
        }}""")
    new = event.value
    assert new.url == previous
    new.evaluate("initialized")
    assert new.evaluate("chrome.runtime.getManifest().version") == "9.9.9"
    assert new.evaluate("[state.username,state.serverUrl,state.library[0].currentTime]") == ["小夏 Test", "", 55]
    assert not new.evaluate("syncConnection.socket")


def test_library_insertion_moves_existing_rows_and_the_next_group(toolbar):
    _, worker, helper = toolbar
    worker.evaluate("""() => {
        const next = {...BiliMedia.describe("https://www.bilibili.com/video/BVnew/"),
            videoReady:true, videoTitle:"New", currentTime:10, duration:300};
        players.pages.set(state.activeTabId, {state:next, port:{postMessage(){}}});
        players.command = async () => next;
        state.serverUrl = state.defaultServerUrl;
        state.sharedReady = true;
        broadcastStatus();
    }""")
    doc = f"{POPUP}.document"
    click(helper, '[data-tab="library"]')
    wait_for(helper, f"!!{doc}.querySelector('.library-row')")
    helper.wait_for_timeout(280)
    assert helper.evaluate(f"""() => {{
        const w = {POPUP}, d = w.document;
        w.first = d.querySelector('.library-row');
        w.group = d.querySelector('[data-library=shared]');
        w.y0 = w.first.offsetTop;
        w.y1 = w.group.offsetTop;
        return !w.first.getAnimations().length;
    }}""")
    click(helper, '[data-scope="local"][data-action="save"]')
    wait_for(helper, f"{doc}.querySelectorAll('.library-row').length === 2")
    assert helper.evaluate(f"""() => {{
        const w = {POPUP}, first = w.document.querySelector('.library-row');
        const moved = node => node.getAnimations().some(a =>
            a.effect.getKeyframes()[0].transform.startsWith("translateY(-"));
        return first.dataset.key === "video:BVnew" && first.nextElementSibling === w.first &&
            first.getAnimations().length > 0 && moved(w.first) && moved(w.group);
    }}""")
    helper.wait_for_timeout(360)
    assert helper.evaluate(f"""() => {{
        const w = {POPUP}, h = w.document.querySelector('.library-row').offsetHeight;
        return h > 0 && Math.abs(w.first.offsetTop - w.y0 - h) <= 1 &&
            Math.abs(w.group.offsetTop - w.y1 - h) <= 1;
    }}""")
    worker.evaluate("broadcastStatus()")
    click(helper, '[data-scope="local"][data-action="save"]')
    helper.wait_for_timeout(90)
    assert helper.evaluate(f"""() => {{
        const rows = {doc}.querySelectorAll('.library-row');
        return rows.length === 2 && !rows[0].getAnimations().length;
    }}""")
