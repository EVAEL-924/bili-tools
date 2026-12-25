# 开发、测试与打包

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `extension/manifest.json` | Chrome Manifest V3、权限、脚本加载顺序、扩展版本 |
| `extension/popup.*` 和 `extension/popup/` | 弹窗入口、工具、待看列表、同步和设置 |
| `extension/background.js` 和 `extension/background/` | Service Worker、标签页绑定、房间状态、列表与续看 |
| `extension/content.js` 和 `extension/content/` | 播放器、消息端口、页面生命周期和播放进度 |
| `extension/routes.js`、`media.js`、`page-metadata.js` | 媒体地址、合集匹配和页面元数据 |
| `extension/resources.js`、`download.js`、`covers.js` | 资源选择、原视频页下载和封面缓存 |
| `server/` | FastAPI、房间、媒体校验与 SQLite 共享条目 |
| `scripts/` | 隔离测试、扩展打包、可选签名更新工具 |

直接从 `extension/` 加载扩展即可开发，无需 npm 构建。默认配置不连接同步服务。调试时建议使用独立的浏览器资料目录和本地测试服务。

## 运行测试

需要 Python 3.11、Node.js 22 或更高版本、OpenSSL、PowerShell 和 Chromium。推荐在虚拟环境中运行。

```sh
python -m pip install -r requirements-dev.txt
python -m playwright install chromium
python scripts/check.py
```

Linux 首次搭建环境时，如缺少浏览器系统依赖，可使用 `python -m playwright install --with-deps chromium`。脚本支持通过 `NODE`、`POWERSHELL` 和 `BROWSER_PYTHON` 指定二进制路径。

- Node 测试覆盖地址、待看、封面、逐帧、资源解析和连接。
- Python 测试使用临时数据库和独立发布目录。更新脚本使用临时密钥和本地 HTTP 服务，测试签名校验、拒绝降级、失败回滚和中断恢复。
- Playwright 加载临时扩展副本，在真实的工具栏弹窗中检查尺寸、动效、设置和下载，并测试多浏览器同步与浏览器前进／后退缓存。
- 请检查测试输出中的 `skipped`。缺少 PowerShell 或 Playwright 时，相关测试会跳过。Linux 上的 PowerShell 测试无法覆盖 Windows 下双击 BAT 的全部行为。

修改前后端媒体规则时，同步维护 `tests/fixtures/media-routes.json`，保留列表当前视频、分 P 和筛选条件。修改共享待看时，确保个人进度、倍速与共享条目仍各自独立。

## 公开发行包

```sh
python scripts/package_extension.py
```

脚本检查依赖、许可、空服务器配置和文件清单，生成 `dist/bili-tools-版本号.zip` 并输出 SHA-256。ZIP 根目录直接包含 `manifest.json`。同一版本的不同内容不能覆盖已有文件。版本号来自 `extension/manifest.json`。

发布前请在干净的检出目录中执行全套测试，单独解压发行包并验证首次使用、仅本地模式与重新加载。发布 GitHub Release 时，标签采用 `v版本号`，附上扩展 ZIP 与校验值。工作流仅执行检查和构建，发布需由维护者手动操作。

## 可选的独立更新渠道

普通用户和只部署同步服务的用户无需此步骤。若要给自己的团队分发带有默认同步地址及 Windows 更新器的版本，可在仓库外准备一个独立的 JSON 配置文件。

```json
{
  "server_url": "wss://sync.example.org/ws",
  "update_base": "https://updates.example.org",
  "revision": 1
}
```

`server_url` 可留空。`update_base` 是提供更新接口的源地址，不带路径或末尾斜杠。`revision` 取 1–65535，追加为 Chrome 版本号的第四段。配置、输出目录和专用的 RSA 签名私钥都要保留在仓库之外。

```sh
python scripts/package_extension.py --channel ../channel.local.json \
  --key ../signing.pem --output ../channel-build
```

该命令在临时副本中注入默认地址、脚本和验签公钥。源目录不变。省略 `--publish` 时只打包。在发布命令中追加 `--publish`，才会签名并原子切换输出目录里的 `latest.json`。服务端仅在设置 `UPDATES_DIR` 后挂载 `/updates` 接口，路径需指向该渠道的输出目录。

更新脚本固定公钥和下载来源，校验签名、大小、SHA-256 与归档路径，完成下载后再备份、替换文件。保留旧 ZIP 和原签名密钥。不要将自定义发行包、密钥、配置文件或测试数据库上传到公共仓库。

[返回首页](../README.md) · [自部署同步服务](SELF_HOSTING.md)
