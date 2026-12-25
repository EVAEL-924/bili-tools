/* One port per live document. A cached document can reconnect with the same session id. */
class PlayerConnection {
  constructor(onMessage, onConnect) {
    this.onMessage = onMessage;
    this.onConnect = onConnect;
    this.port = null;
    this.suspended = false;
  }

  connect() {
    if (this.port || this.suspended) return;
    clearTimeout(this.retry);
    let port;
    try {
      port = chrome.runtime.connect({ name: "bilibili-sync-content" });
    } catch {
      // Extension reload invalidates the old script until the page is refreshed.
      return;
    }
    this.port = port;
    port.onMessage.addListener((message) => {
      if (this.port !== port) return;
      this.onMessage(message).catch((error) => {
        if (this.port === port) this.post({ type: "client_error", error: error.message });
      });
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      this.disconnected(port);
    });
    this.onConnect();
  }

  disconnected(port) {
    if (this.port !== port) return;
    this.port = null;
    if (!this.suspended) this.retry = setTimeout(() => this.connect(), 1000);
  }

  post(message) {
    if (this.suspended) return false;
    if (!this.port) this.connect();
    if (!this.port) return false;
    try {
      this.port.postMessage(message);
      return true;
    } catch {
      this.disconnected(this.port);
      return false;
    }
  }

  suspend() {
    this.suspended = true;
    clearTimeout(this.retry);
    const previous = this.port;
    this.port = null;
    try { previous?.disconnect(); } catch { /* Already disconnected. */ }
  }

  resume() {
    this.suspended = false;
    this.connect();
  }
}
