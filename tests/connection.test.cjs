const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');

function content(video = null) {
  const events = {}, ports = [], timers = new Map();
  let timerId = 0, errorReads = 0, now = 1000;
  const runtime = {
    get lastError() { errorReads++; return {message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.'}; },
    connect() {
      const p = {messages: [], disconnected: false,
        onMessage: {addListener(fn) {p.receive = fn;}},
        onDisconnect: {addListener(fn) {p.closed = fn;}},
        postMessage(value) {p.messages.push(value);},
        disconnect() {p.disconnected = true;},
      };
      ports.push(p); return p;
    },
  };
  const sandbox = {
    chrome: {runtime}, crypto: {randomUUID: () => 'page-session'},
    Date: {now: () => now}, URL, AbortController,
    FrameStepper: class {rate() {return 24;} dispose() {}},
    BiliVolume: {forVideo: () => ({level: () => 100})},
    location: {href:'https://www.bilibili.com/video/BVcache/', origin:'https://www.bilibili.com'},
    document: {title:'Cache test',addEventListener() {}},
    window: {addEventListener: (name, fn) => {events[name] = fn;}, postMessage() {}},
    setTimeout(fn) {const id = ++timerId; timers.set(id, fn); return id;},
    clearTimeout(id) {timers.delete(id);}, setInterval() {},
  };
  for (const script of ['routes.js', 'media.js', 'content/connection.js', 'content/progress.js'])
    vm.runInNewContext(fs.readFileSync(require.resolve('../extension/' + script),'utf8'), sandbox);
  sandbox.BiliMedia.findVideo = () => video;
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content.js'),'utf8'), sandbox);
  return {events, ports, timers, errorReads: () => errorReads, advance: () => {now += 1000;},
    flush() {const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn());}};
}

test('cache restore opens one fresh port, refreshes page timestamp and ignores late old disconnects', () => {
  const c = content(); c.flush();
  const original = c.ports[0];
  const oldTime = original.messages.at(-1).state.pageUpdatedAt;
  c.events.pagehide({persisted:true});
  assert.equal(original.disconnected, true);
  assert.equal(c.timers.size, 0);
  c.advance(); c.events.pageshow({persisted:true}); c.flush();
  assert.equal(c.ports.length, 2);
  const restored = c.ports[1];
  assert.ok(restored.messages.at(-1).state.pageUpdatedAt > oldTime);
  original.closed();
  assert.equal(c.errorReads(), 1);
  c.flush(); assert.equal(c.ports.length, 2);
  c.events.pageshow({persisted:true}); c.flush();
  assert.equal(c.ports.length, 2);
  c.events.pagehide({persisted:true});
  assert.equal(restored.disconnected, true);
  restored.closed(); c.flush();
  assert.equal(c.errorReads(), 2);
  assert.equal(c.ports.length, 2); // Frozen documents must not reconnect.
});

test('unexpected active-page disconnect still retries; initial pageshow does not duplicate connections', () => {
  const c = content(); c.flush();
  c.events.pageshow({persisted:false});
  c.ports[0].closed();
  assert.equal(c.errorReads(), 1);
  c.flush(); assert.equal(c.ports.length, 2);
  c.events.pagehide({persisted:false});
  c.flush(); assert.equal(c.ports.length, 2);
});

test('a metadata refresh preserves a pending seek and passive hides never repeat it', () => {
  let now = 1000, timer, position = 12;
  const messages = [];
  const sandbox = {
    Date: {now: () => now}, setTimeout: fn => { timer = fn; }, clearTimeout() {},
    connection: {post: value => {messages.push(value); return true;}},
    collect: () => ({targetUrl: 'video', currentTime: position, playbackRate: 1.5}),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/content/progress.js'), 'utf8') +
    '\nthis.reporter = new PageReporter(connection, collect, () => true, () => false);', sandbox);
  const reporter = sandbox.reporter;
  reporter.activity();
  reporter.schedule(100, true);
  reporter.schedule(0);
  now += 400;
  timer();
  assert.equal(messages.at(-1).progress, true);
  assert.equal(messages.at(-1).progressAt, 1000);
  reporter.flush(true);
  assert.equal(messages.at(-1).progress, false);
  assert.equal(messages.at(-1).suppressSync, true);
  position = 5;
  reporter.activity();
  reporter.flush(true);
  assert.equal(messages.at(-1).progress, true);
  assert.equal(messages.at(-1).progressAt, 1400);
  reporter.reset();
  reporter.flush(true);
  assert.equal(messages.at(-1).progress, false);
});

test('a late command from a disconnected port cannot reach the restored document', () => {
  const c = content();
  c.flush();
  c.events.pagehide({persisted: true});
  c.events.pageshow({persisted: true});
  c.flush();
  const before = c.ports[1].messages.length;
  c.ports[0].receive({type: 'tool_command', requestId: 'old', command: 'snapshot'});
  c.flush();
  assert.equal(c.ports[1].messages.length, before);
});

test('restoring the document during a resume invalidates its old delayed seek and acknowledgement', async () => {
  const handlers = {};
  const video = {
    isConnected: true, readyState: 4, currentTime: 0, duration: 90, playbackRate: 1, paused: true,
    play() {}, addEventListener(name, fn) { handlers[name] = fn; },
  };
  const c = content(video);
  const resume = (port, requestId, currentTime) => port.receive({
    type: 'resume_video', requestId,
    entry: {targetUrl: 'https://www.bilibili.com/video/BVcache/', currentTime, playbackRate: 1.5},
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  c.flush();
  resume(c.ports[0], 'old', 10);
  await settle();
  assert.equal(video.currentTime, 10);
  c.events.pagehide({persisted: true});
  c.advance();
  c.events.pageshow({persisted: true});
  const restored = c.ports[1];
  resume(restored, 'current', 47);
  await settle();
  c.flush();
  await settle();
  c.flush();
  assert.equal(video.currentTime, 47);
  assert.deepEqual(restored.messages.filter(m => m.type === 'resume_done').map(m => m.requestId), ['current']);
  assert.equal(restored.messages.at(-1).progress, false);
  video.playbackRate = 2;
  handlers.ratechange();
  c.flush();
  assert.equal(restored.messages.at(-1).progress, true);
});
