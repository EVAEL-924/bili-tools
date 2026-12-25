"""Real media events: rate precedence across navigation and audio gain output."""
import io
import json
import math
from pathlib import Path
import struct
import wave

import pytest

playwright = pytest.importorskip("playwright.sync_api", reason="Playback QA requires Playwright")
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def player(tmp_path, extension):
    stream = io.BytesIO()
    with wave.open(stream, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(44100)
        output.writeframes(b"".join(struct.pack("<h", int(1600 * math.sin(2 * math.pi * 440 * n / 44100))) for n in range(44100 * 3)))
    audio = stream.getvalue()

    def route(request):
        if ".wav" in request.request.url:
            start, end = 0, len(audio) - 1
            requested_range = request.request.headers.get("range")
            if requested_range:
                first, last = requested_range.removeprefix("bytes=").split("-")
                start, end = int(first or 0), int(last) if last else end
            headers = {"accept-ranges": "bytes"}
            if requested_range:
                headers["content-range"] = f"bytes {start}-{end}/{len(audio)}"
            request.fulfill(status=206 if requested_range else 200, content_type="audio/wav",
                            headers=headers, body=audio[start:end + 1])
        else:
            request.fulfill(content_type="text/html", body='''<!doctype html><title>Playback test</title>
                <button onclick="document.querySelector('video').play()">Play</button>
                <video src="/tone.wav" loop controls width="640" height="360"></video>''')

    with playwright.sync_playwright() as runtime:
        context = runtime.chromium.launch_persistent_context(
            tmp_path / "profile", channel="chromium", headless=True,
            args=["--no-sandbox", f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
        )
        try:
            context.route("https://**/*", route)
            worker = context.service_workers[0] if context.service_workers else context.wait_for_event("serviceworker")
            page = context.new_page()
            page.goto("https://www.bilibili.com/video/BVtest/")
            page.wait_for_function('document.querySelector("video").readyState >= 2')
            page.get_by_text("Play", exact=True).click()
            page.wait_for_timeout(600)
            yield page, worker
        finally:
            context.close()


def command(worker, name, value):
    return worker.evaluate('''async ([name,value]) => {
        const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
        return await players.command(tab.id,name,value);
    }''', [name, value])


def test_latest_web_player_rate_wins_across_video_and_source_replacement(player):
    page, worker = player
    command(worker, "rate", 3)
    page.evaluate('document.querySelector("video").playbackRate = 1')
    page.wait_for_timeout(150)
    page.evaluate('''() => {
        history.pushState({}, "", "/video/BVnext/");
        document.querySelector("video").outerHTML = '<video src="/tone.wav?next" loop controls width="640" height="360"></video>';
    }''')
    page.wait_for_function('document.querySelector("video").readyState >= 2')
    page.wait_for_timeout(700)
    assert page.evaluate('document.querySelector("video").playbackRate') == 1
    command(worker, "rate", 3)
    page.evaluate('document.querySelector("video").src = "/tone.wav?another"')
    page.wait_for_function('document.querySelector("video").readyState >= 2')
    page.wait_for_timeout(400)
    assert page.evaluate('document.querySelector("video").playbackRate') == 3


def rms(worker):
    return worker.evaluate('''async () => {
        const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
        const [result] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:async () => {
            const audio = BiliVolume.forVideo(BiliMedia.findVideo());
            if (!audio.qaMeter) {
                audio.qaMeter = audio.context.createAnalyser();
                audio.qaMeter.fftSize = 2048;
                const silent = audio.context.createGain();
                silent.gain.value = 0;
                audio.gain.connect(audio.qaMeter);
                audio.qaMeter.connect(silent).connect(audio.context.destination);
            }
            await new Promise(resolve => setTimeout(resolve,150));
            const samples = new Float32Array(audio.qaMeter.fftSize);
            audio.qaMeter.getFloatTimeDomainData(samples);
            return Math.sqrt(samples.reduce((sum,n)=>sum+n*n,0)/samples.length);
        }});
        return result.result;
    }''')


def test_volume_gain_changes_real_audio_and_native_changes_take_precedence(player):
    page, worker = player
    assert command(worker, "volume", 200)["volume"] == 200
    loud = rms(worker)
    assert command(worker, "volume", 100)["volume"] == 100
    normal = rms(worker)
    assert normal > 0.01
    assert 1.8 < loud / normal < 2.2
    assert command(worker, "volume", 0)["volume"] == 0
    assert rms(worker) < 0.0001
    command(worker, "volume", 200)
    page.evaluate('document.querySelector("video").volume = 0.4')
    page.wait_for_timeout(100)
    assert command(worker, "snapshot", None)["volume"] == 40


def test_unsupported_cross_origin_gain_does_not_change_native_volume(player):
    page, worker = player
    page.evaluate('document.querySelector("video").src = "https://media.example/tone.wav"')
    page.wait_for_function('document.querySelector("video").readyState >= 2')
    command(worker, "volume", 50)
    with pytest.raises(Exception, match="当前音源不支持"):
        command(worker, "volume", 200)
    assert page.evaluate('document.querySelector("video").volume') == 0.5


def test_list_query_navigation_controls_saves_and_resumes_in_same_list(player):
    page, worker = player
    url = "https://www.bilibili.com/list/424242/?bvid=BVtestCoast&oid=27182&sort_field=pubtime&desc=0"
    page.goto(url)
    page.wait_for_function('document.querySelector("video").readyState >= 2')
    fixture = json.loads((ROOT / "tests/fixtures/list-page.json").read_text())
    page.evaluate("state => {window.__INITIAL_STATE__ = state}", fixture)
    page.wait_for_timeout(800)
    state = command(worker, "snapshot", None)
    assert state["pageKind"] == "video" and state["videoReady"]
    assert state["videoTitle"] == fixture["videoData"]["title"]
    assert state["coverUrl"].startswith("https://i1.hdslb.com/")
    assert command(worker, "rate", 3)["playbackRate"] == 3
    page.evaluate('document.querySelector("video").currentTime=1')
    worker.evaluate('handlePopupMessage({type:"save_video"})')
    first = worker.evaluate('state.library[0]')
    assert first["targetUrl"] == url
    page.evaluate('''() => {
        history.pushState({}, "", "?bvid=BVnext&oid=123&sort_field=pubtime&desc=0");
        window.__INITIAL_STATE__.videoData = {bvid:"BVnext",title:"下一集",pic:"//i0.hdslb.com/next.jpg"};
        document.querySelector("video").currentTime=2;
    }''')
    page.wait_for_timeout(800)
    state = command(worker, "snapshot", None)
    assert state["mediaId"] == "BVnext" and state["videoTitle"] == "下一集"
    assert state["libraryKey"] == first["id"]
    page.evaluate('document.querySelector("video").currentTime=1.8')
    page.wait_for_timeout(400)
    saved = worker.evaluate('state.library')
    assert len(saved) == 1 and saved[0]["mediaId"] == "BVnext"
    assert abs(saved[0]["currentTime"] - 1.8) < 0.1
    # Chrome-created tabs can navigate before Playwright attaches its fixture routing.
    # Attach to a blank tab first so this test never requests a real site with test IDs.
    worker.evaluate('''() => {
        const originalCreateTab = createTab;
        createTab = async url => {
            const tab = await originalCreateTab('about:blank');
            await new Promise(resolve => setTimeout(resolve, 500));
            await chrome.tabs.update(tab.id, {url});
            return tab;
        };
    }''')
    with page.context.expect_page() as opened:
        worker.evaluate('id=>handlePopupMessage({type:"resume_video",id})', first["id"])
    resumed = opened.value
    resumed.wait_for_url("**/list/**")
    resumed.wait_for_function('document.querySelector("video")?.readyState >= 1', timeout=5000)
    resumed.wait_for_function('Math.abs(document.querySelector("video").currentTime-1.8)<0.1')
    assert "/list/424242/" in resumed.url and "bvid=BVnext" in resumed.url


def test_closing_paused_tab_cannot_replace_newer_progress_and_rewind_still_works(player):
    page, worker = player

    def seek(tab, seconds):
        tab.evaluate('''time => {
            const video = document.querySelector("video");
            video.pause();
            video.currentTime = time;
        }''', seconds)
        tab.wait_for_function('!document.querySelector("video").seeking')
        tab.wait_for_timeout(300)

    def saved():
        return worker.evaluate('state.library[0]')

    seek(page, 0.5)
    worker.evaluate('handlePopupMessage({type:"save_video"})')
    seek(page, 1.0)
    assert saved()["part"] == "1"
    newer = page.context.new_page()
    newer.goto("https://www.bilibili.com/video/BVtest/?p=2")
    newer.wait_for_function('document.querySelector("video").readyState >= 2')
    newer.wait_for_timeout(250)
    seek(newer, 2.2)
    assert saved()["part"] == "2"
    assert abs(saved()["currentTime"] - 2.2) < 0.1
    page.close()
    newer.wait_for_timeout(400)
    assert saved()["part"] == "2"
    assert abs(saved()["currentTime"] - 2.2) < 0.1
    seek(newer, 0.2)
    assert abs(saved()["currentTime"] - 0.2) < 0.1
