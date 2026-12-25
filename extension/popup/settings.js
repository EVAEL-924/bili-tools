import { $, icon, text } from "./media.js";
import { randomName } from "./shell.js";

function row(action, glyph, title, value = "") {
  const tag = action ? "button" : "div";
  return `<${tag} class="setting-row" ${action ? `data-setting="${action}"` : ""}>
    ${icon(glyph)}<span>${title}</span><span class="setting-value">${value}</span>
    ${action ? icon("chevron-right") : ""}
  </${tag}>`;
}

function mount(panel) {
  const scripted = globalThis.BILIBILI_SYNC_CONFIG?.scriptUpdates;
  const update = scripted
    ? "在原安装目录双击「更新扩展.bat」，等脚本运行完毕。"
    : "从项目的 GitHub Releases 下载扩展包，解压并覆盖原安装目录。";
  panel.innerHTML = `
    <header class="settings-head">
      <button data-setting="back" aria-label="返回">${icon("arrow-left")}</button>
      <h1 tabindex="-1">设置</h1>
      <img width="24" height="24" src="icons/bilibili.svg" alt="">
    </header>
    <div class="settings-body">
      <div class="settings-person">
        <span class="avatar"></span>
        <div><b></b><small>用户名</small></div>
        <button class="soft" data-setting="name">${icon("pencil")}编辑</button>
      </div>
      <section>
        <h2>同步服务</h2>
        <div class="settings-group">
          ${row("", "wifi", "连接状态", '<span id="server-status"></span>')}
          ${row("server", "server", "服务器地址", '<span id="server-host"></span>')}
        </div>
      </section>
      <section>
        <h2>关于</h2>
        <div class="settings-group">
          ${row("", "box", "当前版本", '<span class="extension-version"></span>')}
          ${row("notes", "history", "更新说明")}
          ${row("reload", "refresh-cw", "重新加载扩展")}
        </div>
      </section>
    </div>
    <div class="settings-notes" hidden>
      <div class="settings-icon">${icon("history")}</div>
      <h2>哔哩工具 <span class="extension-version"></span></h2>
      <ul>
        <li>点击右上角用户名可修改名字和同步服务器。地址留空时仅使用本地功能。</li>
        <li>逐帧查看自动识别帧率，调过倍速也能用。</li>
        <li>视频和音频下载列表自动展开，切换时封面和进度条保持原位。</li>
        <li>待看列表隐藏滚动条，添加视频时新条目从上方滑入。</li>
      </ul>
      <h2>如何更新</h2>
      <p>${update}保持开发者模式开启，点击「重新加载扩展」，再刷新 B 站页面。</p>
    </div>
    <div id="settings-notice" role="status" hidden></div>
    <dialog id="setting-editor" aria-labelledby="editor-title">
      <form>
        <div class="editor-head">
          <h2 id="editor-title"></h2>
          <button type="button" data-setting="cancel" aria-label="关闭">${icon("x")}</button>
        </div>
        <div class="setting-input">
          <span class="avatar"></span>${icon("server")}
          <input id="setting-value" aria-labelledby="editor-title" autocomplete="off" spellcheck="false" autofocus>
          <button type="button" data-setting="shuffle" title="随机用户名" aria-label="随机用户名">${icon("shuffle")}</button>
          <button type="button" data-setting="clear" title="清空地址" aria-label="清空地址">${icon("x")}</button>
        </div>
        <div class="server-hint">留空时只使用本地功能<button type="button" data-setting="default">恢复默认</button></div>
        <p class="room-warning" hidden>保存后将退出当前同步房间</p>
        <p class="inline-error" role="alert" hidden></p>
        <button type="submit" class="primary wide">保存</button>
      </form>
    </dialog>
    <dialog id="settings-confirm" aria-labelledby="confirm-title">
      <h2 id="confirm-title"></h2>
      <p>请确认${scripted ? "更新脚本已运行完毕" : "扩展文件已替换"}，并保持开发者模式开启。重新加载会断开同步连接，之后请刷新 B 站页面。</p>
      <button class="secondary" data-setting="keep" autofocus></button>
      <button data-setting="accept"></button>
    </dialog>`;
  for (const node of panel.querySelectorAll(".extension-version"))
    text(node, chrome.runtime.getManifest().version);
}

function initial(name) {
  return Array.from(name.trim())[0]?.toUpperCase() || "?";
}

