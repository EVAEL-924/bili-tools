/* Native volume below 100%; lazily add gain only for an audio source we can process. */
(function (root) {
  const controllers = new WeakMap();
  class VolumeControl {
    constructor(video) {
      this.video = video;
      this.context = null;
      this.gain = null;
      this.nativeVolume = video.volume;
      this.queue = Promise.resolve();
    }
    level() {
      return this.video.muted ? 0 : Math.round(this.video.volume * (this.gain?.gain.value || 1) * 100);
    }
    observe() {
      // A later adjustment in Bilibili's player takes precedence over amplification.
      if (this.video.volume !== this.nativeVolume && this.gain) this.gain.gain.value = 1;
      this.nativeVolume = this.video.volume;
    }
    canAmplify() {
      const video = this.video;
      if (!(video instanceof HTMLMediaElement) || video.mediaKeys) return false;
      if (video.srcObject instanceof MediaStream) return true;
      try {
        const src = new URL(video.currentSrc || video.src, location.href);
        return src.origin === location.origin || video.crossOrigin !== null;
      } catch { return false; }
    }
    async resume(context) {
      let timer;
      try {
        await Promise.race([
          context.resume(),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("请先在网页播放视频，再调高音量")), 1200); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    async amplify() {
      if (!this.canAmplify()) throw new Error("当前音源不支持超过 100 的音量");
      if (this.gain) {
        await this.resume(this.context);
        return;
      }
      const context = new AudioContext();
      try {
        // Resume before rerouting the element, so denied autoplay cannot silence it.
        await this.resume(context);
        const gain = context.createGain();
        gain.connect(context.destination);
        const source = context.createMediaElementSource(this.video);
        source.connect(gain);
        this.context = context;
        this.gain = gain;
      } catch (error) {
        await context.close();
        throw new Error(error.name === "InvalidStateError" ? "当前播放器不支持音量放大" : error.message);
      }
    }
    set(raw) {
      const level = Number(raw);
      if (raw === "" || raw == null || !Number.isFinite(level) || level < 0 || level > 200)
        return Promise.reject(new Error("请输入 0–200 之间的音量"));
      const task = this.queue.then(async () => {
        if (level > 100) await this.amplify();
        if (this.gain) this.gain.gain.value = Math.max(1, level / 100);
        this.nativeVolume = Math.min(1, level / 100);
        this.video.volume = this.nativeVolume;
        this.video.muted = level === 0;
        return this.level();
      });
      this.queue = task.catch(() => {});
      return task;
    }
  }
  root.BiliVolume = {
    forVideo(video) {
      if (!controllers.has(video)) controllers.set(video, new VolumeControl(video));
      return controllers.get(video);
    },
  };
})(globalThis);
