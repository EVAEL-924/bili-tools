/* Pause and seek by source frames, independent of playback speed. */
(function (root) {
  class FrameStepper {
    constructor(video, getRate) {
      this.video = video;
      this.getRate = getRate;
      this.samples = [];
      this.queue = Promise.resolve();
      this.controller = new AbortController();
      video.addEventListener(
        "seeking",
        () => {
          this.previous = null;
          this.frameTime = null;
        },
        { signal: this.controller.signal },
      );
      video.addEventListener("loadedmetadata", () => this.reset(), {
        signal: this.controller.signal,
      });
      this.observe();
    }
    reset() {
      this.samples = [];
      this.previous = null;
      this.frameTime = null;
    }
    observe() {
      const v = this.video;
      if (!v.requestVideoFrameCallback || this.controller.signal.aborted)
        return;
      this.callback = v.requestVideoFrameCallback((_, frame) => {
        this.frameTime = frame.mediaTime;
        // Media timestamps already use the source clock. At higher speeds the
        // compositor may skip frames, so include drops when counters are available.
        const total = !this.getRate() ? v.getVideoPlaybackQuality?.()?.totalVideoFrames : undefined;
        if (this.previous && !v.paused && !v.seeking) {
          const presented = frame.presentedFrames - this.previous.presentedFrames;
          const frames = Math.max(presented, total - this.previousTotal || 0);
          const interval = (frame.mediaTime - this.previous.mediaTime) / frames;
          if (presented > 0 && interval >= 1 / 241 && interval <= 1 / 10) {
            this.samples.push(interval);
            if (this.samples.length > 30) this.samples.shift();
          }
        }
        this.previous = frame;
        this.previousTotal = total;
        this.observe();
      });
    }
    rate() {
      const source = this.getRate();
      if (source) return source;
      if (this.samples.length >= 5) {
        const sorted = [...this.samples].sort((a, b) => a - b);
        // Average nearby samples to smooth millisecond timestamp rounding, but
        // reject intervals skewed by skipped frames or a presentation stall.
        const median = sorted[Math.floor(sorted.length / 2)];
        const stable = sorted.filter(value => Math.abs(value - median) <= median * 0.2);
        return stable.length / stable.reduce((sum, value) => sum + value, 0);
      }
      return 0;
    }
    step(direction) {
      const operation = this.queue
        .catch(() => {})
        .then(() => this.seek(direction));
      this.queue = operation;
      return operation;
    }
    async seek(direction) {
      const v = this.video;
      if (this.controller.signal.aborted || !v.isConnected)
        throw new Error("视频已切换，请重试");
      const rate = this.rate();
      if (!rate) throw new Error("暂未识别帧率，请先播放片刻再试");
      if (direction !== 1 && direction !== -1)
        throw new Error("无效的逐帧方向");
      v.pause();
      // Prefer the displayed frame's timestamp. A half-frame offset avoids rounding
      // onto the previous frame at seek boundaries, including 23.976/29.97 fps.
      const interval = 1 / rate;
      // The visible frame may be several frames ahead of currentTime at 3×.
      // A seek invalidates its timestamp until the next compositor callback.
      const current = this.frameTime ?? Math.floor((v.currentTime + 0.00001) * rate) / rate;
      const target = Math.max(
        0,
        Math.min(v.duration - 0.0001, current + (direction + 0.5) * interval),
      );
      if (
        !Number.isFinite(target) ||
        Math.abs(target - v.currentTime) < 0.00001
      )
        return;
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          v.removeEventListener("seeked", done);
          this.controller.signal.removeEventListener("abort", aborted);
          error ? reject(error) : resolve();
        };
        const done = () => finish();
        const aborted = () => finish(new Error("视频已切换，请重试"));
        const timer = setTimeout(
          () => finish(new Error("视频缓冲中，请稍后重试")),
          2500,
        );
        v.addEventListener("seeked", done, { once: true });
        this.controller.signal.addEventListener("abort", aborted, {
          once: true,
        });
        v.currentTime = target;
      });
      // Let the compositor report the new frame before accepting another step.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    dispose() {
      this.controller.abort();
      if (this.callback != null)
        this.video.cancelVideoFrameCallback?.(this.callback);
    }
  }
  root.FrameStepper = FrameStepper;
})(globalThis);
