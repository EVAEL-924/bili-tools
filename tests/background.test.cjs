const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the actual worker, including importScripts. No test can contact the configured server.
async function worker() {
  const sent = [], opened = [], storage = {}, session = {};
  let connect, remove, lastErrors = 0;
  const area = (data) => ({
    get: async () => structuredClone(data),
    set: async (patch) => Object.assign(data, structuredClone(patch)),
  });
  const chrome = {
    runtime: {
      get lastError() { ++lastErrors; return undefined; },
      onConnect: {addListener(fn) { connect = fn; }},
    },
    tabs: {
      query: async () => [{id: 1}],
      create: async ({url}) => { opened.push(url); return {id: 10 + opened.length}; },
      onActivated: {addListener() {}},
      onRemoved: {addListener(fn) { remove = fn; }},
    },
    storage: {local: area(storage), session: area(session)},
  };
  const context = vm.createContext({
    chrome, URL, crypto: require("node:crypto"), setTimeout, clearTimeout, clearInterval,
    BILIBILI_SYNC_CONFIG: { serverUrl: "ws://127.0.0.1:1/ws" },
    importScripts(...files) {
      for (const name of files) {
        if (name === "config.js") continue;
        const file = path.join(__dirname, "../extension", name);
        vm.runInContext(fs.readFileSync(file, "utf8"), context, {filename: file});
      }
    },
  });
  context.importScripts("background.js");
  const api = vm.runInContext("({state, initialized, players, syncConnection, library})", context);
  await api.initialized;
  api.syncConnection.send = message => { sent.push(message); return true; };
  api.syncConnection.connect = () => { throw new Error("unexpected reconnect"); };
  Object.assign(api.state, {username: "Alex", connected: true});
  const port = id => {
    const p = {
      name: "bilibili-sync-content", sender: {tab: {id}, frameId: 0}, messages: [],
      onDisconnect: {addListener(fn) { p.close = fn; }},
      onMessage: {addListener(fn) { p.receive = fn; }},
      postMessage(message) { p.messages.push(structuredClone(message)); },
    };
    connect(p);
    return p;
  };
  const page = (port, sessionId, at, patch = {}) => context.handleContentMessage({
    type: "page_state",
    state: {
      ...context.BiliMedia.describe("https://www.bilibili.com/video/BVtrip/"),
      pageSessionId: sessionId, pageUpdatedAt: at, videoReady: true, ...patch,
    },
  }, port);
  return {
    ...api, sent, opened, port, page, remove, session, lastErrors: () => lastErrors,
    popup: context.handlePopupMessage, server: context.handleServerMessage, content: context.handleContentMessage,
  };
}

const host = {
  username: "Emma", ownerUsername: "Emma", roomId: "room-a", isOwner: true, sharing: true,
  state: {targetUrl: "https://www.bilibili.com/en/list/222/?bvid=BVtrip&sid=7"},
};

test("only the current owner's bound document can publish, and reconnect leaves a room intact", async () => {
  const w = await worker();
  const a = w.port(1), other = w.port(2);
  await w.page(a, "a", 100);
  await w.page(other, "other", 101);
  await w.popup({type: "start_share"});
  assert.equal(w.sent.at(-1).state.pageSessionId, "a");
  w.server({type: "users", users: [{...host, username: "Alex", ownerUsername: "Alex"}]});
  const b = w.port(1);
  await w.page(b, "b", 200);
  await w.page(other, "other", 201);
  await w.page(a, "a", 202);
  a.close();
  assert.equal(w.lastErrors(), 1);
  assert.equal(w.players.pages.get(1).port, b);
  assert.deepEqual(w.sent.filter(m => m.type === "state_update").map(m => m.state.pageSessionId), ["b"]);
  w.state.sharedError = "offline";
  await w.popup({type: "reconnect"});
  assert.equal(w.state.shareTabId, 1);
  w.remove(2);
  assert.equal(w.state.shareTabId, 1);
  w.remove(1);
  assert.equal(w.state.shareTabId, null);
  assert.equal(w.sent.at(-1).type, "stop_share");
});

test("a room update goes only to the latest document of the intended follower tab", async () => {
  const w = await worker();
  const other = w.port(1);
  await w.page(other, "other", 1);
  w.server({type: "users", users: [host, {username: "Alex"}]});
  await w.popup({type: "join_user", targetUsername: host.username});
  assert.equal(w.opened[0], "https://www.bilibili.com/list/222/?bvid=BVtrip&sid=7");
  w.server({type: "users", users: [host, {username: "Alex", joined: true,
    ownerUsername: host.username, roomId: host.roomId}]});
  const old = w.port(11);
  await w.page(old, "old", 100);
  const current = w.port(11);
  await w.page(current, "current", 101);
  old.close();
  const payload = {type: "room_state", ownerUsername: host.username, roomId: host.roomId, state: host.state};
  w.server({...payload, roomId: "stale"});
  w.server({...payload, ownerUsername: "other"});
  w.server(payload);
  const applied = port => port.messages.filter(m => m.type === "apply_room_state");
  assert.equal(applied(old).length + applied(other).length, 0);
  assert.deepEqual(applied(current).map(m => m.payload.applyPageSessionId), ["current"]);
  assert.equal(w.sent.filter(m => m.type === "state_update").length, 0);
  assert.equal(w.sent.filter(m => m.type === "request_room_state").length, 2);
  w.remove(11);
  assert.equal(w.state.applyTabId, null);
  assert.equal(w.sent.at(-1).type, "leave_room");
});

