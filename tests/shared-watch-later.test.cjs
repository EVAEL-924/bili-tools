const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function browser(storage = {}) {
  const changes = [];
  const context = vm.createContext({
    onChange: entries => changes.push(entries),
    URL, setTimeout,
    chrome: { storage: { local: {
      get: async () => structuredClone(storage),
      set: async (values) => { Object.assign(storage, structuredClone(values)); },
    } } },
  });
  for (const file of ["routes.js", "media.js", "watch-later.js", "shared-watch-later.js"])
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension", file), "utf8"), context);
  const store = vm.runInContext("new SharedWatchLaterStore(onChange)", context);
  return { store, storage, changes, local: context.chrome.storage.local };
}
const reference = { id: "public-id", libraryKey: "ugc:100", title: "课程", mediaIds: ["BVfirst", "BVsecond"], targetUrl: "https://www.bilibili.com/video/BVfirst/", mediaId: "BVfirst", duration: 900 };
function page(currentTime) {
  return { pageKind: "video", videoReady: true, libraryKey: "ugc:100", mediaId: "BVsecond", targetUrl: "https://www.bilibili.com/video/BVsecond/?p=3", currentTime, duration: 1200, playbackRate: 1.5 };
}
test("shared rows retain independent personal progress and survive browser restart", async () => {
  const alice = browser(), bob = browser();
  const snapshot = { revision: 1, entries: [reference] };
  await Promise.all([alice.store.replace(snapshot), bob.store.replace(snapshot)]);
  assert.equal(bob.store.list()[0].currentTime, 0);
  await Promise.all([alice.store.update(page(420)), bob.store.update(page(70))]);
  await alice.store.replace({ revision: 2, entries: [reference] });
  assert.equal(alice.store.list()[0].currentTime, 420);
  assert.equal(bob.store.list()[0].currentTime, 70);
  assert.equal(alice.store.list()[0].targetUrl, page(0).targetUrl);
  assert.equal(alice.storage.sharedEntries[0].currentTime, undefined);
  const restored = browser(alice.storage);
  await restored.store.ready;
  assert.equal(restored.store.list()[0].currentTime, 420);
});
test("deletion wins over queued progress and stale snapshots; re-add starts fresh", async () => {
  const { store, storage } = browser();
  await store.replace({ revision: 1, entries: [reference] });
  await Promise.all([store.replace({ revision: 2, entries: [] }), store.update(page(400))]);
  await store.replace({ revision: 1, entries: [reference] });
  assert.equal(store.list().length, 0);
  assert.equal(Object.keys(storage.sharedProgress).length, 0);
  await store.replace({ revision: 3, entries: [{ ...reference, id: "new-id" }] });
  assert.equal(store.list()[0].currentTime, 0);
  await store.beginConnection();
  await store.replace({ revision: 0, entries: [] });
  assert.equal(store.list().length, 0);
});

test("ignore older activity, repeated revisions and unrelated videos without notifying views", async () => {
  const {store, changes} = browser();
  const snapshot = {revision: 1, entries: [reference]};
  await store.replace(snapshot);
  await store.update(page(400), undefined, 2000);
  const previous = changes.length;
  await store.update(page(100), undefined, 1000);
  await store.replace(snapshot);
  await store.update({...page(200), mediaId: "BVother", libraryKey: "video:BVother"});
  assert.equal(changes.length, previous);
  assert.equal(store.list()[0].currentTime, 400);
  await store.update(page(5), undefined, 3000);
  assert.equal(store.list()[0].currentTime, 5);
});

test("failed writes keep the last committed snapshot and allow retrying the same revision", async () => {
  const {store, local} = browser();
  await store.replace({revision: 1, entries: [reference]});
  const write = local.set;
  local.set = async () => { throw new Error("quota"); };
  await assert.rejects(store.update(page(123)), /quota/);
  assert.equal(store.list()[0].currentTime, 0);
  await assert.rejects(store.replace({revision: 2, entries: []}), /quota/);
  assert.equal(store.list().length, 1);
  local.set = write;
  await store.replace({revision: 2, entries: []});
  assert.equal(store.list().length, 0);
});

test("a newly discovered collection member still matches after the page loses its title metadata", async () => {
  const {store} = browser();
  await store.replace({revision: 1, entries: [reference]});
  await store.update({...page(60), memberIds: ["BVfirst", "BVsecond", "BVthird"]});
  await store.update({...page(15), libraryKey: "video:BVthird", mediaId: "BVthird",
    targetUrl: "https://www.bilibili.com/video/BVthird/"});
  assert.equal(store.list()[0].mediaId, "BVthird");
  assert.equal(store.list()[0].libraryKey, "ugc:100");
  assert.equal(store.list()[0].currentTime, 15);
});
