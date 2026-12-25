/* Coordinate local and shared entries without sending personal playback data to the server. */
class VideoLibrary {
  constructor(state, broadcast, send) {
    this.state = state;
    this.broadcast = broadcast;
    this.send = send;
    this.epoch = 0;
    this.requests = new PendingRequests("共享列表操作超时，请重试");
    this.resumes = new ResumeQueue();
    this.local = new WatchLaterStore((entries) => {
      state.library = entries;
      broadcast();
    });
    this.shared = null;
    this.ready = Promise.all([this.local.ready, this.resumes.restore()]);
  }

  async selectServer(url, persist = false) {
    // Prepare the cache before switching. A failed storage operation must leave
    // the current connection and its view intact.
    const next = url ? new SharedWatchLaterStore((entries) => {
      if (this.shared !== next) return;
      this.state.sharedLibrary = entries;
      this.broadcast();
    }, url === this.state.defaultServerUrl ? "" : url) : null;
    await next?.ready;
    if (persist) await chrome.storage.local.set({ serverUrl: url });
    this.state.serverUrl = url;
    this.state.sharedLibrary = next?.list() || [];
    this.state.sharedError = "";
    this.shared = next;
  }

  disconnect() {
    ++this.epoch;
    this.requests.cancel(this.send, "连接已断开，请重试");
    this.state.sharedReady = false;
  }

  async replace(snapshot) {
    if (!this.shared) return;
    const epoch = this.epoch;
    try {
      await this.shared.replace(snapshot);
      if (epoch !== this.epoch) return;
      const ids = new Set(this.state.sharedLibrary.map((entry) => entry.id));
      await this.resumes.removeIf(({ scope, entry }) => scope === "shared" && !ids.has(entry.id));
      if (epoch !== this.epoch) return;
      this.state.sharedReady = this.state.connected;
      this.state.sharedError = "";
    } catch {
      if (epoch !== this.epoch) return;
      this.state.sharedReady = false;
      this.state.sharedError = "无法保存共享列表缓存";
    }
    this.broadcast();
  }

  request(message) {
    if (!this.state.connected || !this.state.sharedReady)
      throw new Error("连接共享列表后再操作");
    return this.requests.send(this.send, message);
  }

  async add(page, scope) {
    if (scope !== "shared") return this.local.update(page, true);
    if (!page?.videoReady) throw new Error("等待视频加载后再添加");
    const entry = BiliMedia.watchEntry(page);
    const store = this.shared;
    const result = await this.request({
      type: "shared_add",
      entry: {
        libraryKey: entry.id, targetUrl: entry.targetUrl, mediaIds: entry.mediaIds,
        title: entry.title, videoTitle: entry.videoTitle, episodeTitle: entry.episodeTitle,
        coverUrl: entry.coverUrl, duration: entry.duration,
      },
    });
    await store.update(page, result.entryId, entry.updatedAt);
  }

  async remove(id, scope = "local") {
    if (scope === "shared") await this.request({ type: "shared_remove", id });
    else await this.local.remove(id);
    await this.resumes.removeIf((pending) => pending.entry.id === id && pending.scope === scope);
  }

  async resume(id, scope, pages) {
    const entries = scope === "shared" ? this.state.sharedLibrary : this.state.library;
    const tabId = await this.resumes.open(entries.find((entry) => entry.id === id), scope);
    await this.resumes.deliver(pages.get(tabId));
  }

  async pageChanged(page, { progress, progressAt }) {
    await this.resumes.deliver(page);
    if (!progress || this.resumes.pending.has(page.tabId)) return;
    await Promise.all([
      this.local.update(page.state, false, progressAt),
      this.shared?.update(page.state, undefined, progressAt),
    ]);
  }
}
