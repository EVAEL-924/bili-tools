/* Tie replies and cancellation to the exact port or connection that sent the request. */
class PendingRequests {
  constructor(timeoutMessage, timeoutMs = 8000) {
    this.pending = new Map();
    this.timeoutMessage = timeoutMessage;
    this.timeoutMs = timeoutMs;
  }

  send(channel, message) {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(this.timeoutMessage));
      }, this.timeoutMs);
      this.pending.set(requestId, { channel, resolve, reject, timer });
      try {
        const data = { ...message, requestId };
        const sent = typeof channel === "function" ? channel(data) : channel.postMessage(data);
        if (sent === false)
          throw new Error("连接已断开，请重试");
      } catch (error) {
        this.finish(channel, { requestId, ok: false, error: error.message });
      }
    });
  }

  finish(channel, message, value) {
    const pending = this.pending.get(message.requestId);
    if (!pending || pending.channel !== channel) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.requestId);
    if (message.ok) pending.resolve(value);
    else pending.reject(new Error(message.error || "操作失败"));
  }

  cancel(channel, error) {
    for (const [requestId, pending] of this.pending)
      if (pending.channel === channel) this.finish(channel, { requestId, ok: false, error });
  }
}
