/* MV3 entry point. Register listeners synchronously while storage initializes. */
importScripts(
  "config.js", "routes.js", "media.js", "covers.js", "requests.js",
  "watch-later.js", "shared-watch-later.js", "sync-connection.js",
  "background/tabs.js", "background/rooms.js", "background/resumes.js", "background/library.js",
);

const state = {
  initialized: false, username: "", connected: false, connecting: false, error: "",
  serverUrl: "", defaultServerUrl: syncServerUrl(BILIBILI_SYNC_CONFIG.serverUrl || ""),
  library: [], sharedLibrary: [], sharedReady: false, sharedError: "",
  users: [], currentPageState: null, activeTabId: null, shareTabId: null, applyTabId: null,
};
const popupPorts = new Set();
const players = new PlayerTabs();
const coverStore = new CoverStore();
const library = new VideoLibrary(state, broadcastStatus, (data) => syncConnection.send(data));
const rooms = new RoomBindings(state, players.pages, sendSocket, broadcastStatus);
const syncConnection = new SyncConnection("", {
  onMessage: handleServerMessage,
  onStatus(next) {
    if (next.connected === false) state.sharedReady = false;
    Object.assign(state, next);
    broadcastStatus(true);
  },
  onDisconnect: clearSession,
});
let settingsWrite = Promise.resolve();
const initialized = initialize();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "bilibili-sync-popup") {
    popupPorts.add(port);
    initialized.then(refreshActiveTabState).then(() => postStatus(port));
    port.onMessage.addListener((message) => void dispatchPopupMessage(message, port));
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      popupPorts.delete(port);
    });
    return;
  }
  if (port.name !== "bilibili-sync-content" || !players.connect(port)) return;
  postStatus(port);
  port.onMessage.addListener((message) => {
    void handleContentMessage(message, port).catch((error) => setError(error.message));
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    disconnectPlayer(port);
  });
});

chrome.tabs.onActivated.addListener(() => {
  void refreshActiveTabState().then(() => broadcastStatus());
});
chrome.tabs.onRemoved.addListener((tabId) => {
  players.remove(tabId);
  if (tabId === state.activeTabId) state.activeTabId = null;
  rooms.removed(tabId);
  void initialized.then(() => library.resumes.remove(tabId)).catch((error) => setError(error.message));
  broadcastStatus();
});

function disconnectPlayer(port) {
  if (!players.disconnect(port)) return;
  if (tabIdForPort(port) === state.shareTabId) rooms.scheduleStop();
  broadcastStatus();
}

function postStatus(port) {
  const content = port.name === "bilibili-sync-content";
  const snapshot = content ? {
    applyTabId: state.applyTabId,
    following: Boolean(rooms.me?.joined && !rooms.joining),
    isApplyTab: tabIdForPort(port) === state.applyTabId,
  } : state;
  try {
    port.postMessage({ type: "status", state: snapshot });
  } catch {
    if (content) disconnectPlayer(port);
    else popupPorts.delete(port);
  }
}

function broadcastStatus(includeContent = false) {
  state.currentPageState = players.pages.get(state.activeTabId)?.state || null;
  for (const port of popupPorts) postStatus(port);
  if (includeContent) for (const port of players.ports) postStatus(port);
}

async function refreshActiveTabState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  state.activeTabId = tab?.id ?? null;
  state.currentPageState = players.pages.get(state.activeTabId)?.state || null;
}

function setError(message) {
  state.error = message;
  broadcastStatus();
}

async function dispatchPopupMessage(message, port) {
  let response;
  try {
    await initialized;
    const result = await handlePopupMessage(message);
    response = { ok: true, result };
  } catch (error) {
    response = { ok: false, error: error.message };
  }
  if (!message.requestId || !popupPorts.has(port)) return;
  try {
    port.postMessage({ type: "result", requestId: message.requestId, ...response });
  } catch { popupPorts.delete(port); }
}

async function setUsername(raw) {
  const value = String(raw || "").trim().replace(/\s+/g, " ");
  if (!value || value.length > 32) throw new Error("用户名需为 1–32 个字符");
  if (value === state.username) return;
  if (state.users.some((user) => user.username === value)) throw new Error("用户名已被使用");
  await chrome.storage.local.set({ username: value });
  state.username = value;
  connectSocket();
}

