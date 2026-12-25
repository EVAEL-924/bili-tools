/* Serialize edits per store. Publish only committed changes, never no-ops or failed writes. */
class LibraryStore {
  constructor(keys, onChange) {
    this.onChange = onChange;
    this.entries = [];
    this.ready = chrome.storage.local.get(keys).then((saved) => {
      this.load(saved, true);
      this.onChange(this.list());
    });
    this.queue = Promise.resolve();
  }

  edit(change) {
    const next = this.queue.then(async () => {
      await this.ready;
      const patch = change();
      if (!patch) return false;
      await chrome.storage.local.set(patch);
      this.load(patch);
      this.onChange(this.list());
      return true;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  valid(entries) {
    return Array.isArray(entries) ? entries.filter((entry) => BiliMedia.canonical(entry?.targetUrl)) : [];
  }
}

class WatchLaterStore extends LibraryStore {
  constructor(onChange) {
    super("library", onChange);
  }

  load(saved, initial) {
    this.entries = initial ? this.valid(saved.library) : saved.library;
  }

  list() {
    return this.entries;
  }

  remove(id) {
    return this.edit(() => {
      const library = this.entries.filter((entry) => entry.id !== id);
      if (library.length !== this.entries.length) return { library };
    });
  }

  update(page, explicit = false, activityAt = Date.now()) {
    if (page?.pageKind !== "video" || !page.videoReady) {
      return explicit
        ? Promise.reject(new Error("等待视频加载后再添加"))
        : Promise.resolve(false);
    }
    return this.edit(() => {
      const previous = BiliMedia.findEntry(this.entries, page);
      if (!explicit && (!previous || previous.updatedAt > activityAt)) return;
      const next = BiliMedia.watchEntry(page, previous, activityAt);
      const library = [next, ...this.entries.filter((entry) => entry.id !== next.id)];
      return { library: library.sort((a, b) => b.updatedAt - a.updatedAt) };
    });
  }
}