export function settings(send, render) {
  const panel = $("#settings");
  const q = selector => $(selector, panel);
  let state, editor, confirm, input, original, saving = false, timer, previous;

  // The signed updater replaces the files before Chrome restarts the worker.
  // Only read our own local manifest. Reload stays available if a copy is in progress.
  async function checkFiles() {
    const running = chrome.runtime.getManifest().version;
    const hint = q('[data-setting="reload"] .setting-value');
    text(hint, "");
    try {
      const response = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
      const { version } = await response.json();
      if (!response.ok || !version) return;
      text(q(".settings-notes .extension-version"), version);
      if (version !== running) text(hint, `启用 ${version}`);
    } catch { /* A missing file must not stop the settings panel from opening. */ }
  }

  function update(next) {
    state = next;
    const { username, serverUrl, connected, connecting, error } = state;
    const name = q(".settings-person b");
    text(name, username);
    name.title = username;
    text(q(".settings-person .avatar"), initial(username));
    const host = q("#server-host");
    // Workers predating server configuration omit the field entirely.
    q('[data-setting="server"]').disabled = serverUrl == null;
    text(host, serverUrl == null ? "重新加载后可设置" : serverUrl ? new URL(serverUrl).host : "未配置");
    host.title = serverUrl || "";
    const badge = q("#server-status");
    const status = serverUrl === "" ? "local" : connected ? "online" : connecting ? "connecting" : "offline";
    badge.dataset.status = status;
    badge.title = status === "offline" ? error : "";
    text(badge, { local: "仅本地", online: "已连接", connecting: "连接中", offline: "连接失败" }[status]);
    q(".room-warning").hidden = state.shareTabId == null && state.applyTabId == null;
  }

  function notice(message) {
    clearTimeout(timer);
    const node = q("#settings-notice");
    text(node, message);
    node.hidden = false;
    timer = setTimeout(() => { node.hidden = true; }, 1800);
  }

  function draftChanged() {
    text(q(".setting-input .avatar"), initial(input.value));
    q('[data-setting="clear"]').hidden = !input.value;
    q('[data-setting="default"]').hidden = !state.defaultServerUrl || input.value.trim() === state.defaultServerUrl;
    q(".inline-error").hidden = true;
  }

  function edit(field) {
    const server = field === "server";
    editor.dataset.field = field;
    text(q("#editor-title"), server ? "服务器地址" : "修改用户名");
    input.maxLength = server ? 512 : 32;
    input.inputMode = server ? "url" : "text";
    input.placeholder = server ? "wss://…/ws" : "输入用户名";
    input.value = original = server ? state.serverUrl : state.username;
    draftChanged();
    editor.showModal();
    input.setSelectionRange(original.length, original.length);
  }

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    saving = true;
    const form = event.target;
    const server = editor.dataset.field === "server";
    const value = input.value;
    for (const control of form.elements) control.disabled = true;
    try {
      if (server) await send("set_server", { serverUrl: value });
      else await send("set_username", { username: value });
      editor.close();
      notice("已保存");
    } catch (error) {
      const message = q(".inline-error");
      text(message, error.message);
      message.hidden = false;
    } finally {
      for (const control of form.elements) control.disabled = false;
      saving = false;
      if (editor.open) input.focus();
    }
  }

  function ask(reload) {
    confirm.dataset.action = reload ? "reload" : "discard";
    const button = q('[data-setting="accept"]');
    text(q("#confirm-title"), reload ? "重新加载扩展？" : "放弃未保存的修改？");
    q("#settings-confirm p").hidden = !reload;
    text(q('[data-setting="keep"]'), reload ? "取消" : "继续编辑");
    text(button, reload ? "重新加载" : "放弃修改");
    button.className = reload ? "primary" : "danger";
    confirm.showModal();
  }

  function back() {
    if (saving) return;
    if (confirm.open) return confirm.close();
    if (editor.open) {
      if (input.value !== original) return ask(false);
      return editor.close();
    }
    if (!q(".settings-notes").hidden) return showNotes(false);
    panel.hidden = true;
    document.body.classList.remove("in-settings");
    render();
    previous?.focus({ preventScroll: true });
  }

  function showNotes(visible) {
    q(".settings-body").hidden = visible;
    q(".settings-notes").hidden = !visible;
    text(q("h1"), visible ? "更新说明" : "设置");
    (visible ? q("h1") : q('[data-setting="notes"]')).focus({ preventScroll: true });
  }

  function click(event) {
    const action = event.target.closest("[data-setting]")?.dataset.setting;
    if (event.target === editor || event.target === confirm) {
      const bounds = event.target.getBoundingClientRect();
      if (event.clientY < bounds.top || event.clientY > bounds.bottom ||
          event.clientX < bounds.left || event.clientX > bounds.right) back();
      return;
    }
    switch (action) {
      case "name":
      case "server": return edit(action);
      case "back":
      case "keep":
      case "cancel": return back();
      case "notes": return showNotes(true);
      case "reload": return ask(true);
      case "accept":
        if (!confirm.open) return;
        confirm.close();
        if (confirm.dataset.action === "reload") return chrome.runtime.reload();
        return editor.close();
      case "shuffle": input.value = randomName(input.value); break;
      case "clear": input.value = ""; break;
      case "default": input.value = state.defaultServerUrl; break;
      default: return;
    }
    draftChanged();
    input.focus();
  }

  function show(next, field) {
    previous = document.activeElement;
    if (!panel.firstElementChild) {
      mount(panel);
      editor = q("#setting-editor");
      confirm = q("#settings-confirm");
      input = q("#setting-value");
      input.addEventListener("input", draftChanged);
      editor.addEventListener("submit", save);
      editor.addEventListener("cancel", event => { event.preventDefault(); back(); });
      panel.addEventListener("click", click);
      panel.addEventListener("keydown", event => {
        if (event.key !== "Escape" || event.isComposing) return;
        event.preventDefault();
        back();
      });
    }
    update(next);
    void checkFiles();
    q("#settings-notice").hidden = true;
    document.body.classList.add("in-settings");
    panel.hidden = false;
    q("h1").focus({ preventScroll: true });
    if (field) edit(field);
  }

  return { show, update, notice, get open() { return !panel.hidden; } };
}
