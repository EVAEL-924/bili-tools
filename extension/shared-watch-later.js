/* The server supplies references only. Merging in this browser's progress is local. */
class SharedWatchLaterStore extends LibraryStore {
  constructor(onChange, namespace = "") {
    // Keep the existing keys on the bundled server. Other servers may reuse IDs.
    const suffix = namespace ? `:${namespace}` : "";
    const entriesKey = "sharedEntries" + suffix, progressKey = "sharedProgress" + suffix;
    super([entriesKey, progressKey], onChange);
    this.entriesKey = entriesKey;
    this.progressKey = progressKey;
    this.progress = {};
    this.view = [];
    this.revision = -1;
  }

  load(saved, initial) {
    if (initial) this.entries = this.valid(saved[this.entriesKey]);
    else if (saved[this.entriesKey]) this.entries = saved[this.entriesKey];
    this.progress = saved[this.progressKey] || {};
    // The browser may have discovered more collection members than the original reference.
    this.view = this.entries.map((entry) => ({
      ...entry, currentTime: 0, playbackRate: 1,
      ...this.progress[entry.id], id: entry.id, libraryKey: entry.libraryKey,
    }));
  }

  list() {
    return this.view;
  }

  beginConnection() {
    return this.edit(() => { this.revision = -1; });
  }

  replace(snapshot) {
    return this.edit(() => {
      if (!Number.isInteger(snapshot.revision) || snapshot.revision <= this.revision ||
          !Array.isArray(snapshot.entries)) return;
      const sharedEntries = this.valid(snapshot.entries);
      const ids = new Set(sharedEntries.map((entry) => entry.id));
      const sharedProgress = Object.fromEntries(Object.entries(this.progress).filter(([id]) => ids.has(id)));
      return { [this.entriesKey]: sharedEntries, [this.progressKey]: sharedProgress };
    }).then((changed) => {
      if (changed) this.revision = snapshot.revision;
      return changed;
    });
  }

  update(page, entryId, activityAt = Date.now()) {
    if (page?.pageKind !== "video" || !page.videoReady) return Promise.resolve(false);
    return this.edit(() => {
      const entry = entryId
        ? this.view.find((item) => item.id === entryId)
        : BiliMedia.findEntry(this.view, page);
      if (!entry || (!entryId && entry.updatedAt > activityAt)) return;
      const next = BiliMedia.watchEntry(page, entry, activityAt);
      return { [this.progressKey]: { ...this.progress, [entry.id]: next } };
    });
  }
}