async function setServer(raw) {
  const url = syncServerUrl(raw);
  if (url === state.serverUrl) return;
  await library.selectServer(url, true);
  connectSocket();
  await library.resumes.removeIf(item => item.scope === "shared");
}

async function handlePopupMessage(message) {
  switch (message?.type) {
    case "set_username":
    case "set_server": {
      const save = settingsWrite.then(() => message.type === "set_username"
        ? setUsername(message.username) : setServer(message.serverUrl));
      settingsWrite = save.catch(() => {});
      return save;
    }
    case "tool":
      await refreshActiveTabState();
      return players.command(state.activeTabId, message.command, message.value);
    case "cover":
      return { coverUrl: await coverStore.get(message.targetUrl) };
    case "save_video": {
      const server = state.serverUrl;
      await refreshActiveTabState();
      const page = await players.command(state.activeTabId, "snapshot");
      if (message.scope === "shared" && server !== state.serverUrl)
        throw new Error("同步服务器已切换，请重试");
      return library.add(page, message.scope);
    }
    case "remove_video":
      return library.remove(message.id, message.scope);
    case "resume_video":
      return library.resume(message.id, message.scope, players.pages);
    case "reconnect":
      if (!state.serverUrl) return;
      // Retrying a failed library must never disconnect an active room.
      if (state.connecting || (state.connected &&
          (!state.sharedError || rooms.me?.roomId || rooms.starting || rooms.joining))) return;
      return connectSocket();
    case "get_status":
      await refreshActiveTabState();
      players.pages.get(state.activeTabId)?.port.postMessage({ type: "refresh_state" });
      return broadcastStatus();
    case "start_share":
      await refreshActiveTabState();
      return rooms.start(state.activeTabId);
    case "stop_share":
      return rooms.stop();
    case "join_user":
      return rooms.join(message.targetUsername);
    case "leave_room":
      return rooms.leave();
    case "request_room_state":
      return sendSocket({ type: "request_room_state" });
  }
}

async function handleContentMessage(message, port) {
  if (!players.ports.has(port)) return;
  switch (message?.type) {
    case "client_error":
      return setError(message.error || "播放器操作失败");
    case "command_result":
      return players.commands.finish(port, message, message.state);
    case "resume_done":
      return library.resumes.finish(port, message);
    case "page_state": {
      const change = players.record(port, message.state);
      if (!change) return;
      rooms.pageChanged(change, message.suppressSync);
      if (change.page.tabId === state.activeTabId) broadcastStatus();
      await initialized;
      return library.pageChanged(change.page, message);
    }
  }
}

function clearSession() {
  library.disconnect();
  state.users = [];
  rooms.reset();
}

function connectSocket() {
  clearSession();
  syncConnection.connect(state.username, state.serverUrl);
}

function sendSocket(payload) {
  if (syncConnection.send(payload)) return true;
  setError("尚未连接服务器");
  return false;
}

function handleServerMessage(payload) {
  switch (payload?.type) {
    case "login_ok":
      void library.shared.beginConnection().catch((error) => setError(error.message));
      state.sharedError = "";
      return broadcastStatus();
    case "shared_library":
      return library.replace(payload);
    case "shared_unavailable":
      state.sharedReady = false;
      state.sharedError = payload.message;
      return broadcastStatus();
    case "shared_result":
      return library.requests.finish(library.send, payload, payload);
    case "users":
      state.users = payload.users || [];
      state.error = "";
      rooms.sync();
      return broadcastStatus(true);
    case "room_state":
      return rooms.forward(payload);
    case "error":
      state.error = payload.message || "服务端返回错误";
      rooms.sync(true);
      return broadcastStatus(true);
  }
}

async function initialize() {
  try {
    const saved = await chrome.storage.local.get(["username", "serverUrl"]);
    state.username = String(saved.username || "");
    await library.ready;
    await library.selectServer(syncServerUrl(saved.serverUrl ?? state.defaultServerUrl));
  } catch (error) {
    state.error = `无法读取本地数据：${error.message}`;
  }
  state.initialized = true;
  if (state.username && state.serverUrl) connectSocket();
  broadcastStatus();
}
