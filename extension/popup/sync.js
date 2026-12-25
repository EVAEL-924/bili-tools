import { $, currentMedia, icon, mediaMeta, rows, text, updateMedia } from "./media.js";

function createUser() {
  const row = document.createElement("div");
  row.className = "user-row";
  row.innerHTML = `<span class="avatar"></span>
    <div class="user-main">
      <div class="user-name"><span></span><span class="tag">正在共享</span></div>
      <div class="user-video"></div><div class="meta"></div>
    </div>
    <button></button>`;
  return row;
}

function updateUser(row, user, current, connected) {
  const same = current?.roomId && current.roomId === user.roomId;
  const canJoin = connected && user.sharing && !same;
  text($(".avatar", row), Array.from(user.username)[0]?.toUpperCase());
  text($(".user-name span", row), user.username);
  $(".tag", row).hidden = !user.sharing;
  const video = $(".user-video", row);
  video.title = user.state?.videoTitle || "";
  text(video, video.title || (user.joined ? "正在观看" : "在线"));
  const meta = $(".meta", row);
  meta.hidden = !user.sharing;
  text(meta, mediaMeta(user.state));
  const button = $("button", row);
  button.disabled = !canJoin;
  button.dataset.join = user.username;
  button.className = canJoin ? "soft" : "secondary";
  text(button, same ? "房间中" : user.sharing ? "加入" : "未共享");
}

export function renderSync(state) {
  const panel = $("#sync-panel");
  if (!panel.firstElementChild) panel.innerHTML = `
    <div class="empty local-only">
      ${icon("server")}<span>尚未配置同步服务器</span>
      <button class="soft" data-action="configure_server">设置服务器</button>
    </div>
    <div class="sync-error" role="alert" hidden></div>
    <section class="section sync-current">
      <div class="section-head"><h2></h2><span class="tag"></span></div>
      ${currentMedia}
      <button class="wide"></button>
    </section>
    <section class="section online-users">
      <div class="section-head">
        <h2>在线用户</h2>
        <span class="connection status"><span class="dot"></span><span></span></span>
        <button class="connection" data-action="reconnect"><span class="dot"></span>重新连接</button>
      </div>
      <div class="user-list"></div>
      <div class="empty compact">${icon("users")}<span></span></div>
    </section>`;
  const current = state.users.find(user => user.username === state.username);
  const sharing = current?.sharing, joined = current?.joined;
  const page = sharing || joined ? current.state : state.currentPageState;
  const users = state.users.filter(user => user !== current);
  const error = $(".sync-error", panel);
  error.hidden = !state.error;
  text(error, state.error);
  const section = $(".sync-current", panel);
  $(".local-only", panel).hidden = state.serverUrl !== "";
  section.hidden = $(".online-users", panel).hidden = state.serverUrl === "";
  text($("h2", section), sharing ? "正在共享" : joined ? "正在跟随" : "当前视频");
  const tag = $(".tag", section);
  tag.hidden = !joined;
  text(tag, joined ? `${current.ownerUsername} 的房间` : "");
  updateMedia(section, page);
  const action = $("button", section);
  action.className = `wide ${sharing || joined ? "danger" : "primary"}`;
  action.dataset.action = sharing ? "stop_share" : joined ? "leave_room" : "start_share";
  action.disabled = !sharing && !joined && (!state.connected || !["video", "live"].includes(page?.pageKind));
  text(action, sharing ? "停止共享" : joined ? "退出房间" : "开始共享");

  const status = $(".connection.status", panel);
  status.hidden = !state.connected && !state.connecting;
  $(".dot", status).classList.toggle("online", state.connected);
  text(status.lastElementChild, state.connected ? `在线 ${state.users.length}` : "连接中");
  $('[data-action="reconnect"]', panel).hidden = !status.hidden;
  const empty = $(".online-users .empty", panel);
  empty.hidden = users.length > 0;
  text($("span", empty), state.connected ? "暂无其他在线用户" : "等待连接");
  rows($(".user-list", panel), users, user => user.username, createUser, (row, user) =>
    updateUser(row, user, current, state.connected));
}
