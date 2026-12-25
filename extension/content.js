(() => {
  const PAGE_SESSION_ID = crypto.randomUUID();
  const SYNC_THRESHOLD = 1.2;
  let attachedVideo, listenerController;
  let metadata = {},
    lastUrl = location.href,
    pageUpdatedAt = Date.now() / 1000;
  let suppressUntil = 0, lastRemoteTime = 0, applyGeneration = 0;
  let restoring = null, preferredRate = null, following = false;
  let frameStepper, cachedVideo, navigatingTo = "";
  const connection = new PlayerConnection(receive, () => reporter.schedule());
  const reporter = new PageReporter(connection, collect, () => !restoring, () => Date.now() < suppressUntil);

  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      event.data?.source !== "bili-tools-metadata"
    )
      return;
    const data = event.data.data;
    if (!data || data.href !== location.href) return;
    checkNavigation();
    metadata = BiliMedia.pageMetadata(data);
    reporter.schedule();
  });
  function requestMetadata() {
    const href = location.href;
    const route = BiliMedia.describe(href);
    if (route) window.postMessage({ source: "bili-tools-read-metadata", href, route }, location.origin);
  }
  function video() {
    if (cachedVideo?.isConnected && typeof cachedVideo.play === "function")
      return cachedVideo;
    cachedVideo = BiliMedia.findVideo();
    return cachedVideo;
  }
  function media() {
    checkNavigation();
    const found = BiliMedia.describe(location.href, cleanTitle(document.title));
    if (!found)
      return {
        pageKind: "other",
        mediaId: "",
        part: "",
        targetUrl: "",
        title: "",
        libraryKey: "",
      };
    if (found.mediaType === "bangumi" && metadata.episodeId) {
      found.mediaId = metadata.episodeId;
      found.targetUrl = `https://www.bilibili.com/bangumi/play/${metadata.episodeId}`;
    }
    return { ...found, libraryKey: found.libraryKey.startsWith("list:") ? found.libraryKey : metadata.libraryKey || found.libraryKey };
  }
  function collect() {
    const info = media(),
      v = video();
    return {
      ...info,
      videoTitle: metadata.videoTitle || info.title,
      coverUrl: metadata.coverUrl || "",
      collectionTitle: metadata.collectionTitle || "",
      episodeTitle: metadata.episodeTitle || "",
      memberIds: metadata.memberIds || [],
      pageSessionId: PAGE_SESSION_ID,
      pageUpdatedAt,
      videoReady: Boolean(v && v.readyState >= 1),
      paused: v ? v.paused : true,
      currentTime: BiliMedia.number(v?.currentTime),
      duration: BiliMedia.number(v?.duration),
      playbackRate: BiliMedia.number(v?.playbackRate, 1),
      volume: v ? BiliVolume.forVideo(v).level() : 100,
      frameRate: frameStepper?.rate() || 0,
      following,
    };
  }
  function attach() {
    const v = video();
    if (!v || v === attachedVideo) return;
    listenerController?.abort();
    frameStepper?.dispose();
    frameStepper = new FrameStepper(v, () => metadata.frameRate);
    listenerController = new AbortController();
    attachedVideo = v;
    const listen = (name, fn) =>
      v.addEventListener(name, fn, { signal: listenerController.signal });
    for (const event of ["play", "pause", "seeked", "ended"])
      listen(event, () => {
        if (event === "play" || event === "seeked") reporter.activity();
        reporter.schedule(event === "seeked" ? 100 : 0, true);
      });
    listen("ratechange", () => {
      // Remember the latest player setting too. Ignore media-load resets and room playback.
      if (!following && !restoring && v.readyState >= 1) {
        preferredRate = v.playbackRate;
        reporter.rateChanged();
      }
      reporter.schedule(0, true);
    });
    listen("volumechange", () => {
      BiliVolume.forVideo(v).observe();
      reporter.schedule();
    });
    listen("loadedmetadata", () => {
      if (preferredRate !== null && !following) setRate(v, preferredRate);
      reporter.schedule(100);
    });
    listen("timeupdate", () => reporter.tick(v));
    if (preferredRate !== null && !following) setRate(v, preferredRate);
    reporter.schedule();
  }
  async function receive(message) {
    if (message.type === "status") {
      const wasFollowing = following;
      following = Boolean(
        message.state.following && message.state.applyTabId != null,
      );
      // The worker sends a per-tab following flag below; unrelated tabs retain independent controls.
      if (following && message.state.isApplyTab === false) following = false;
      if (wasFollowing && !following) ++applyGeneration;
      if (wasFollowing !== following) reporter.schedule();
      return;
    }
    if (message.type === "refresh_state") {
      requestMetadata();
      reporter.schedule();
      return;
    }
    if (message.type === "tool_command") {
      try {
        await tool(message.command, message.value);
        connection.post({
          type: "command_result",
          requestId: message.requestId,
          ok: true,
          state: collect(),
        });
        reporter.schedule(0, message.command !== "snapshot");
      } catch (error) {
        connection.post({
          type: "command_result",
          requestId: message.requestId,
          ok: false,
          error: error.message,
        });
      }
      return;
    }
    if (message.type === "resume_video") return resume(message);
    if (message.type === "apply_room_state" && following) await applyRoom(message.payload);
  }

  async function resume(message) {
    const expected = BiliMedia.canonical(message.entry.targetUrl);
    if (!expected || media().targetUrl !== expected) return;
    const port = connection.port;
    const current = () => restoring === message && connection.port === port && media().targetUrl === expected;
    restoring = message;
    reporter.reset();
    try {
      const v = await waitVideo();
      if (!current()) return;
      if (!v) throw new Error("视频尚未加载，点击继续观看重试");
      const duration = Number.isFinite(v.duration) ? v.duration - 0.1 : Infinity;
      const target = Math.max(0, Math.min(BiliMedia.number(message.entry.currentTime), duration));
      v.currentTime = target;
      setRate(v, message.entry.playbackRate || 1);
      preferredRate = v.playbackRate;
      // The site can restore its own history after loading. A cached or replaced page
      // must never finish this delayed seek on behalf of a newer request.
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (!current()) return;
      if (video() === v && Math.abs(v.currentTime - target) > 2) v.currentTime = target;
      reporter.restored();
      connection.post({ type: "resume_done", requestId: message.requestId });
    } catch (error) {
      if (current()) connection.post({ type: "resume_done", requestId: message.requestId, error: error.message });
    } finally {
      if (restoring === message) {
        restoring = null;
        reporter.schedule();
      }
    }
  }

  function setRate(v, raw) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0.1 || value > 16)
      throw new Error("请输入 0.1–16 之间的倍率");
    try {
      v.playbackRate = value;
    } catch {
      throw new Error("当前播放器不支持这个倍率");
    }
  }
  async function tool(command, value) {
    if (command === "snapshot") return;
    const v = video();
    if (!v || v.readyState < 1) throw new Error("等待视频加载后再操作");
    if (command === "rate") {
      setRate(v, value);
      preferredRate = Number(value);
    } else if (command === "volume") {
      await BiliVolume.forVideo(v).set(value);
    } else if (command === "frame") {
      if (media().pageKind !== "video") throw new Error("直播不支持逐帧查看");
      if (following) throw new Error("退出跟随后可逐帧查看");
      attach();
      await frameStepper.step(Number(value?.direction));
    } else throw new Error("未知操作");
  }
  async function applyRoom(payload) {
    const remote = payload?.state;
    if (
      !remote ||
      (payload.applyPageSessionId &&
        payload.applyPageSessionId !== PAGE_SESSION_ID)
    )
      return;
    const target = BiliMedia.canonical(remote.targetUrl);
    if (!target) return;
    const timestamp = BiliMedia.number(remote.updatedAt);
    if (timestamp && timestamp < lastRemoteTime) return;
    lastRemoteTime = timestamp;
    if (media().targetUrl !== target) {
      if (navigatingTo === target) return;
      navigatingTo = target;
      ++applyGeneration;
      location.assign(target);
      return;
    }
    if (remote.pageKind === "live") return;
    const generation = ++applyGeneration;
    const received = Date.now();
    const v = await waitVideo();
    if (!v || generation !== applyGeneration || media().targetUrl !== target)
      return;
    suppressUntil = Date.now() + 1400;
    const rate = BiliMedia.number(remote.playbackRate, 1);
    const elapsed = remote.paused ? 0 : ((Date.now() - received) / 1000) * rate;
    const position = Math.max(
      0,
      Math.min(
        BiliMedia.number(remote.currentTime) + elapsed,
        BiliMedia.number(v.duration, Infinity),
      ),
    );
    setRate(v, Math.min(16, Math.max(0.1, rate)));
    // Paused frames need precise seeks; playing video tolerates small network drift.
    const threshold = remote.paused ? 0.001 : SYNC_THRESHOLD;
    if (Math.abs(v.currentTime - position) > threshold)
      v.currentTime = position;
    if (remote.paused) v.pause();
    else if (v.paused) await v.play().catch(() => {});
    reporter.schedule(0, true);
  }
  async function waitVideo() {
    const expectedUrl = media().targetUrl;
    for (let i = 0; i < 80; i++) {
      if (media().targetUrl !== expectedUrl) return null;
      const v = video();
      if (v?.readyState >= 1) {
        attach();
        return v;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return null;
  }
  function cleanTitle(title) {
    return String(title || "")
      .replace(/[_-]哔哩哔哩(?:_bilibili)?$/i, "")
      .replace(/- 哔哩哔哩直播.*$/i, "")
      .trim();
  }
  function checkNavigation() {
    if (lastUrl === location.href) return;
    const changed =
      BiliMedia.canonical(lastUrl) !== BiliMedia.canonical(location.href);
    lastUrl = location.href;
    if (!changed) return;
    pageUpdatedAt = Date.now() / 1000;
    metadata = {};
    frameStepper?.dispose();
    frameStepper = null;
    attachedVideo = null;
    listenerController?.abort();
    restoring = null;
    reporter.reset();
    navigatingTo = "";
    ++applyGeneration;
    lastRemoteTime = 0;
    cachedVideo = null;
    requestMetadata();
    reporter.schedule(350);
  }
  function navigation() {
    checkNavigation();
    attach();
    // A SPA may update its URL before replacing videoData. Retry until the current metadata arrives.
    if (!metadata.videoTitle && BiliMedia.describe(location.href)?.pageKind === "video") requestMetadata();
  }
  window.addEventListener("pagehide", () => {
    reporter.flush(true);
    restoring = null;
    ++applyGeneration;
    connection.suspend();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    pageUpdatedAt = Date.now() / 1000;
    lastRemoteTime = 0;
    navigatingTo = "";
    connection.resume();
    requestMetadata();
    attach();
    reporter.schedule(0, true);
  });
  document.addEventListener("visibilitychange", () => reporter.schedule(0, true));
  connection.connect();
  requestMetadata();
  attach();
  setInterval(navigation, 500);
  setInterval(() => {
    requestMetadata();
    reporter.schedule(0, true);
  }, 10000);
})();
