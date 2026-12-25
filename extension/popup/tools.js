import { $, icon, text } from "./media.js";

function mount(panel, footer) {
  panel.innerHTML = `
    <section class="section speed-section">
      <h2>播放速度</h2>
      <form class="speed-form" id="speed-form">
        <button type="button" class="preset" data-rate="0.25">0.25×</button>
        <button type="button" class="preset" data-rate="3">3×</button>
        <label class="speed-input">
          <input id="speed" aria-label="播放倍率" type="number" min="0.1" max="16" step="any"><span>×</span>
        </label>
        <button class="primary">应用</button>
      </form>
    </section>
    <section class="section volume-section">
      <h2>音量</h2>
      <form class="volume-form" id="volume-form">
        <input id="volume-range" type="range" min="0" max="200" step="1" aria-label="音量">
        <label class="speed-input volume-input">
          <input id="volume" type="number" min="0" max="200" step="1" aria-label="自定义音量"><span>%</span>
        </label>
      </form>
    </section>
    <section class="section frame-section">
      <h2>逐帧查看</h2>
      <div class="frame-controls">
        <button data-frame="-1">${icon("step-back")}上一帧</button>
        <button data-frame="1">${icon("step-forward")}下一帧</button>
      </div>
    </section>
    <section class="section resources-section">
      <h2>视频工具</h2>
      <div class="resource-tools">
        <button data-action="download" data-kind="video">${icon("download")}视频下载</button>
        <button data-action="download" data-kind="audio">${icon("headphones")}音频下载</button>
        <button data-action="cover">${icon("image")}封面原图</button>
        <button data-action="timestamp">${icon("link")}复制进度链接</button>
      </div>
    </section>`;
  footer.innerHTML = `<button class="primary save-button wide" data-action="save">${icon("bookmark")}<span></span></button>`;
}

export function updateVolumeControls(value) {
  const level = Number(value);
  const range = $("#volume-range"), input = $("#volume");
  if (!range || value === "" || !Number.isFinite(level) || level < 0 || level > 200) return;
  if (document.activeElement !== input) input.value = value;
  range.value = level;
  range.style.setProperty("--volume-fill", `${level / 2}%`);
  range.setAttribute("aria-valuetext", `${level}%`);
}

export function renderTools(state, { rate, volume, busy }) {
  const panel = $("#tools-controls"), footer = $("#tools-footer");
  if (!panel.firstElementChild) mount(panel, footer);
  const page = state.currentPageState;
  const ready = page?.videoReady && page.pageKind !== "other";
  const seekable = ready && page.pageKind === "video";

  for (const control of panel.querySelectorAll("form input, form button")) control.disabled = !ready;
  for (const preset of panel.querySelectorAll(".preset")) {
    const active = Number(page?.playbackRate) === Number(preset.dataset.rate);
    preset.classList.toggle("active", active);
    preset.setAttribute("aria-pressed", String(active));
  }
  const speed = $("#speed");
  if (document.activeElement !== speed) speed.value = rate ?? page?.playbackRate ?? 1;
  updateVolumeControls(volume ?? page?.volume ?? 100);
  for (const button of panel.querySelectorAll("[data-frame]")) {
    button.disabled = !seekable || page.following || busy === "frame";
    button.title = page?.frameRate ? `${Number(page.frameRate.toFixed(2))} fps` : "";
  }
  for (const button of panel.querySelectorAll(".resource-tools button"))
    button.disabled = !seekable || busy === button.dataset.action;
  const save = $(".save-button", footer);
  save.disabled = !seekable;
  text($("span", save), page && BiliMedia.findEntry(state.library, page) ? "更新待看进度" : "稍后再看");
}
