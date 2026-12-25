/* WebSocket transport only; room membership and tab bindings live in background.js. */
function syncServerUrl(raw) {
  const invalid = new Error("请输入有效的 ws:// 或 wss:// 地址");
  if (typeof raw !== "string") throw invalid;
  const value = raw.trim();
  if (!value) return "";
  if (value.length > 512 || !/^wss?:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value)) throw invalid;
  let url;
  try { url = new URL(value); } catch { throw invalid; }
  if (!url.hostname || url.username || url.password || url.port === "0") throw invalid;
  if (url.pathname === "/") url.pathname = "/ws";
  if (url.href.length > 512) throw invalid;
  return url.href;
}

class SyncConnection {
  constructor(url, { onMessage, onStatus, onDisconnect }) {
    this.url = url;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onDisconnect = onDisconnect;
    this.socket = null;
    this.attempts = 0;
  }

  connect(username, url = this.url) {
    clearTimeout(this.retryTimer);
    clearInterval(this.keepaliveTimer);
    const previous = this.socket;
    this.socket = null;
    previous?.close();
    if (url !== this.url) this.attempts = 0;
    this.url = url;
    this.username = username;
    if (!username || !url) {
      this.onStatus({ connected: false, connecting: false, error: "" });
      return;
    }
    this.onStatus({ connected: false, connecting: true, error: "" });
    let socket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.onStatus({
        connected: false,
        connecting: false,
        error: `连接失败: ${error.message}`,
      });
      this.retry();
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.send({ type: "login", username });
      this.keepaliveTimer = setInterval(
        () => this.send({ type: "ping", clientTime: Date.now() / 1000 }),
        20000,
      );
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (payload.type === "login_ok")
        this.onStatus({ connected: true, connecting: false, error: "" });
      this.onMessage(payload);
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.onStatus({ error: "同步服务连接失败" });
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      clearInterval(this.keepaliveTimer);
      this.socket = null;
      this.onDisconnect();
      this.onStatus({
        connected: false,
        connecting: false,
        error:
          event.code === 4002
            ? "用户名已在其他窗口登录，请修改用户名"
            : "同步服务已断开",
      });
      // A duplicate name must not create a reconnect battle between two clients.
      if (event.code !== 4002 && event.code !== 4001) this.retry();
    });
  }

  retry() {
    clearTimeout(this.retryTimer);
    const delay = Math.min(15000, 3000 * ++this.attempts);
    this.retryTimer = setTimeout(() => this.connect(this.username), delay);
  }

  send(payload) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }
}
