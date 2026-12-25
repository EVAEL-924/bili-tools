/* Only the newest live document of a tab can issue updates or complete a command. */
function tabIdForPort(port) {
  const id = port.sender?.tab?.id;
  return Number.isInteger(id) ? id : null;
}

function isMediaState(page) {
  return page && (page.pageKind === "video" || page.pageKind === "live");
}

function createTab(url) {
  return chrome.tabs.create({ url, active: true });
}

class PlayerTabs {
  constructor() {
    this.ports = new Set();
    this.pages = new Map();
    this.commands = new PendingRequests("播放器未响应，请刷新视频页面");
  }

  connect(port) {
    if (tabIdForPort(port) === null || port.sender.frameId > 0) return false;
    this.ports.add(port);
    return true;
  }

  record(port, state) {
    if (!this.ports.has(port) || !state?.pageSessionId || !Number.isFinite(state.pageUpdatedAt))
      return null;
    const tabId = tabIdForPort(port);
    const previous = this.pages.get(tabId);
    if (previous && previous.state.pageUpdatedAt > state.pageUpdatedAt) return null;
    if (previous && previous.port !== port) this.disconnect(previous.port);
    const page = { tabId, port, state };
    this.pages.set(tabId, page);
    return { page, previous };
  }

  disconnect(port) {
    this.ports.delete(port);
    this.commands.cancel(port, "视频页面已切换，请重试");
    const tabId = tabIdForPort(port);
    if (this.pages.get(tabId)?.port !== port) return false;
    this.pages.delete(tabId);
    return true;
  }

  remove(tabId) {
    for (const port of this.ports)
      if (tabIdForPort(port) === tabId) this.disconnect(port);
  }

  command(tabId, command, value) {
    const page = this.pages.get(tabId);
    if (!isMediaState(page?.state)) return Promise.reject(new Error("请先打开 B 站视频"));
    return this.commands.send(page.port, { type: "tool_command", command, value });
  }
}
