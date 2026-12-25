/* Pending resumes survive a worker restart, but delivery belongs to a single document. */
class ResumeQueue {
  constructor() {
    this.pending = new Map();
    this.sent = new Map();
  }

  async restore() {
    const { pendingResumes = [] } = await chrome.storage.session.get("pendingResumes");
    for (const [id, pending] of pendingResumes)
      if (pending.expires > Date.now() && BiliMedia.canonical(pending.entry?.targetUrl))
        this.pending.set(id, pending);
  }

  save() {
    return chrome.storage.session.set({ pendingResumes: [...this.pending] });
  }

  async open(entry, scope = "local") {
    const target = BiliMedia.canonical(entry?.targetUrl);
    if (!target) throw new Error("记录不存在");
    const url = new URL(target);
    url.searchParams.set("t", String(Math.floor(BiliMedia.number(entry.currentTime))));
    const tab = await createTab(url.href);
    this.pending.set(tab.id, { entry, scope, expires: Date.now() + 60000 });
    await this.save();
    return tab.id;
  }

  removeIf(predicate) {
    let changed = false;
    for (const [id, pending] of this.pending) {
      if (!predicate(pending, id)) continue;
      this.pending.delete(id);
      this.sent.delete(id);
      changed = true;
    }
    if (changed) return this.save();
  }

  remove(tabId) {
    return this.removeIf((_, id) => id === tabId);
  }

  async deliver(page) {
    if (!page) return;
    const { tabId, state, port } = page;
    const pending = this.pending.get(tabId);
    if (!pending) return;
    const sent = this.sent.get(tabId);
    if (pending.expires <= Date.now()) return this.remove(tabId);
    if (BiliMedia.canonical(state.targetUrl) !== BiliMedia.canonical(pending.entry.targetUrl)) {
      if (sent) await this.remove(tabId);
      return;
    }
    if (sent?.port === port) return;
    const requestId = crypto.randomUUID();
    port.postMessage({ type: "resume_video", requestId, entry: pending.entry });
    this.sent.set(tabId, { port, requestId });
  }

  async finish(port, message) {
    const tabId = tabIdForPort(port);
    const sent = this.sent.get(tabId);
    if (sent?.port !== port || sent.requestId !== message.requestId) return;
    await this.remove(tabId);
    if (message.error) throw new Error(message.error);
  }
}
