# 修仙界 · 收益监控

只读分析插件（油猴脚本）：修为圆满倒计时、坊市行情、百艺净收益、狩猎效率。
不代替操作，只嗅探页面自己收到的数据。

**当前版本：1.7.2**

## 安装

1. 浏览器先装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 点这里安装 / 更新：**[xxidle-compass.user.js](https://raw.githubusercontent.com/18734898441/xxidle-compass/main/xxidle-compass.user.js)**
3. 打开 <https://xxidle.com/>，右上角出现「收益监控」浮层即成功。

> 直连 GitHub 慢或打不开时，可改用 CDN 线路
> [jsDelivr 镜像](https://cdn.jsdelivr.net/gh/18734898441/xxidle-compass@main/xxidle-compass.user.js)（分支缓存 12 小时，更新会慢一点）。

## 更新

安装地址固定，内容随版本变。油猴默认每 24 小时自检，也可以在管理面板点
「检查用户脚本更新」；装好后脚本面板标题栏的版本号能看到当前版本。

## 配套数据站

网页版：<https://18734898441.github.io/xxidle-compass/>

行情/制作/采集/狩猎放进浏览器里算，支持多列排序、价格口径切换和价格历史。
脚本在游戏页每 30 秒把快照写进油猴存储，站点点「同步」时读出来，全程不经过服务器。

## 仓库结构

- 分支 `main`（就是这里）：只放用户脚本与安装页
- 分支 `site`：只放网页数据站，GitHub Pages 从该分支根目录发布

## 说明

- 源码：`xxidle-compass.user.js`（由本地母本发布时自动改写地址后推送）
- 版本信息：`version.json`，安装页：`index.html`
- 本仓库由发布脚本自动写入，手改容易在下次发布时被覆盖。
