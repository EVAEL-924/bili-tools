/* Fill missing thumbnails on demand, independently of saved playback progress. */
class CoverStore {
  constructor() {
    this.cache = {};
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.ready = chrome.storage.local.get("coverCache").then((saved) => {
      this.cache = saved.coverCache || {};
    });
  }

  async get(targetUrl) {
    const media = BiliMedia.describe(targetUrl);
    if (media?.pageKind !== "video") return "";
    await this.ready;
    const key = media.mediaId;
    const cached = this.cache[key];
    if (cached?.expires > Date.now() && BiliMedia.coverUrl(cached.url)) return cached.url;
    if (this.pending.has(key)) return this.pending.get(key);
    const task = this.read(media).then(async (url) => {
      if (!url) return "";
      this.cache[key] = { url, expires: Date.now() + 7 * 86400000 };
      this.cache = Object.fromEntries(Object.entries(this.cache).sort((a, b) => b[1].expires - a[1].expires).slice(0, 500));
      this.queue = this.queue.catch(() => {}).then(() => chrome.storage.local.set({ coverCache: this.cache }));
      await this.queue;
      return url;
    }).catch(() => "").finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  async read(media) {
    const id = media.mediaId;
    let path, params;
    if (media.mediaType === "video") {
      path = "/x/web-interface/view";
      params = /^av/i.test(id) ? { aid: id.slice(2) } : { bvid: id };
    } else {
      path = "/pgc/view/web/season";
      params = id.startsWith("ep") ? { ep_id: id.slice(2) } : { season_id: id.slice(2) };
    }
    const response = await fetch(`https://api.bilibili.com${path}?${new URLSearchParams(params)}`, {
      credentials: "omit", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return "";
    const body = await response.json();
    if (body.code !== 0) return "";
    const data = body.data || body.result || {};
    const episode = data.episodes?.find((item) => `ep${item.id}` === id);
    return BiliMedia.coverUrl(data.pic || episode?.cover || data.cover);
  }
}
