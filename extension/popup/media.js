/* Shared view helpers. Dynamic labels and titles are always written as text. */
export const $ = (selector, parent = document) => parent.querySelector(selector);

export function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="icons/lucide.svg#${name}"></use></svg>`;
}

export function text(node, value) {
  const next = String(value ?? "");
  if (node.textContent !== next) node.textContent = next;
}

export function rows(container, entries, keyOf, create, update) {
  const existing = new Map([...container.children].map(row => [row.dataset.key, row]));
  for (const [index, entry] of entries.entries()) {
    const key = keyOf(entry);
    const row = existing.get(key) || create(entry);
    existing.delete(key);
    row.dataset.key = key;
    if (container.children[index] !== row)
      container.insertBefore(row, container.children[index] || null);
    update(row, entry);
  }
  for (const row of existing.values()) row.remove();
}

function time(raw) {
  const n = Math.max(0, Math.floor(Number(raw) || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}

export function mediaMeta(page) {
  if (!page) return "";
  if (page.pageKind === "live") return "直播";
  let part = "";
  if (page.mediaType === "bangumi")
    part = /^第 .{1,16} 集$/.test(page.episodeTitle) ? page.episodeTitle : "番剧";
  else if (page.part && (page.part !== "1" || /^P\d+$/.test(page.episodeTitle)))
    part = `P${page.part}`;
  return `${part ? part + " · " : ""}${time(page.currentTime)} / ${time(page.duration)}`;
}

const resolved = new Map();
const failed = new Set();
let observer;

export function observeCovers(send, render) {
  observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || target.closest(".page")?.inert) continue;
      observer.unobserve(target);
      const url = target.dataset.coverTarget;
      if (!url || resolved.has(url)) continue;
      resolved.set(url, "");
      send("cover", { targetUrl: url }).then((result) => {
        const cover = BiliMedia.coverUrl(result?.coverUrl);
        if (!cover) return;
        resolved.set(url, cover);
        render();
      }).catch(() => {});
    }
  });
}

function thumbnail(node, page) {
  const target = BiliMedia.canonical(page?.targetUrl);
  const source = BiliMedia.coverUrl(page?.coverUrl) || resolved.get(target) || "";
  const lookup = target && !source && !resolved.has(target) ? target : "";
  if (node.dataset.coverTarget !== lookup) {
    observer.unobserve(node);
    node.dataset.coverTarget = lookup;
    if (lookup) observer.observe(node);
  }
  node.classList.toggle("with-cover", Boolean(page));
  const image = $("img", node);
  if (image?.src === source) return;
  image?.remove();
  if (!source || failed.has(source)) return;
  const img = new Image();
  img.className = "cover-image";
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.onload = () => img.classList.add("loaded");
  img.onerror = () => {
    failed.add(source);
    img.remove();
  };
  img.src = source;
  node.append(img);
}

export const mediaInfo = `<div class="media-info">
  <div class="media-title"></div>
  <div class="meta"></div>
  <div class="progress"><i></i></div>
</div>`;
export const currentMedia = `<div class="current-media">
  <div class="media-icon">${icon("video")}</div>
  ${mediaInfo}
</div>`;

export function updateMedia(node, media, title = media?.videoTitle) {
  const page = media?.pageKind === "other" ? null : media;
  const label = $(".media-title", node);
  const name = page ? title || "Bilibili 视频" : "打开一个 B 站视频";
  text(label, name);
  label.title = name;
  const meta = $(".meta", node);
  meta.hidden = !page;
  text(meta, mediaMeta(page));
  const bar = $(".progress", node);
  bar.hidden = !page || page.pageKind === "live";
  const percent = page?.duration ? page.currentTime / page.duration * 100 : 0;
  bar.firstElementChild.style.width = Math.min(100, Math.max(0, percent)) + "%";
  thumbnail($(".media-icon", node), page);
}
