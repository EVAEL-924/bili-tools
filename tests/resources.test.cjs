const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
require("../extension/routes.js");
require("../extension/media.js");
require("../extension/resources.js");
const R = globalThis.BiliResources;
const source = fs.readFileSync(
  require.resolve("../extension/resources.js"),
  "utf8",
);
function pageContext(href, initial, fetch) {
  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortSignal,
    location: { href },
    window: { __INITIAL_STATE__: initial },
    fetch,
  });
  vm.runInContext(source, context);
  context.read = (target, ...args) => context.BiliResources.readPage(
    R.pageRequest(context.location.href, target), ...args);
  return context;
}
test("download links distinguish DASH audio/video and multi-segment combined files", () => {
  const tracks = R.parsePlayback({
    dash: {
      video: [
        {
          id: 80,
          codecid: 7,
          height: 1080,
          base_url: "http://upos.bilivideo.com/v.m4s?a=1&b=2",
        },
      ],
      audio: [
        { bandwidth: 192000, baseUrl: "https://upos.bilivideo.com/a.m4s" },
      ],
    },
  });
  assert.equal(tracks[0].kind, "video");
  assert.match(tracks[0].label, /仅画面/);
  assert.equal(tracks[0].url, "https://upos.bilivideo.com/v.m4s?a=1&b=2");
  assert.equal(tracks[1].kind, "audio");
  const combined = R.parsePlayback({
    durl: [
      { url: "https://upos.bilivideo.com/1.flv" },
      { url: "https://upos.bilivideo.com/2.flv" },
    ],
  });
  assert.equal(combined.length, 2);
  assert.match(combined[1].label, /分段 2/);
});
test("unsafe and protected resource URLs are not exposed as downloads", () => {
  for (const raw of [
    "javascript:alert(1)",
    "blob:https://www.bilibili.com/id",
    "https://bilivideo.com.evil.test/v",
    "https://user:secret@upos.bilivideo.com/v",
    "file:///etc/passwd",
  ])
    assert.equal(R.assetUrl(raw), "");
  assert.throws(() =>
    R.parsePlayback({
      is_drm: true,
      durl: [{ url: "https://upos.bilivideo.com/v" }],
    }),
  );
  assert.equal(
    R.assetUrl("//i0.hdslb.com/bfs/a.jpg@320w", true),
    "https://i0.hdslb.com/bfs/a.jpg",
  );
});
test("download requests select the current part and use page login without exposing credentials", async () => {
  const calls = [];
  const c = pageContext(
    "https://www.bilibili.com/video/BVcourse/?p=12&tracking=ignored",
    {
      videoData: {
        bvid: "BVcourse",
        aid: 123,
        pages: [
          { page: 1, cid: 101 },
          { page: 12, cid: 112 },
        ],
      },
    },
    async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ code: 0, data: { dash: {} } }) };
    },
  );
  const result = await c.read(
    "https://www.bilibili.com/video/BVcourse/?p=12",
    "download",
  );
  assert.ok(result.playback);
  assert.equal(new URL(calls[0].url).searchParams.get("cid"), "112");
  assert.equal(calls[0].options.credentials, "include");
  assert.equal(result.cookies, undefined);
  const stale = await c.read(
    "https://www.bilibili.com/video/BVcourse/",
    "download",
  );
  assert.match(stale.error, /已切换/);
  assert.equal(calls.length, 1);
});
test("navigation during a resource request discards the old result", async () => {
  const c = pageContext(
    "https://www.bilibili.com/video/BVone/",
    {
      videoData: { bvid: "BVone", aid: 1, pages: [{ page: 1, cid: 11 }] },
    },
    async () => {
      c.location.href = "https://www.bilibili.com/video/BVtwo/";
      return { ok: true, json: async () => ({ code: 0, data: { dash: {} } }) };
    },
  );
  const result = await c.read(
    "https://www.bilibili.com/video/BVone/",
    "download",
  );
  assert.match(result.error, /已切换/);
  assert.equal(result.playback, undefined);
});
test("source rational frame rates remain precise; invalid rates require identification", () => {
  assert.equal(BiliMedia.frameRate("30000/1001"), 30000 / 1001);
  assert.equal(BiliMedia.frameRate("24000/1001"), 24000 / 1001);
  for (const value of ["", null, "30/0", "abc", 0, 999])
    assert.equal(BiliMedia.frameRate(value), 0);
});

