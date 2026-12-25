import { $, currentMedia, observeCovers, updateMedia } from "./popup/media.js";
import { randomName, tabOrder, showPage, renderProfile, showToast, dismissToast } from "./popup/shell.js";
import { settings } from "./popup/settings.js";
import { renderTools, updateVolumeControls } from "./popup/tools.js";
import { renderLibrary } from "./popup/library.js";
import { renderSync } from "./popup/sync.js";
import { renderDownloads, loadTracks, saveTrack, coverUrl } from "./popup/downloads.js";

const content = $("#content");
const toolsMedia = $("#tools-media");
const requests = new PendingRequests("操作超时，请重试", 10000);
const draft = { rate: null, volume: null, busy: "" };
let state = { initialized: false };
let tab = "tools", confirmId = null, resources = null, adding = null;
let nameDraft = randomName(), profileError = "";
const preferences = settings(send, render);
let volumeTimer, volumeRevision = 0, volumeQueue = Promise.resolve();
let port;

function pageKey() {
  const page = state.currentPageState;
  return `${state.activeTabId}:${page?.pageSessionId}:${page?.targetUrl}`;
}

function toast(message) {
  if (!state.username) {
    profileError = message;
    render();
  } else if (preferences.open) preferences.notice(message);
  else showToast(message);
}

function send(type, values = {}) {
  return requests.send(port, { type, ...values });
}

function receive(next) {
  const previousPage = pageKey();
  state = next;
  if (pageKey() !== previousPage) {
    resources = null;
    Object.assign(draft, { rate: null, volume: null, busy: "" });
    if ($("#tools-panel").contains(document.activeElement)) document.activeElement.blur();
    clearTimeout(volumeTimer);
    ++volumeRevision;
  }
  if (confirmId && (!state.sharedReady || !state.sharedLibrary.some(item => item.id === confirmId)))
    confirmId = null;
  render();
}

function render() {
  if (!state.initialized) return;
  if (preferences.open) return preferences.update(state);
  const profile = !state.username;
  showPage(state.username, tab, profile);
  if (profile) return renderProfile(nameDraft, profileError);
  // Inactive panels keep their DOM and scroll offset. Refresh them when selected.
  if (tab === "library") return renderLibrary(state, confirmId, adding);
  if (tab === "sync") return renderSync(state);
  // Keep one cover and progress bar mounted when switching to either download view.
  if (!toolsMedia.firstElementChild) toolsMedia.innerHTML = currentMedia;
  updateMedia(toolsMedia, state.currentPageState);
  $("#tools-controls").hidden = $("#tools-footer").hidden = Boolean(resources);
  $("#downloads-panel").hidden = !resources;
  if (resources) renderDownloads(resources);
  else renderTools(state, draft);
}

function applyVolume(value) {
  const revision = ++volumeRevision, key = pageKey();
  volumeQueue = volumeQueue.catch(() => {}).then(async () => {
    if (revision !== volumeRevision || key !== pageKey()) return;
    try {
      const result = await send("tool", { command: "volume", value });
      if (revision !== volumeRevision || key !== pageKey()) return;
      draft.volume = null;
      updateVolumeControls(result.volume);
    } catch (error) {
      if (revision !== volumeRevision || key !== pageKey()) return;
      draft.volume = null;
      document.activeElement?.blur();
      render();
      toast(error.message);
    }
  });
  return volumeQueue;
}

async function applyRate(value) {
  const key = pageKey();
  const result = await send("tool", { command: "rate", value });
  if (key !== pageKey()) return;
  draft.rate = null;
  $("#speed")?.blur();
  state.currentPageState.playbackRate = result.playbackRate;
  render();
}

async function openDownloads(kind) {
  const pending = { kind, loading: true };
  dismissToast(true);
  resources = pending;
  render();
  try {
    const tracks = await loadTracks(state, kind);
    if (resources === pending) resources = tracks;
  } catch (error) {
    if (resources === pending) resources = { kind, error: error.message };
  }
  render();
}

async function copyText(value) {
  await navigator.clipboard.writeText(value);
  toast("已复制");
}

function openSettings(field) {
  dismissToast(true);
  confirmId = null;
  preferences.show(state, field);
}

$("#account").addEventListener("click", () => openSettings());

$("#tabs").addEventListener("click", (event) => {
  const next = event.target.closest("[data-tab]")?.dataset.tab;
  if (!next || next === tab) return;
  $("#pages").classList.add("animated");
  tab = next;
  draft.rate = null;
  resources = null;
  confirmId = null;
  dismissToast(true);
  render();
  void chrome.storage.local.set({ selectedTab: tab });
});

