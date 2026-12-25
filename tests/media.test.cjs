const assert = require("node:assert/strict");
const { test } = require("node:test");
require("../extension/routes.js");
require("../extension/media.js");
const M = globalThis.BiliMedia;
test("canonical targets keep course part and episode, discard tracking parameters", () => {
  assert.equal(
    M.canonical("https://www.bilibili.com/video/BV123/?p=1&spm_id_from=abc"),
    "https://www.bilibili.com/video/BV123/",
  );
  assert.equal(
    M.canonical("https://www.bilibili.com/video/BV123?p=12&t=54"),
    "https://www.bilibili.com/video/BV123/?p=12",
  );
  assert.equal(
    M.canonical("https://www.bilibili.com/bangumi/play/ep90849?from=search"),
    "https://www.bilibili.com/bangumi/play/ep90849",
  );
  assert.equal(
    M.describe("https://www.bilibili.com/bangumi/play/ep90849").pageKind,
    "video",
  );
  assert.equal(
    M.describe("https://live.bilibili.com/123?broadcast_type=0").pageKind,
    "live",
  );
});
test("remote navigation and saved URLs are limited to supported Bilibili targets", () => {
  for (const url of [
    "javascript:alert(1)",
    "https://bilibili.com.evil.com/video/BV123",
    "http://www.bilibili.com/video/BV123/",
    "https://example.com/video/BV123/",
    "https://www.bilibili.com/account/",
    "https://www.bilibili.com/video/BV123/../../account/",
  ])
    assert.equal(M.canonical(url), "");
});
test("multi-part courses preserve one record while updating the current part", () => {
  const page = {
    ...M.describe("https://www.bilibili.com/video/BV123/?p=1"),
    videoTitle: "数学",
    currentTime: 55,
    duration: 100,
    playbackRate: 3,
  };
  const first = M.watchEntry(page);
  const nextPage = {
    ...page,
    ...M.describe("https://www.bilibili.com/video/BV123/?p=2"),
    currentTime: 12,
  };
  assert.equal(M.findEntry([first], nextPage), first);
  const next = M.watchEntry(nextPage, first);
  assert.equal(next.id, first.id);
  assert.equal(next.part, "2");
  assert.equal(next.currentTime, 12);
});
test("collections follow different video IDs using the known course membership", () => {
  const page = {
    ...M.describe("https://www.bilibili.com/video/BV123/"),
    libraryKey: "ugc:42",
    collectionTitle: "Python 编程",
    memberIds: ["BV123", "BV456"],
    currentTime: 70,
  };
  const first = M.watchEntry(page);
  const another = {
    ...M.describe("https://www.bilibili.com/video/BV456/"),
    videoTitle: "第二讲",
    currentTime: 8,
  };
  const next = M.watchEntry(another, M.findEntry([first], another));
  assert.equal(next.id, "ugc:42");
  assert.equal(next.title, "Python 编程");
  assert.equal(next.mediaId, "BV456");
});
test("watch records normalize malformed numeric fields and reject live streams", () => {
  const page = {
    ...M.describe("https://www.bilibili.com/video/BV123/"),
    currentTime: NaN,
    duration: Infinity,
    playbackRate: 0,
  };
  const entry = M.watchEntry(page);
  assert.equal(entry.currentTime, 0);
  assert.equal(entry.duration, 0);
  assert.equal(entry.playbackRate, 0.1);
  assert.throws(() =>
    M.watchEntry(M.describe("https://live.bilibili.com/123")),
  );
});

const vm = require("node:vm");
const fs = require("node:fs");
test("local library serializes progress and removal and survives a new instance", async () => {
  let persisted = {};
  const sandbox = {
    BiliMedia: M,
    chrome: {
      storage: {
        local: {
          get: async () => structuredClone(persisted),
          set: async (value) => {
            await new Promise((resolve) => setTimeout(resolve, 2));
            persisted = structuredClone(value);
          },
        },
      },
    },
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../extension/watch-later.js"), "utf8") +
      "\nthis.Store = WatchLaterStore;",
    sandbox,
  );
  const store = new sandbox.Store(() => {});
  await store.ready;
  const page = {
    ...M.describe("https://www.bilibili.com/video/BVcourse/"),
    videoReady: true,
    currentTime: 10,
    duration: 100,
    videoTitle: "Course",
  };
  await store.update(page, true);
  const reloaded = new sandbox.Store(() => {});
  await reloaded.ready;
  assert.equal(reloaded.entries[0].currentTime, 10);
  await Promise.all([
    store.update({ ...page, currentTime: 20 }),
    store.remove(page.libraryKey),
    store.update({ ...page, currentTime: 30 }),
  ]);
  assert.equal(store.entries.length, 0);
  assert.equal(persisted.library.length, 0);
});

test("shared route fixtures match canonical targets and library identities", () => {
  for (const {raw, ...expected} of require("./fixtures/media-routes.json")) {
    const route = M.describe(raw);
    if (!expected.targetUrl) {
      assert.equal(route, null, raw);
      continue;
    }
    for (const [key, value] of Object.entries(expected))
      assert.equal(route[key], value, raw);
    assert.equal(M.canonical(route.targetUrl), route.targetUrl);
  }
});
