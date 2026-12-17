MindSpark 简体中文覆盖包
基于你上传的 MindSpark.zip 本地克隆版本制作。

使用方法：将此 ZIP 解压到原 MindSpark 仓库根目录，覆盖同名文件。
不需要重新 clone、重新登录、修改 token、变更 GitHub Pages 设置或迁移数据。
Git Bash：
  cd ~/Documents/MindSpark
  unzip -o ~/Downloads/MindSpark-zh-CN.zip -d .
  git status --short
  git add public test
  git commit -m "Localize MindSpark to Simplified Chinese"
  git push origin main
进入 GitHub Actions 查看 Pages 部署，完成后打开网站并 Ctrl+F5。

本包只包含改动文件：public/ 7 个、test/ 若干原测试的中文显示断言适配；未包含 .git、私有数据、凭证。
汉化主界面、登录页、菜单、偏好设置、工具提示、导出、常见提示，57 个原有模板标题及简介。新增三个完整中文模板：项目实施计划、技术方案设计、年度工作总结。原有模板内部示例内容和少数动态提示仍可能是英文。
保留原存储、认证和同步逻辑。未修改已有导图数据。
本地浏览器端到端测试受当前运行环境限制，未能执行；真实 GitHub 私有仓库同步需在部署后验证。


新增：知犀原生文件导入（.zxm）
- 导入菜单现可直接选择 .zxm 文件，无需先转成 XMind 或 Markdown。
- 读取压缩包内 content.json 和 resources/ 图片资源，图片使用本地嵌入数据，不依赖知犀 OSS 临时签名链接。
- 保留节点文字、父子层级、导图向右/向左等布局方向、图片资源及原始显示宽高。
- 支持导入时解析部分 Quill 富文本属性（粗体、斜体、下划线、删除线、文字颜色、背景色、字号及链接）。
- 对本次提供的样本：333 个节点、41 张图片，图片资源全部在压缩包内找到。
- 重要限制：本次 .zxm 样本没有保存独立节点坐标、完整主题色板或节点样式参数，因此无法仅凭该文件做到像素级复刻；导入会按 MindSpark 布局引擎重新排版，采用相近的 classic 风格。
- 大图导入会使导图 JSON 变大。本样本转为内嵌图片后的 JSON 约 8.8 MB，可能超过浏览器 localStorage 的本地备份额度；云端 GitHub 保存仍需等待成功提示。若网络中断，请先不要关闭页面，确认云端保存状态。
- 自动化测试：新增 .zxm ZIP 解析、图片资源嵌入和布局方向测试。

新增：本地优先 + GitHub 私有仓库双向同步
- 本地编辑使用 Node.js + SQLite；GitHub 仅负责跨设备同步和备份，编辑时不等待 GitHub 网络响应。
- 新增 sync-engine.js：使用本机 Git SSH 密钥同步现有 mindspark-maps 仓库，不需要在应用中保存 GitHub PAT。
- 本地修改保存后约 2.5 秒触发上传；后台每 60 秒检查一次云端变化。关闭浏览器后，只要本地 MindSpark 服务仍在运行，后台同步仍继续。
- 新增 /sync.html 同步管理页，可配置仓库地址、分支、手动同步、查看状态和处理冲突。
- 本地/云端同时修改同一张导图时保留双方快照，不静默覆盖；冲突页可选择保留本地或采用云端版本。云端墓碑删除为最终删除，选择保留本地编辑时会生成新 ID 的恢复副本。
- 新增“启动本地MindSpark.bat”，手动启动本地服务并自动打开浏览器。
- 本地数据库位于 data/mindspark.db；Git 同步工作副本位于 data/mindspark-cloud-repo/。data/ 已在 .gitignore 中排除，不要提交或公开。
- 首次连接前需确认 Git for Windows、Node.js 22+ 和 GitHub SSH 私钥可用。推荐先在 Git Bash 执行 ssh -T git@github.com 与 git ls-remote git@github.com:zj56/mindspark-maps.git。
- 同步测试使用本地 bare Git 仓库模拟远端，覆盖本地上传、云端拉取、文件夹合并、删除墓碑和冲突处理。尚未使用你的真实 GitHub 私有仓库进行端到端验证。
