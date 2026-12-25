/* Room membership is authoritative on the server. Only the bound tab may send or apply it. */
class RoomBindings {
  constructor(state, pages, send, onChange) {
    this.state = state;
    this.pages = pages;
    this.send = send;
    this.onChange = onChange;
    this.reset();
  }

  get me() {
    return this.state.users.find((user) => user.username === this.state.username);
  }

  reset() {
    this.session = {};
    this.clearShare();
    this.clearFollow();
  }

  clearShare() {
    clearTimeout(this.stopTimer);
    this.stopTimer = null;
    this.state.shareTabId = null;
    this.starting = false;
  }

  clearFollow() {
    this.state.applyTabId = null;
    this.joining = "";
    this.needsState = false;
  }

  start(tabId) {
    if (this.me?.joined) throw new Error("已在别人的房间中，不能开始共享");
    const page = this.pages.get(tabId);
    if (!isMediaState(page?.state)) throw new Error("请先打开 B 站视频或直播页面");
    this.clearShare();
    this.state.shareTabId = tabId;
    this.starting = true;
    if (!this.send({ type: "start_share", state: page.state })) this.clearShare();
    this.onChange();
  }

  stop() {
    if (this.state.shareTabId === null && !this.me?.sharing) return;
    this.clearShare();
    this.send({ type: "stop_share" });
    this.onChange();
  }

  async join(targetUsername) {
    const target = this.state.users.find((user) => user.username === targetUsername);
    const targetUrl = BiliMedia.canonical(target?.state?.targetUrl);
    if (!target?.sharing || !targetUrl || targetUsername === this.state.username)
      throw new Error("目标用户未共享");
    const session = this.session;
    const tab = await createTab(targetUrl);
    if (session !== this.session) return;
    if (!Number.isInteger(tab?.id)) throw new Error("无法打开新标签页");
    this.clearShare();
    this.state.applyTabId = tab.id;
    this.joining = targetUsername;
    this.needsState = true;
    if (!this.send({ type: "join_user", targetUsername })) this.clearFollow();
    this.onChange(true);
  }

  leave() {
    if (this.state.applyTabId === null && !this.me?.joined) return;
    this.clearFollow();
    this.send({ type: "leave_room" });
    this.onChange(true);
  }

  sync(failed = false) {
    const me = this.me;
    if (me?.sharing) this.starting = false;
    else if (failed || !this.starting) this.clearShare();
    if (me?.joined && (!this.joining || this.joining === me.ownerUsername))
      this.joining = "";
    else if (failed || !this.joining) this.clearFollow();
    this.requestState();
  }

  requestState() {
    if (!this.needsState || this.joining || !this.me?.joined || !this.pages.has(this.state.applyTabId)) return;
    this.needsState = !this.send({ type: "request_room_state" });
  }

  pageChanged({ page, previous }, suppressSync) {
    const { tabId, port, state } = page;
    if (tabId === this.state.shareTabId) {
      if (!isMediaState(state)) return this.scheduleStop();
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
      const me = this.me;
      if (!suppressSync && me?.isOwner && me.sharing)
        this.send({ type: "state_update", state });
    }
    if (tabId === this.state.applyTabId) {
      if (port !== previous?.port || state.pageSessionId !== previous.state.pageSessionId ||
          state.targetUrl !== previous.state.targetUrl) this.needsState = true;
      this.requestState();
    }
  }

  forward(payload) {
    const me = this.me;
    if (!me?.joined || this.joining || payload.roomId !== me.roomId ||
        payload.ownerUsername !== me.ownerUsername || payload.sourceUsername === this.state.username) return;
    const page = this.pages.get(this.state.applyTabId);
    if (page) {
      try {
        page.port.postMessage({
          type: "apply_room_state",
          payload: { ...payload, applyPageSessionId: page.state.pageSessionId },
        });
        this.needsState = false;
        return;
      } catch { /* Request fresh state when the replacement document connects. */ }
    }
    this.needsState = true;
  }

  // A navigation briefly disconnects the old document before the next one can report.
  scheduleStop() {
    const tabId = this.state.shareTabId;
    if (tabId === null || this.stopTimer) return;
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      if (this.state.shareTabId === tabId && !isMediaState(this.pages.get(tabId)?.state))
        this.stop();
    }, 3000);
  }

  removed(tabId) {
    if (tabId === this.state.shareTabId) this.stop();
    if (tabId === this.state.applyTabId) this.leave();
  }
}
