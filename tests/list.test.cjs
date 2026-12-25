const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
require('../extension/routes.js');
require('../extension/media.js');
const M = globalThis.BiliMedia;
// Synthetic multi-video list with a stable ID and one selected item.
const fixture = require('./fixtures/list-page.json');
const href = 'https://www.bilibili.com/list/424242/?spm_id_from=fixture&sort_field=pubtime&tid=0&oid=27182&bvid=BVtestCoast&desc=0';

test('list pages retain selected video, list filters and resume position without tracking', () => {
  const page = M.describe(href);
  assert.equal(page.pageKind, 'video');
  assert.equal(page.mediaId, 'BVtestCoast');
  assert.equal(page.libraryKey, 'list:424242:0:0');
  assert.equal(page.targetUrl, 'https://www.bilibili.com/list/424242/?bvid=BVtestCoast&oid=27182&sort_field=pubtime&desc=0');
  assert.equal(M.canonical(page.targetUrl + '&t=123'), page.targetUrl);
  const first = M.watchEntry({...page, currentTime: 123});
  const nextPage = {...M.describe(href.replace('BVtestCoast', 'BVnext').replace('27182','123')+'&p=2'), currentTime: 42};
  assert.notEqual(nextPage.targetUrl, page.targetUrl);
  assert.equal(M.findEntry([first], nextPage), first);
  const next = M.watchEntry(nextPage, first);
  assert.equal(next.id, first.id);
  assert.equal(next.mediaId, 'BVnext');
  assert.equal(next.currentTime, 42);
  assert.equal(new URL(next.targetUrl).searchParams.get('p'), '2');
  for (const other of [href+'&sid=456', href.replace('tid=0','tid=20'), href.replace('/424242/','/123/'), 'https://www.bilibili.com/video/BVtestCoast/'])
    assert.equal(M.findEntry([first], M.describe(other)), undefined);
  assert.equal(M.describe('https://www.bilibili.com/list/123/?oid=456').mediaId, 'av456');
  for (const invalid of ['https://www.bilibili.com/list/123/', 'https://www.bilibili.com/list/123/?bvid=bad', 'https://www.bilibili.com/list/123/?oid=-1']) assert.equal(M.describe(invalid), null);
});

test('list metadata supplies title and cover, and rejects stale data after query-only navigation', () => {
  const handlers = {}, messages = [];
  const win = {__INITIAL_STATE__: structuredClone(fixture), addEventListener:(name,fn)=>handlers[name]=fn, postMessage:value=>messages.push(value)};
  const location = new URL(href);
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/page-metadata.js'),'utf8'), { window:win, location, URL, document:{querySelector:()=>null}});
  const read = () => {handlers.message({source:win,origin:location.origin,data:{source:'bili-tools-read-metadata', href:location.href, route:M.describe(location.href)}}); return messages.at(-1).data;};
  assert.equal(read().videoTitle, fixture.videoData.title);
  assert.equal(read().coverUrl, fixture.videoData.pic);
  assert.equal(read().collectionTitle, fixture.mediaListInfo.title);
  location.pathname = '/zh-Hans' + location.pathname;
  assert.equal(read().collectionTitle, fixture.mediaListInfo.title);
  location.searchParams.set('bvid','BVnext');
  assert.equal(read().coverUrl, undefined);
  assert.equal(read().videoTitle, undefined);
  win.__INITIAL_STATE__.videoData = {bvid:'BVnext',title:'下一集',pic:'//i0.hdslb.com/next.jpg'};
  assert.equal(read().videoTitle, '下一集');
});

test('list resources request the selected part and reject a stale popup', async () => {
  const calls = [];
  const c = { URL, URLSearchParams, AbortSignal, location:{href}, window:{__INITIAL_STATE__:structuredClone(fixture)}, fetch:async url=>{
    calls.push(new URL(url)); return {ok:true,json:async()=>({code:0,data:{dash:{}}})};
  }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/resources.js'),'utf8'), c);
  const read = (target, kind) => c.BiliResources.readPage(
    {href, route: M.describe(href), requested: M.describe(target)}, kind);
  const result = await read(M.canonical(href),'download');
  assert.ok(result.playback);
  assert.equal(calls[0].searchParams.get('cid'), String(fixture.videoData.pages[0].cid));
  assert.equal(calls[0].searchParams.get('avid'), String(fixture.videoData.aid));
  assert.equal((await read(M.canonical(href),'cover')).cover, fixture.videoData.pic);
  for (const stale of [href.replace('BVtestCoast','BVnext'),href+'&p=2',href+'&sid=4'])
    assert.match((await read(stale,'download')).error,/已切换/);
  assert.equal(calls.length,1);
});