test("each track keeps only its own safe, distinct CDN alternatives", () => {
  const first = "https://a.bilivideo.com/v.m4s?token=one%2Btwo";
  const second = "https://b.bilivideo.com/v.m4s?token=three";
  const invalid = "https://evil.test/v.m4s";
  const tracks = R.parsePlayback({
    dash: {
      video: [{ baseUrl: first, backupUrl: [first, invalid, second], backup_url: [second] }],
      audio: [{ base_url: invalid, backup_url: ["//c.bilivideo.cn/a.m4s"] },
              { baseUrl: second, content_protection: { scheme: "drm" } }],
    },
    durl: [{ url: invalid, backup_url: ["https://cdn.akamaized.net/p.mp4"] }],
  });
  assert.equal(tracks.length, 3);
  const [combined, video, audio] = tracks;
  assert.equal(combined.url, "https://cdn.akamaized.net/p.mp4");
  assert.equal(video.url, first);
  assert.deepEqual(video.backups, [second]);
  assert.equal(audio.url, "https://c.bilivideo.cn/a.m4s");
  assert.throws(() => R.parsePlayback({ durl: [{ url: invalid, backup_url: [invalid] }] }));
});

test("download filenames use safe media extensions and include the selected part", () => {
  const video = { videoTitle: '../示例:视频?*|', part: "2" };
  const track = { label: "高清", kind: "video", url: "https://a.bilivideo.com/file.exe" };
  assert.match(R.filename(video, track), /^[^./\\:*?"<>|]+ P2 - 高清\.mp4$/);
  assert.match(R.filename(video, { ...track, kind: "audio" }), /\.m4a$/);
  assert.match(R.filename(video, { ...track, kind: "combined", url: "https://a.bilivideo.com/x.flv?q=4" }), /\.flv$/);
  assert.ok(Buffer.byteLength(R.filename({ videoTitle: "大".repeat(200) }, track)) < 255);
});

test("optional progressive MP4 uses the same part and does not replace DASH on failure", async () => {
  const href = "https://www.bilibili.com/video/BVcourse/?p=2";
  const dash = { video: [{ baseUrl: "https://cdn.bilivideo.com/video.m4s", height: 720 }] };
  const mp4 = { quality: 32, support_formats: [{ quality: 32, new_description: "480P" }],
                durl: [{ url: "https://cdn.bilivideo.com/both.mp4" }] };
  const calls = [];
  let primary = { dash }, extra = mp4;
  const c = pageContext(href, {
    videoData: { aid: 123, bvid: "BVcourse", pages: [{ page: 2, cid: 112 }] },
  }, async (url) => {
    const params = new URL(url).searchParams;
    calls.push([params.get("cid"), params.get("fnval")]);
    const data = params.get("fnval") === "1" ? extra : primary;
    return { ok: !!data, json: async () => ({ code: 0, data }) };
  });
  const load = async () => {
    const result = await c.read(href, "download", true);
    return R.parsePlayback(result.playback, result.combined);
  };
  const tracks = await load();
  assert.deepEqual(calls, [["112", "4048"], ["112", "1"]]);
  assert.deepEqual(tracks.map(t => t.kind), ["combined", "video"]);
  assert.match(tracks[0].label, /480P.*音画合一/);
  for (extra of [null, { ...mp4, is_drm: true }, { dash }]) {
    assert.deepEqual((await load()).map(t => t.kind), ["video"]);
  }
  calls.length = 0;
  primary = { dash, is_drm: true };
  await assert.rejects(load, /未提供/);
  assert.equal(calls.length, 1);
});

test("resources on localized pages match the selected video, part and resolved episode", async () => {
  const calls = [];
  const c = pageContext("https://www.bilibili.com/en/list/42/?bvid=BVexample&p=2&sid=4", {
    videoData: {bvid: "BVexample", aid: 77, pages: [{page: 2, cid: 987}]},
    epInfo: {id: 101, aid: 5, cid: 654}, mediaInfo: {season_id: 8},
  }, async (url) => {
    calls.push(new URL(url).searchParams.get("cid"));
    return {ok: true, json: async () => ({code: 0, data: {dash: {}}})};
  });
  const read = path => c.read("https://www.bilibili.com" + path, "download");
  assert.ok((await read("/list/42/?bvid=BVexample&sid=4&p=2")).playback);
  assert.match((await read("/video/BVexample/?p=2")).error, /切换/);
  c.location.href = "https://www.bilibili.com/zh-Hans/bangumi/play/ss8";
  assert.ok((await read("/bangumi/play/ep101")).playback);
  assert.match((await read("/bangumi/play/ep102")).error, /剧集/);
  assert.deepEqual(calls, ["987", "654"]);
});
