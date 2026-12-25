const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
require('../extension/routes.js');
require('../extension/media.js');
const M = globalThis.BiliMedia;

test('cover URLs only accept public Bilibili image hosts and persist with the matching video', () => {
  assert.equal(M.coverUrl('//i0.hdslb.com/bfs/archive/math.jpg'), 'https://i0.hdslb.com/bfs/archive/math.jpg');
  assert.equal(M.coverUrl('http://i1.hdslb.com/math.jpg'), 'https://i1.hdslb.com/math.jpg');
  for (const value of ['javascript:alert(1)', 'https://hdslb.com.evil.test/a.jpg', 'https://user@i0.hdslb.com/a', 'https://i0.hdslb.com:8888/a', 'data:image/svg+xml,abc']) assert.equal(M.coverUrl(value), '');
  const page = {...M.describe('https://www.bilibili.com/video/BVmath/'), coverUrl:'https://i0.hdslb.com/math.jpg', currentTime:123};
  const entry = M.watchEntry(page);
  assert.equal(entry.coverUrl, page.coverUrl);
  assert.equal(M.watchEntry({...page,coverUrl:''},entry).coverUrl, page.coverUrl);
  assert.equal(M.watchEntry({...page,...M.describe('https://www.bilibili.com/video/BVnext/'),coverUrl:''},entry).coverUrl, '');
});

test('missing-cover requests are deduplicated, cached, and never change saved progress', async () => {
  let saved={library:[{currentTime:123}],sharedProgress:{item:{currentTime:456}}},calls=[];
  const sandbox={BiliMedia:M,URLSearchParams,AbortSignal,chrome:{storage:{local:{get:async()=>structuredClone(saved),set:async value=>Object.assign(saved,structuredClone(value))}}},
    fetch:async (url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({code:0,data:{pic:'https://i0.hdslb.com/cover.jpg'}})}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/covers.js'),'utf8')+'\nthis.Store = CoverStore;',sandbox);
  const store = new sandbox.Store();
  const results = await Promise.all([store.get('https://www.bilibili.com/video/BVmath/?p=1'),store.get('https://www.bilibili.com/video/BVmath/?p=2')]);
  assert.equal(results[0],results[1]);assert.equal(calls.length,1);assert.equal(calls[0].options.credentials,'omit');
  assert.equal(await new sandbox.Store().get('https://www.bilibili.com/video/BVmath/'), results[0]);
  assert.equal(calls.length,1);
  assert.deepEqual(saved.library,[{currentTime:123}]);assert.deepEqual(saved.sharedProgress,{item:{currentTime:456}});
  assert.equal(await store.get('https://example.com/video/BVmath/'),'');assert.equal(calls.length,1);
  sandbox.fetch=async()=>({ok:true,json:async()=>({code:0,result:{cover:'https://i0.hdslb.com/season.jpg',episodes:[{id:88,cover:'https://i0.hdslb.com/ep88.jpg'}]}})});
  assert.equal(await store.get('https://www.bilibili.com/bangumi/play/ep88'),'https://i0.hdslb.com/ep88.jpg');
  sandbox.fetch=async()=>{throw new Error('offline')};
  assert.equal(await store.get('https://www.bilibili.com/video/BVoffline/'),'');
});

test('page metadata reads the current video or episode cover and drops stale route data', () => {
  const handlers={},messages=[];
  const win={__INITIAL_STATE__:{videoData:{bvid:'BVmath',pic:'//i0.hdslb.com/math.jpg',title:'Math'}},addEventListener:(name,fn)=>handlers[name]=fn,postMessage:value=>messages.push(value)};
  const location={href:'https://www.bilibili.com/video/BVmath/',pathname:'/video/BVmath/',hostname:'www.bilibili.com',origin:'https://www.bilibili.com'};
  const sandbox={window:win,location,URL,document:{querySelector:()=>null}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/page-metadata.js'),'utf8'),sandbox);
  const read=()=>{handlers.message({source:win,origin:location.origin,data:{source:'bili-tools-read-metadata', href:location.href, route:M.describe(location.href)}});return messages.at(-1).data};
  assert.equal(read().coverUrl,'//i0.hdslb.com/math.jpg');
  location.pathname='/video/BVnext/';location.href=location.origin+location.pathname;
  assert.equal(read().coverUrl,undefined);
  location.pathname='/bangumi/play/ep88';location.href=location.origin+location.pathname;
  win.__INITIAL_STATE__={epInfo:{id:88,title:'1',cover:'https://i0.hdslb.com/episode.jpg'},mediaInfo:{season_id:9,title:'Show',cover:'https://i0.hdslb.com/show.jpg'}};
  assert.equal(read().coverUrl,'https://i0.hdslb.com/episode.jpg');
});