content.addEventListener("input", ({ target }) => {
  if (target.id === "username") nameDraft = target.value;
  if (target.id === "speed") draft.rate = target.value;
  if (["volume", "volume-range"].includes(target.id)) {
    ++volumeRevision;
    draft.volume = target.value;
    updateVolumeControls(draft.volume);
    clearTimeout(volumeTimer);
    if (target.id === "volume-range") {
      const value = target.value;
      volumeTimer = setTimeout(() => applyVolume(value), 80);
    }
  }
});
content.addEventListener("change", ({ target }) => {
  if (["volume", "volume-range"].includes(target.id)) {
    clearTimeout(volumeTimer);
    void applyVolume(target.value);
  }
});
content.addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    if (event.target.id === "profile-form") {
      await send("set_username", { username: nameDraft });
      profileError = "";
      render();
    } else if (event.target.id === "volume-form") {
      clearTimeout(volumeTimer);
      await applyVolume($("#volume").value);
    } else if (event.target.id === "speed-form") {
      await applyRate($("#speed").value);
      toast("倍速已调整");
    }
  } catch (error) { toast(error.message); }
});

function cancelRemoval() {
  const button = $(".confirming .remove");
  confirmId = null;
  render();
  button?.focus();
}

async function action(button) {
  const data = button.dataset;
  if (data.rate) return applyRate(data.rate);
  if (data.frame) {
    draft.busy = "frame";
    render();
    try {
      await send("tool", { command: "frame", value: { direction: Number(data.frame) } });
    } finally {
      draft.busy = "";
      render();
    }
    return;
  }
  if (data.saveTrack != null) return toast(await saveTrack(state, resources, data.saveTrack));
  if (data.copyTrack != null) return copyText(resources.tracks[data.copyTrack].url);
  if (data.join) return send("join_user", { targetUsername: data.join });
  if (data.resume) {
    await send("resume_video", { id: data.resume, scope: data.scope });
    return window.close();
  }
  if (data.remove) {
    if (data.scope === "shared") {
      confirmId = data.remove;
      render();
      $('[data-action="cancel_remove"]').focus();
      return;
    }
    await send("remove_video", { id: data.remove, scope: data.scope });
    return toast("已移除");
  }
  switch (data.action) {
    case "confirm_remove": {
      const id = confirmId;
      if (!id || button.closest(".library-row")?.dataset.key !== id) return;
      cancelRemoval();
      await send("remove_video", { id, scope: "shared" });
      return toast("已从共享列表移除");
    }
    case "cancel_remove":
      return cancelRemoval();
    case "shuffle":
      nameDraft = randomName(nameDraft);
      $("#username").value = nameDraft;
      return;
    case "configure_server":
      return openSettings("server");
    case "download":
      return openDownloads(data.kind);
    case "close_resources":
      dismissToast(true);
      resources = null;
      return render();
    case "copy_all":
      return copyText(resources.tracks.map(track => `${track.label}\n${track.url}`).join("\n\n"));
    case "cover": {
      const key = pageKey();
      draft.busy = "cover";
      render();
      try {
        const url = await coverUrl(state);
        if (key === pageKey()) await chrome.tabs.create({ url });
      } finally {
        draft.busy = "";
        render();
      }
      return;
    }
    case "timestamp": {
      const page = await send("tool", { command: "snapshot" });
      const url = new URL(page.targetUrl);
      url.searchParams.set("t", Math.floor(page.currentTime));
      return copyText(url.href);
    }
    case "save": {
      const request = { scope: data.scope, page: state.currentPageState };
      adding = request;
      try {
        await send("save_video", { scope: data.scope });
      } finally {
        if (adding === request) adding = null;
      }
      return toast(data.scope === "shared" ? "已添加到共享列表" : "已保存观看进度");
    }
    case "start_share":
    case "stop_share":
    case "leave_room":
    case "reconnect":
      return send(data.action);
  }
}

content.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || button.disabled || (button.type === "submit" && button.closest("form"))) return;
  void action(button).catch((error) => toast(error.message));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && confirmId) {
    event.preventDefault();
    cancelRemoval();
  }
});

observeCovers(send, render);
chrome.storage.local.get("selectedTab").then(({ selectedTab }) => {
  if (tabOrder.includes(selectedTab)) tab = selectedTab;
}).catch(() => {}).finally(() => {
  port = chrome.runtime.connect({ name: "bilibili-sync-popup" });
  port.onMessage.addListener((message) => {
    if (message.type === "status") receive(message.state);
    if (message.type === "result") requests.finish(port, message, message.result);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    const error = "连接已断开，请重新打开面板";
    requests.cancel(port, error);
    toast(error);
  });
  port.postMessage({ type: "get_status" });
});
