import { $, icon, mediaInfo, rows, text, updateMedia } from "./media.js";

function group(scope, label) {
  return `<section class="library-group" data-library="${scope}">
    <div class="section-head library-heading">
      <h2>${label}待看</h2>
      <button class="soft" data-action="save" data-scope="${scope}">＋ 添加当前</button>
      <button class="connection" data-action="reconnect"><span class="dot"></span><span></span></button>
    </div>
    <div class="sync-error" role="alert" hidden></div>
    <div class="library-items"></div>
    <div class="empty library-empty">${icon(scope === "shared" ? "users" : "bookmark")}<span></span></div>
  </section>`;
}

function createEntry() {
  const row = document.createElement("article");
  row.className = "library-row";
  row.innerHTML = `<div class="media-icon">${icon("book")}</div>
    ${mediaInfo}
    <div class="row-actions">
      <button class="icon-button resume" title="继续观看">${icon("play")}</button>
      <button class="icon-button remove" title="移除">${icon("trash")}</button>
    </div>`;
  return row;
}

function updateEntry(row, entry, scope, editable, confirming) {
  updateMedia(row, entry, entry.title);
  const actions = $(".row-actions", row);
  const resume = $(".resume", actions), remove = $(".remove", actions);
  resume.dataset.resume = remove.dataset.remove = entry.id;
  resume.dataset.scope = remove.dataset.scope = scope;
  resume.setAttribute("aria-label", `继续观看 ${entry.title}`);
  remove.setAttribute("aria-label", `移除 ${entry.title}`);
  remove.disabled = !editable;
  row.classList.toggle("confirming", confirming);
  if (!confirming) {
    $(".confirm-actions", row)?.remove();
    return;
  }
  text($(".meta", row), "将从所有人的共享列表移除");
  if (!$(".confirm-actions", row)) {
    const buttons = document.createElement("div");
    buttons.className = "confirm-actions";
    buttons.innerHTML = `<button data-action="cancel_remove">取消</button>
      <button class="danger" data-action="confirm_remove">移除</button>`;
    row.append(buttons);
  }
  $(".confirm-actions .danger", row).disabled = !editable;
}

// Capture positions only for an explicit addition. Routine progress and cover
// updates keep the existing DOM, scroll position and any in-flight animation.
function insertion(panel, group, items) {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const positions = new Map();
  const bounds = panel.getBoundingClientRect();
  if (!reduce) {
    // A shared list can contain hundreds of entries. Only animate visible rows.
    for (const row of items.children) {
      const box = row.getBoundingClientRect();
      if (box.top >= bounds.bottom) break;
      if (box.bottom > bounds.top) positions.set(row, box.top);
    }
    const below = group.nextElementSibling;
    if (below && !below.hidden) positions.set(below, below.getBoundingClientRect().top);
  }
  return () => {
    const first = items.firstElementChild;
    if (!first) return;
    // Scroll only this panel. Scrolling ancestors can move the horizontal tabs.
    const overflow = first.getBoundingClientRect().bottom - bounds.bottom;
    if (overflow > 0) panel.scrollTop += overflow;
    if (reduce) return;
    const easing = getComputedStyle(panel).getPropertyValue("--ease").trim();
    for (const [node, top] of positions) {
      if (node === first || !node.isConnected) continue;
      const delta = top - node.getBoundingClientRect().top;
      if (!delta) continue;
      node.animate([{ transform: `translateY(${delta}px)` }, { transform: "none" }],
        { duration: 280, easing });
    }
    first.animate([
      { opacity: 0, transform: "translateY(-8px)" },
      { opacity: 1, transform: "none" },
    ], { duration: 230, delay: 55, fill: "backwards", easing });
  };
}

export function renderLibrary(state, confirmId, adding) {
  const panel = $("#library-panel");
  if (!panel.firstElementChild)
    panel.innerHTML = group("local", "本地") + group("shared", "共享");
  const ready = state.currentPageState?.videoReady && state.currentPageState.pageKind === "video";
  const me = state.users.find(user => user.username === state.username);
  for (const node of panel.children) {
    const scope = node.dataset.library;
    const shared = scope === "shared";
    node.hidden = shared && state.serverUrl === "";
    const entries = shared ? state.sharedLibrary || [] : state.library;
    const items = $(".library-items", node);
    const inserted = scope === adding?.scope && entries.length && adding.page &&
      items.firstElementChild?.dataset.key !== entries[0].id && BiliMedia.findEntry([entries[0]], adding.page);
    const animate = inserted ? insertion(panel, node, items) : null;
    const editable = !shared || state.sharedReady;
    const add = $('[data-action="save"]', node), retry = $('[data-action="reconnect"]', node);
    add.hidden = !editable;
    add.disabled = !ready || !editable;
    retry.hidden = editable || Boolean(state.connected && me?.roomId);
    retry.disabled = state.connecting || (state.connected && !state.sharedError);
    text(retry.lastElementChild, retry.disabled ? "连接中" : "重新连接");
    const warning = $(".sync-error", node);
    warning.hidden = !shared || !state.sharedError;
    text(warning, shared ? state.sharedError : "");
    const empty = $(".empty", node);
    empty.hidden = entries.length > 0;
    text($("span", empty), editable ? "还没有待看的视频" : "连接后查看共享列表");
    rows(items, entries, entry => entry.id, createEntry, (row, entry) =>
      updateEntry(row, entry, scope, editable, shared && confirmId === entry.id));
    animate?.();
  }
}
