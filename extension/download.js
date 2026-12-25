/* Injected into the video tab's ISOLATED world. Closing the popup must not
   interrupt the transfer or hand the signed URLs to page scripts. */
function downloadTrack(href, urls, filename) {
  if (location.href !== href) return "视频已切换，请重新获取链接";
  const jobs = (globalThis.biliDownloads ??= { active: new Set() });
  if (jobs.active.has(urls[0])) return "当前文件正在下载";

  if (!jobs.panel?.host.isConnected) {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;bottom:24px;right:24px;z-index:2147483647";
    jobs.panel = host.attachShadow({ mode: "closed" });
    document.body.append(host);
  }
  const row = document.createElement("div");
  row.style.cssText = "display:flex;align-items:center;gap:12px;margin-top:8px;padding:10px 14px;border-radius:10px;background:#30343d;color:white;font:14px/1.5 sans-serif;box-shadow:0 3px 12px #0002";
  const label = document.createElement("span");
  label.style.cssText = "max-width:28vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
  label.textContent = label.title = filename;
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  const button = document.createElement("button");
  button.style.cssText = "color:#ff9ab8;background:none;border:none;cursor:pointer;font:inherit";
  button.textContent = "取消";
  row.append(label, status, button);
  const panel = jobs.panel;
  panel.append(row);

  const controller = new AbortController();
  jobs.active.add(urls[0]);
  const cancel = () => controller.abort();
  button.onclick = cancel;
  window.addEventListener("pagehide", cancel, { once: true });
  function remove() {
    row.remove();
    if (!panel.childElementCount) panel.host.remove();
  }

  async function transfer(url) {
    const attempt = new AbortController();
    const stop = () => attempt.abort();
    controller.signal.addEventListener("abort", stop, { once: true });
    // Limit stalls, not the total time needed for a large file.
    let timer = setTimeout(stop, 20000);
    try {
      const response = await fetch(url, {
        credentials: "omit",
        referrer: location.origin + "/",
        referrerPolicy: "origin",
        // Some media nodes reject a plain GET even with the page referrer.
        headers: { Range: "bytes=0-" },
        signal: attempt.signal,
      });
      const type = response.headers.get("content-type") || "";
      if (![200, 206].includes(response.status) || !response.body ||
          /^(text\/|application\/(json|xml|xhtml))/i.test(type))
        throw new Error("Invalid media response");
      let size = Number(response.headers.get("content-length"));
      if (response.status === 206) {
        const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(response.headers.get("content-range"));
        if (!range || Number(range[1]) + 1 !== Number(range[2]))
          throw new Error("Incomplete media range");
        size = Number(range[2]);
      }
      let loaded = 0, updated = 0;
      const stream = response.body.pipeThrough(new TransformStream({
        transform(chunk, output) {
          loaded += chunk.byteLength;
          const now = Date.now();
          if (now - updated >= 250) {
            updated = now;
            clearTimeout(timer);
            timer = setTimeout(stop, 20000);
            status.textContent = size
              ? Math.floor(100 * loaded / size) + "%"
              : (loaded / 1048576).toFixed(1) + " MB";
          }
          output.enqueue(chunk);
        },
      }));
      const blob = await new Response(stream).blob();
      if (!blob.size || (size && blob.size !== size)) throw new Error("Incomplete file");
      return blob;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", stop);
      stop();
    }
  }

  async function run() {
    for (const url of urls) {
      status.textContent = url === urls[0] ? "正在连接…" : "尝试备用线路…";
      try {
        const blob = await transfer(url);
        if (controller.signal.aborted) return;
        const link = document.createElement("a");
        const local = URL.createObjectURL(blob);
        link.href = local;
        link.download = filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(local), 60000);
        status.textContent = "已交给浏览器保存";
        setTimeout(remove, 3000);
        return;
      } catch {
        if (controller.signal.aborted) return;
      }
    }
    status.textContent = "下载失败，请重新获取链接";
    setTimeout(remove, 12000);
  }
  void run().finally(() => {
    window.removeEventListener("pagehide", cancel);
    jobs.active.delete(urls[0]);
    if (controller.signal.aborted) remove();
    else {
      button.textContent = "关闭";
      button.onclick = remove;
    }
  });
  return "下载中，请保留视频标签页";
}
