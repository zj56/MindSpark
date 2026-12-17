# MindSpark 本地优先 + GitHub 双向同步

## 目标架构

- 本地编辑：Node.js 本地服务器 + SQLite，编辑和图片处理不依赖 GitHub 网络。
- 云端存储：用户自己的 GitHub 私有仓库，沿用 MindSpark 原有结构：`maps/*.json`、`_index.json`、`_folders.json`、`_deleted.json`。
- 认证：通过 Git CLI 使用本机现有 SSH 密钥，不在应用中保存 GitHub PAT。
- 同步：本地修改后约 2.5 秒触发上传；后台每 60 秒检查一次云端更新；关闭浏览器后只要本地服务器仍运行，同步任务仍会继续。
- 冲突：同一张导图在本地和云端都发生不同修改时，保留两份内容并在同步管理页提供“保留本地”或“采用云端”处理选项。

## 环境要求

- Node.js 22 或更高版本（MindSpark 使用内置 `node:sqlite`）。
- Git for Windows。
- 已将 SSH 公钥添加到 GitHub，并且该密钥对目标私有仓库具有读写权限。

## 启动

双击 `启动本地MindSpark.bat`，或在项目目录运行：

```bash
node launcher.js
```

本地编辑器：<http://localhost:3000/>

同步管理页：<http://localhost:3000/sync.html>

## 首次连接

1. 确认私有仓库 `zj56/mindspark-maps` 已存在。
2. 在 Git Bash 中测试：

   ```bash
   ssh -T git@github.com
   git ls-remote git@github.com:zj56/mindspark-maps.git
   ```

3. 启动本地 MindSpark，打开同步管理页。
4. 仓库地址填写：`git@github.com:zj56/mindspark-maps.git`。
5. 分支填写 `main`，点击“连接并开始首次同步”。

首次同步会把云端和本地导图合并。云端独有导图会下载到 SQLite，本地独有导图会上传到私有仓库。若同 ID 导图在两端内容不同，会产生冲突记录，不会静默覆盖。

## 数据位置

- SQLite：默认 `data/mindspark.db`。
- Git 工作副本：`data/mindspark-cloud-repo/`。
- Git 工作副本是私有仓库的本地镜像，请不要手动修改其中的文件。
- 上述 `data/` 不应提交到 MindSpark 源码仓库。

## 同步行为

- 本地保存后触发延迟同步。
- 后台每 60 秒检查云端分支。
- 同步失败会保留 SQLite 中的本地数据，并在同步管理页显示错误；下一个周期会重试。
- 删除使用 `_deleted.json` 墓碑记录，避免旧设备把已删除导图重新上传。
- 冲突处理前会保留本地与云端快照。建议在处理冲突前先备份 `data/mindspark.db`。

## 注意事项

1. 这是个人单机同步，不是多人实时协同编辑。
2. GitHub Pages 网页端仍然直接使用 GitHub API；本地端通过 Git SSH 同步。外出在网页端修改后，本地端通常在下一个 60 秒周期拉取。
3. 两端同时修改同一张导图时会出现冲突，需要在本地同步管理页选择保留哪一份。
4. SSH 私钥由 Git/Windows SSH Agent 管理；MindSpark 不读取或复制私钥。
5. `data/mindspark-cloud-repo/` 和 SQLite 数据库都含有个人导图内容，请勿公开或上传到公共仓库。
6. 同步管理接口应仅在默认的 `127.0.0.1` 本机监听环境下使用，不建议把本地服务暴露到公网。
