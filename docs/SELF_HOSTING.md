# 自部署同步服务

单独调倍速、下载和保存本地待看时，可以跳过本文。只有同步观看和共享待看需要服务端。扩展没有预设服务器，也没有公共房间。

服务按昵称区分连接，没有密码、邀请码和权限分组。能连上同一服务的人都能查看在线名单、加入共享房间、增删共享待看。请只让你信任的人连接。同名用户重新连接时，会替换已有连接。

## 用 Docker Compose 启动

下载或克隆**项目源码**，进入含 `compose.yaml` 的项目根目录。浏览器扩展 ZIP 只包含客户端。

```sh
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8000/health
```

看到 `"ok":true` 表示服务已就绪。在同一台电脑上的扩展中，点右上角用户名 → **服务器地址**，输入 `ws://127.0.0.1:8000/ws` 并保存。连接成功后，设置页会显示绿色圆点。

默认只向宿主机回环地址发布端口。若 8000 已被占用，在 `compose.yaml` 旁创建 `.env`，写入 `BILI_PORT=8787` 后再启动。访问宿主机时把地址中的 `8000` 改为 `8787`。

- 查看日志可用 `docker compose logs --tail=100 sync`。
- 停止可用 `docker compose down`。共享条目保存在命名卷 `watch-data` 中，保留卷即可在下次启动时恢复。请勿使用 `down -v` 清理需要保留的数据。
- 更新时先备份数据，替换源码，再运行 `docker compose up -d --build`。沿用原 Compose 项目名，以便复用数据卷。重启会清空在线房间。

## 直接使用 Python

在项目根目录使用 Python 3.11。以下命令适用于 macOS 和 Linux。

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python -m server.app
```

Windows PowerShell 可用以下命令，无需激活脚本。

```powershell
py -3.11 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m server.app
```

直接启动时可以通过环境变量调整配置。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8000` | HTTP 和 WebSocket 共用端口 |
| `LIBRARY_DB` | `server/data/library.sqlite3` | 共享待看数据库，请放在持久、可写的目录中 |

运行一个服务进程即可。房间状态保存在内存中，不支持多进程之间共享。

## 让朋友接入

`127.0.0.1` 指向每个人自己的电脑。异地使用时，建议让设备先加入同一个受限的私有网络。在服务端把监听地址绑定到该网络的接口，并只允许指定设备访问。使用 Compose 时，修改 `ports` 中的宿主机地址，容器内端口保持 8000。

如果通过反向代理访问，请仅对获准的客户端放行 `/ws`，正确转发 WebSocket Upgrade，并使用有效证书。示例地址 `wss://sync.example.org/ws` 需要换成你自己的域名。TLS 保护传输，仍需要限制访问。请勿把没有访问控制的服务直接开放到互联网。

让两端使用不同昵称，填入同一服务器地址。在房主的 B 站视频页选择 **同步观看 → 开始共享**。另一端点 **加入**，扩展会打开新标签页。双方仍需各自具备观看权限。

## 常见问题

- **连接失败**　先从客户端所在设备检查网络是否能到达服务，再确认使用 `ws://` 或 `wss://`，路径为 `/ws`。扩展会为只含协议和主机的地址补上路径，不接受带有用户名、密码、查询参数或片段的地址。
- **服务器地址改了**　扩展按规范化地址区分共享缓存和个人进度。切换地址会退出当前房间。清空地址可恢复仅本地模式。
- **重启后没有原来的待看**　核对数据库路径或 Compose 项目名与数据卷。迁移时先停止服务再复制数据库，或使用 SQLite 在线备份工具。个人的播放位置和倍速保留在原浏览器中。

[返回项目首页](../README.md) · [隐私与权限](../PRIVACY.md)
