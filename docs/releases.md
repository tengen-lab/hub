# 客户端发布

主下载站是 `https://tengen.atoma.one`，备用下载在 [GitHub Releases](https://github.com/tengen-lab/engine/releases/latest)。Hub 从独立的 R2 桶 `tengen-releases`（绑定名 `RELEASES`）公开提供文件。训练产物的盘点和清理只访问训练产物桶。

## 桶内布局

```text
latest
v16/install.sh
v16/<安装包文件名>
v0.17.0/install.sh
v0.17.0/<安装包文件名>
```

`latest` 是纯文本版本号，支持语义化版本（例如 `0.17.0`，可带可选 `v` 前缀与结尾换行）以及历史正整数版本（例如 `16`）。对应目录是 `v0.17.0/` 或 `v16/`。文件名使用英文字母、数字、点、下划线、加号和连字符。

## 发布顺序

1. 首次部署前运行 `npx wrangler r2 bucket create tengen-releases` 创建桶。
2. 选一个新版本号，把安装脚本、安装包和该版本需要的其他文件全部上传到版本目录，并将同一版本发布到 GitHub 作为备用。已发布的版本路径永久对应原文件，修订文件时使用新版本号。
3. 从 `/releases/download/v<版本号>/<文件名>` 下载并核对文件，再更新 `latest`。接入页在首次发布前显示“安装包准备中”。

以下命令以 `0.17.0` 为例。在待发布文件的目录里把 `$package` 设为安装包文件名。

```sh
npx wrangler r2 object put "tengen-releases/v0.17.0/$package" --file "$package" --remote
npx wrangler r2 object put tengen-releases/v0.17.0/install.sh --file install.sh --remote
curl -fI https://tengen.atoma.one/releases/download/v0.17.0/install.sh
# 核对该版本所有文件后切换
printf '0.17.0\n' | npx wrangler r2 object put tengen-releases/latest --pipe --remote
```

本地联调使用 `--local` 上传到本地桶，配合 `npm run dev` 访问相同路径。

本仓库的 Wrangler 4.170.0 单次远程上传上限为 300 MiB。超过这个大小的文件可通过 R2 的 S3 兼容接口分段上传到同一个对象键。[R2 分段上传](https://developers.cloudflare.com/r2/objects/multipart-objects/)

## 下载与缓存

- `/releases/download/v2/<文件名>` 提供固定版本，缓存一年。
- `/releases/latest/download/<文件名>` 提供当前版本，缓存 60 秒。`/install.sh` 提供同一版本的安装脚本。
- 支持 `HEAD`、`ETag`、`If-None-Match` 和单段 `Range: bytes=...`。有效的分段请求返回 206，超出文件的范围返回 416。
- 边缘缓存复用固定版本的完整文件，本站单个缓存对象上限为 512 MB。更大的文件直接从 R2 流式下载，仍支持断点续传。[Cloudflare 缓存限制](https://developers.cloudflare.com/workers/platform/limits/#cache-api-limits)
