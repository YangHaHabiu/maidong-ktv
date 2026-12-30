# 麦动 KTV Web

浏览器可以扫描 OpenList 中已有的歌曲和 MV。手机与电视共用服务端队列，电视端打开播放页后按队列顺序播放。

## Docker 部署

在本目录（`web-openlist`）构建镜像。将外部目录挂载到 `/data`，保存 OpenList 连接、曲库索引、队列、收藏和播放历史。

```sh
docker build -t maidong-ktv-web .
docker run -d --name maidong-ktv-web --restart unless-stopped -p 8090:8090 -v /path/to/ktv-web-data:/data maidong-ktv-web
```

首次打开网页会直接进入 OpenList 初始配置。完成 OpenList 登录和目录验证后可进入首页，并自动开始首次扫描。其他浏览器使用该曲库对应的 OpenList 账号、登录密码和已设置的目录密码登录。电视打开 `http://服务器IP:8090/tv`，手机打开 `http://服务器IP:8090/m`。

## 导入歌曲

1. 进入 **网盘设置**，填写 OpenList 地址、账号、登录密码和歌曲目录。有目录密码时也填上。账号基本路径已经设为 `/KTV` 时，歌曲目录填 `/`。
2. 首次点击 **连接并进入** 会自动扫描。以后加了新歌，可在网盘设置点 **立即加歌** 重新扫描。扫描递归读取目录和子目录，在完整扫描后更新索引。失败时保留上次索引。
3. 返回曲库按歌名、歌手或拼音搜索。文件名按 `歌手-歌名.扩展名` 识别。点歌后电视会自动接续播放，浏览器若阻止自动播放，首次点击 **启用播放**。

服务端通过 OpenList 登录 API 取得并保存令牌，登录密码仅用于当次登录。令牌到期时重新填写账号和登录密码。播放时由 FFmpeg 生成临时 HLS，原始歌曲留在 OpenList。含两条音轨的 MV 可以切换第一、第二轨，曲目的实际原唱伴唱顺序由源文件决定。只有单条混音轨的歌曲使用原音轨。

拼音字典来自同一麦动 KTV Android 项目的 `pinyin_chars.json`。此服务面向 OpenList 的 NAS 曲库，安卓的在线歌源、U 盘、原生解码设置和 App 内更新功能需要使用对应的 Android 客户端。
