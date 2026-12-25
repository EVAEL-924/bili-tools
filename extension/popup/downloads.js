import { $, icon, text } from "./media.js";

async function readResources({ currentPageState: page, activeTabId: tabId }, kind, includeCombined = false) {
  if (page?.pageKind !== "video") throw new Error("请先打开 B 站视频");
  const tab = await chrome.tabs.get(tabId);
  const [result] = await chrome.scripting.executeScript({
    target: { tabId }, world: "MAIN", func: BiliResources.readPage,
    args: [BiliResources.pageRequest(tab.url, page.targetUrl), kind, includeCombined],
  });
  if (!result?.result) throw new Error("获取失败，请刷新视频页面后重试");
  if (result.result.error) throw new Error(result.result.error);
  return { ...result.result, documentId: result.documentId };
}

export async function coverUrl(state) {
  const result = await readResources(state, "cover");
  const url = BiliResources.assetUrl(result.cover, true);
  if (!url) throw new Error("未找到封面原图");
  return url;
}

export async function loadTracks(state, kind) {
  const result = await readResources(state, "download", kind === "video");
  const tracks = BiliResources.parsePlayback(result.playback, result.combined).filter(track =>
    kind === "audio" ? track.kind === "audio" : track.kind !== "audio");
  if (!tracks.length)
    throw new Error(kind === "audio" ? "当前视频未提供独立音频" : "未找到可用的视频链接");
  return { kind, tracks, documentId: result.documentId, href: result.href };
}

export async function saveTrack(state, resources, index) {
  const track = resources.tracks[index];
  const filename = BiliResources.filename(state.currentPageState, track);
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: state.activeTabId, documentIds: [resources.documentId] },
    world: "ISOLATED", func: downloadTrack,
    args: [resources.href, [track.url, ...track.backups], filename],
  });
  return result?.result || "下载未启动，请刷新页面后重试";
}

function resourceRow({ label }, index) {
  const row = document.createElement("div");
  row.className = "resource-row";
  row.innerHTML = `<span></span>
    <button class="icon-button" data-copy-track="${index}" title="复制链接">${icon("copy")}</button>
    <button class="soft" data-save-track="${index}">下载</button>`;
  $("span", row).textContent = $("span", row).title = label;
  $("[data-copy-track]", row).setAttribute("aria-label", `复制 ${label} 链接`);
  $("[data-save-track]", row).setAttribute("aria-label", `下载 ${label}`);
  return row;
}

let displayed;
export function renderDownloads(request) {
  const panel = $("#downloads-panel");
  if (!panel.firstElementChild) panel.innerHTML = `
    <div class="section-head"><h2 id="download-title"></h2><button class="secondary" data-action="close_resources">返回</button></div>
    <div class="empty compact" role="status">正在获取…</div>
    <div class="resource-error" role="alert"><span></span><button data-action="download">重试</button></div>
    <div class="resource-list" role="region" aria-labelledby="download-title" tabindex="0"></div>
    <button class="soft wide copy-all" data-action="copy_all">${icon("copy")}复制全部链接</button>`;
  if (displayed === request) return;
  displayed = request;
  text($("h2", panel), request.kind === "audio" ? "音频下载" : "视频下载");
  $(".empty", panel).hidden = !request.loading;
  $(".resource-error", panel).hidden = !request.error;
  text($(".resource-error span", panel), request.error);
  $(".resource-error button", panel).dataset.kind = request.kind;
  const list = $(".resource-list", panel);
  list.replaceChildren(...(request.tracks || []).map(resourceRow));
  list.hidden = $(".copy-all", panel).hidden = !request.tracks?.length;
  list.scrollTop = 0;
}