test("player replies are scoped to the exact port, including cache restoration", async () => {
  const w = await worker();
  const old = w.port(1);
  await w.page(old, "same", 100);
  const pending = w.players.command(1, "rate", 3);
  const rejected = assert.rejects(pending, /切换/);
  const current = w.port(1);
  await w.page(current, "same", 200);
  await rejected;
  const next = w.players.command(1, "snapshot");
  const reply = {type: "command_result", requestId: current.messages.at(-1).requestId, ok: true};
  await w.content({...reply, state: "old"}, old);
  await w.content({...reply, state: "current"}, current);
  assert.equal(await next, "current");
  assert.equal(w.players.commands.pending.size, 0);
});

test("a replacement document receives its own resume and late completion cannot clear it", async () => {
  const w = await worker();
  const targetUrl = "https://www.bilibili.com/video/BVtrip/";
  w.state.library = [{id: "a", targetUrl, currentTime: 59.4}];
  await w.popup({type: "resume_video", id: "a"});
  assert.equal(w.opened[0], targetUrl + "?t=59");
  const a = w.port(11), b = w.port(11);
  await w.page(a, "a", 100);
  const first = a.messages.at(-1);
  await w.page(b, "b", 101);
  await w.page(b, "b", 101);
  const next = b.messages.at(-1);
  assert.equal(b.messages.filter(m => m.type === "resume_video").length, 1);
  assert.notEqual(next.requestId, first.requestId);
  await w.content({type: "resume_done", requestId: first.requestId}, a);
  await w.content({type: "resume_done", requestId: first.requestId}, b);
  assert.equal(w.session.pendingResumes.length, 1);
  await w.content({type: "resume_done", requestId: next.requestId}, b);
  assert.equal(w.session.pendingResumes.length, 0);
});

test("shared add sends a reference only and commits personal time and speed locally", async () => {
  const w = await worker();
  w.state.sharedReady = true;
  const page = {
    pageKind: "video", videoReady: true, targetUrl: "https://www.bilibili.com/video/BVtrip/",
    mediaId: "BVtrip", currentTime: 87, duration: 234, playbackRate: 2,
    pageSessionId: "private", pageUpdatedAt: 123, libraryKey: "video:BVtrip",
  };
  const saved = w.library.add(page, "shared");
  const request = w.sent.at(-1);
  assert.equal(request.type, "shared_add");
  assert.deepEqual(Object.keys(request.entry).sort(), [
    "coverUrl", "duration", "episodeTitle", "libraryKey", "mediaIds", "targetUrl", "title", "videoTitle",
  ]);
  await w.server({type: "shared_library", revision: 1, entries: [{...request.entry, id: "abcd"}]});
  w.server({type: "shared_result", requestId: request.requestId, ok: true, entryId: "abcd"});
  await saved;
  assert.equal(w.state.sharedLibrary[0].currentTime, 87);
  assert.equal(w.state.sharedLibrary[0].playbackRate, 2);
});

test("server addresses are explicit, normalized and cannot contain credentials or query strings", async () => {
  const w = await worker();
  const attempts = [];
  w.syncConnection.connect = (username, url) => attempts.push([username, url]);
  const save = serverUrl => w.popup({type:"set_server", serverUrl});
  for (const url of [null, 1, "www.example.org", "https://example.org", "ws:///", "ws://x:99999",
      "ws://a b/ws", "ws://name:secret@example.org/ws", "wss://example.org/?key=a",
      "ws://example.org/#token", "ws://example.org/" + "a".repeat(510)]) {
    await assert.rejects(save(url), /有效的/);
  }
  assert.equal(w.state.serverUrl, "ws://127.0.0.1:1/ws");
  assert.equal(attempts.length, 0);
  await Promise.all([save("  wss://EXAMPLE.org:443  "), save("wss://example.org/ws")]);
  assert.deepEqual(attempts, [["Alex", "wss://example.org/ws"]]);
  await save("ws://[::1]:8000/room/ws");
  assert.equal(w.state.serverUrl, "ws://[::1]:8000/room/ws");
  await save("  ");
  assert.equal(w.state.serverUrl, "");
  assert.deepEqual(attempts.at(-1), ["Alex", ""]);
  assert.equal(w.state.sharedLibrary.length, 0);
  assert.equal(w.state.sharedReady, false);
});

test("a stopped server cannot retry or send late events after changing the address", () => {
  const sockets = [], timers = new Set(), messages = [], statuses = [];
  class Socket {
    constructor(url) { this.url = url; sockets.push(this); }
    addEventListener(name, callback) { this[name + "Event"] = callback; }
    close() { this.closed = true; }
  }
  const context = vm.createContext({
    URL, WebSocket: Socket,
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(timer) { timers.delete(timer); }, clearInterval() {},
    handlers: {onMessage: msg => messages.push(msg), onStatus: s => statuses.push(s), onDisconnect() {}},
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../extension/sync-connection.js"), "utf8"), context);
  const socket = vm.runInContext('new SyncConnection("wss://one.example/ws", handlers)', context);
  socket.connect("Alex");
  socket.connect("Alex", "wss://two.example/ws");
  assert.equal(sockets[0].closed, true);
  assert.equal(sockets[1].url, "wss://two.example/ws");
  sockets[0].messageEvent({data: '{"type":"login_ok"}'});
  sockets[0].closeEvent({code:1006});
  assert.equal(messages.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(socket.socket, sockets[1]);
  sockets[1].closeEvent({code:1006});
  assert.equal(timers.size, 1);
  socket.connect("Alex", "");
  assert.equal(timers.size, 0);
  assert.equal(socket.socket, null);
  assert.equal(statuses.at(-1).connecting, false);
  assert.equal(statuses.at(-1).connected, false);
  assert.equal(statuses.at(-1).error, "");
  assert.equal(sockets.length, 2);
});
