const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function player(sourceRate = 0) {
  let observe, currentTime = 0, presented = 0, total = 0;
  const video = Object.assign(new EventTarget(), {
    paused: false, seeking: false, isConnected: true, playbackRate: 3, duration: 600,
    getVideoPlaybackQuality() { return { totalVideoFrames: total }; },
    requestVideoFrameCallback(callback) { observe = callback; return 1; },
    cancelVideoFrameCallback() { observe = null; },
    pause() { this.paused = true; },
  });
  Object.defineProperty(video, "currentTime", {
    get() { return currentTime; },
    set(value) {
      currentTime = value;
      video.dispatchEvent(new Event("seeking"));
      queueMicrotask(() => video.dispatchEvent(new Event("seeked")));
    },
  });
  const context = vm.createContext({ AbortController, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension/frame-stepper.js"), "utf8"), context);
  const stepper = new context.FrameStepper(video, () => sourceRate);
  function frame(time, count = 1, clock = time) {
    currentTime = clock;
    total += count;
    observe(0, { mediaTime: time, presentedFrames: ++presented });
  }
  return { stepper, video, frame };
}

test("source metadata wins and the displayed frame can lead the playback clock at 3×", async () => {
  const { stepper, video, frame } = player(60);
  for (let i = 0; i <= 30; i++) frame(i / 30, 1, i / 30 - 0.05);
  assert.equal(stepper.rate(), 60);
  await stepper.step(1);
  assert.ok(video.paused);
  assert.equal(video.currentTime, 1 + 1.5 / 60);
  // A newly requested seek invalidates the old displayed frame.
  video.currentTime = 9;
  await stepper.step(-1);
  assert.equal(video.currentTime, 9 - 0.5 / 60);
});

test("estimate source fps across dropped frames, rounded timestamps and seeks", async () => {
  const { stepper, video, frame } = player();
  await assert.rejects(stepper.step(1), /请先播放片刻/);
  assert.equal(video.paused, false);
  for (let i = 0; i <= 30; i++) frame(Math.round(i * 2 / 120 * 1000) / 1000, 2);
  assert.ok(Math.abs(stepper.rate() - 120) < 0.001);
  video.dispatchEvent(new Event("seeking"));
  frame(500);
  assert.ok(Math.abs(stepper.rate() - 120) < 0.001);
  video.dispatchEvent(new Event("loadedmetadata"));
  assert.equal(stepper.rate(), 0);
  delete video.getVideoPlaybackQuality;
  for (let i = 0; i <= 10; i++) frame(i * 1001 / 24000);
  assert.ok(Math.abs(stepper.rate() - 24000 / 1001) < 0.001);
  stepper.dispose();
  await assert.rejects(stepper.step(1), /视频已切换/);
});

test("tracks with the same resolution are disambiguated by the selected quality", () => {
  const href = "https://www.bilibili.com/video/BVtrip/";
  const location = new URL(href);
  let receive, metadata;
  const window = {
    addEventListener(type, handler) { receive = handler; },
    postMessage(message) { metadata = message.data; },
    __INITIAL_STATE__: { videoData: { bvid: "BVtrip", title: "Trip" } },
    __playinfo__: { data: { quality: 116, dash: { video: [
      { id: 80, width: 1920, height: 1080, frameRate: 30 },
      { id: 116, width: 1920, height: 1080, frame_rate: "60000/1001" },
    ] } } },
  };
  const document = { querySelector() { return { videoWidth: 1920, videoHeight: 1080 }; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../extension/page-metadata.js"), "utf8"),
    { location, window, document });
  receive({ source: window, origin: location.origin, data: { source: "bili-tools-read-metadata", href,
    route: { pageKind: "video", mediaType: "video", mediaId: "BVtrip", part: "1" } } });
  assert.equal(metadata.frameRate, "60000/1001");
});
