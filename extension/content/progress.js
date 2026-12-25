/* A refresh may report state, but only playback activity can advance a saved entry. */
class PageReporter {
  constructor(connection, collect, canSave, suppressSync) {
    this.connection = connection;
    this.collect = collect;
    this.canSave = canSave;
    this.suppressSync = suppressSync;
    this.reset();
  }

  reset() {
    clearTimeout(this.timer);
    this.pendingSave = false;
    this.activityAt = 0;
    this.hasResume = false;
    this.lastSaved = "";
    this.lastTick = 0;
  }

  activity() {
    if (this.canSave()) this.activityAt = Date.now();
  }

  restored() {
    // A paused resume should not rewrite history, but its next manual rate change should.
    this.hasResume = true;
  }

  rateChanged() {
    if (this.activityAt || this.hasResume) this.activity();
  }

  tick(video) {
    if (!video.paused && video.currentTime > 0) this.activity();
    if (Date.now() - this.lastTick >= 3000) {
      this.lastTick = Date.now();
      this.schedule(0, true);
    }
  }

  schedule(delay = 0, save = false) {
    if (this.connection.suspended) return;
    // A metadata, status or volume refresh must not discard a pending seek.
    this.pendingSave ||= save;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), delay);
  }

  flush(hiding = false) {
    clearTimeout(this.timer);
    const state = this.collect();
    const signature = `${state.targetUrl}|${state.currentTime.toFixed(2)}|${state.playbackRate}`;
    const progress = Boolean((hiding || this.pendingSave) && this.activityAt &&
      this.canSave() && signature !== this.lastSaved);
    this.pendingSave = false;
    const sent = this.connection.post({
      type: "page_state", state, progress, progressAt: this.activityAt,
      suppressSync: hiding || this.suppressSync(),
    });
    if (sent && progress) this.lastSaved = signature;
    if (hiding) clearTimeout(this.timer);
  }
}
