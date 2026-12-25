# Feishu Wiki Migrator · 跨组织飞书 / Lark 知识库无损迁移工具

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![Local Bridge](https://img.shields.io/badge/Privacy-Local%20Only-00B69B.svg)](#安全与隐私说明)

本地运行的 Web 应用：将旧飞书 / Lark 组织（Org A）的整个 Wiki 知识空间或任意子树，**无需第三方中间人、无需改为互联网公开访问**，高保真复制到新飞书 / Lark 组织（Org B）。

---

## 界面预览

### 1. 双组织连接与授权（支持扫码 User OAuth / 纯 Bot 模式）

![主界面与双组织授权](docs/screenshots/home-overview.png)

### 2. 目录树预览、实时控制台与迁移报告

![目录树预览、实时控制台与迁移报告](docs/screenshots/console-migration.png)

---

## 核心特性

- **双 Profile 隔离，密钥不落盘**：通过本机 `lark-cli` 独立 Profile（`wiki-migrator-src` / `wiki-migrator-dst`）隔离双组织凭证；App Secret 仅通过 `stdin` 传入 `lark-cli`，绝不写入明文配置文件、日志或响应。
- **双授权模式切换**：每侧独立支持 **扫码 User OAuth（推荐，无需把应用加为知识库成员）** 与 **纯 Bot 模式**；同时提供授权链接一键复制，方便在无痕窗口或另一浏览器中同时登录两个飞书组织。
- **全类型高保真迁移**：
  | 节点 / 内容类型 | 迁移策略 |
  | --- | --- |
  | 目录树与兄弟顺序 | 递归分页预序扫描，严格按原父子层级和兄弟顺序挂载 |
  | 新版文档 (`docx`) | XML 高保真迁移（自动解包 `<synced-source>` 同步块源文档并保留内部附件/正文，失败自动降级 Word 导入），自动清洗跨组织 `@人` 并保留封面图 |
  | 内嵌图片与文件附件 | 并发下载 `<img>` / `<source>` / `<figure>` 并随正文重新上传挂载 |
  | 内嵌电子表格 (`<sheet>`) | 自动读取源表值、公式、样式、边框、合并单元格、列宽与行高，在新文档中创建原生可编辑电子表格并回填 |
  | 内嵌画板 (`<whiteboard>`) | 原生可编辑迁移：导出 `raw` OpenAPI 节点与画板内嵌图片并重传至目标画板（`parent-type=whiteboard`），自动解绑 `mind_map` 等非容器 `parent_id` 并将便利贴 `sticky_note.user_id` 替换为目标组织授权用户 `open_id` |
  | 空目录占位文档 | 无正文的目录占位 `docx` 直接通过 `wiki +node-create` 建节点，避免无效导出/移动 |
  | 旧版文档 (`doc`) / 表格 (`sheet`) / 幻灯片 (`slides`) | 官方 `drive +export` / `drive +import` 无损迁入 |
  | 多维表格 (`bitable`) | 优先官方 `.base` 快照（完整保留多表、字段、视图与记录），超限自动降级 `.xlsx` |
  | 独立文件节点 (`file`) | 先 `drive +upload` 再 `wiki +move` 移入目标父节点，确保返回真实 Wiki `node_token`，子节点挂载不报错 |
  | 快捷方式 (`shortcut`) | 第二阶段按 `旧 Token → 新 Token` 映射表自动重建（指向库外节点的会跳过并给出警告） |
- **Phase 3 自动回填与互链保护**：全部节点挂载到目标 Wiki 后，并发回填 `<sub-page-list/>` 子页面列表与站内互链（同时支持自闭合/成对 `<cite type="doc">` 与 `<a href>`，自动保护内嵌 `<sheet>`/`<whiteboard>` 不被覆盖并幂等去重）；指向本次迁移范围之外（其他空间或个人空间）的跨空间引用将保留原链接并在报告与提示栏中明确标注。
- **严格树结构保护**：任一父节点迁移失败时，自动阻止其子孙节点挂载到根目录以防目录错乱；修复后点击「仅重试失败项」即可按原层级恢复。
- **交互式目录树勾选与折叠**：支持父节点联动全选/取消子树、半选态显示、**勾选子节点自动带出全套父节点**、单节点收起/展开以及「展开全部 / 折叠全部」。
- **并发可控 + 大文件超时可调 + 断点续传**：
  - 并发线程手动输入（`1–32`，默认 `4`），内置 `AdaptivePacer` 自适应退避、`docs +create` 2 路并发闸门与 `10020` / `99991400` / `wiki +move` 瞬态自动重试。
  - 单次操作超时时长可自选（`1–120` 分钟，默认 `10` 分钟），适合含超大 Excel / 安装包附件的知识库。
  - 任务状态与映射原子持久化于本机 `server/data/jobs/<jobId>/job.json`，支持暂停、取消、断点续传、仅重试失败项及导出对照表 CSV（含原文档链接）。
- **跨组织作者姓名匹配 & 批量转移所有者**：支持自动按姓名匹配双组织内部成员、重名候选与逐行搜索、兜底人设置、实时进度条以及幂等防重复转移。

---

## 前置准备

1. **Node.js >= 22**
2. **安装官方 `lark-cli`**：
   ```bash
   npm install -g @larksuite/cli
   ```
3. **飞书 / Lark 开发者后台自建应用**（源组织与目标组织各建 1 个）：
   - **安全设置（强烈建议）**：开启 **「刷新 user_access_token」**，避免大型知识库迁移超过 2 小时后授权过期。
   - **源组织（Org A）推荐权限**：
     `wiki:wiki:readonly`、`wiki:space:read`、`wiki:space:retrieve`、`wiki:node:read`、`wiki:node:retrieve`、`docx:document:readonly`、`docs:document.content:read`、`docs:document.media:download`、`docs:document:export`、`drive:file:download`、`drive:drive:readonly`、`sheets:spreadsheet:read`、`sheets:spreadsheet.meta:read`、`board:whiteboard:node:read`、`contact:user.base:readonly`、`contact:user:search`、`offline_access`
   - **目标组织（Org B）推荐权限**：
     `wiki:wiki`、`wiki:space:read`、`wiki:space:retrieve`、`wiki:node:read`、`wiki:node:retrieve`、`wiki:node:create`、`wiki:node:move`、`docx:document`、`docx:document:create`、`docx:document:write_only`、`docs:document.media:upload`、`docs:document:import`、`docs:permission.member:transfer`、`drive:file:upload`、`drive:drive`、`sheets:spreadsheet:create`、`sheets:spreadsheet:read`、`sheets:spreadsheet:write_only`、`sheets:spreadsheet.meta:read`、`sheets:spreadsheet.meta:write_only`、`space:document:move`、`board:whiteboard:node:create`、`contact:user:search`、`offline_access`
   - 页面在检测到缺失权限时，也会自动生成并弹出对应的飞书「一键申请权限」链接。

---

## 快速开始

```bash
git clone https://github.com/bbblq/feishu-wiki-migrator.git
cd feishu-wiki-migrator

# 安装依赖
npm --prefix server install
npm --prefix client install

# 构建前后端
npm run build

# 启动服务（默认监听 http://127.0.0.1:3456）
npm run start
```

打开浏览器访问：**`http://127.0.0.1:3456`**

### 开发模式

```bash
# 终端 1（后端 Express API，端口 3456）
npm run dev:server

# 终端 2（前端 Vite，端口 5173，已配置 /api 代理）
npm run dev:client
```

### 运行测试

```bash
npm test
```

---

## 使用说明

1. **01 连接源组织与原 Wiki**：选择平台（飞书 / Lark）与身份模式（推荐扫码 User），填入源组织 `App ID` / `App Secret` 并完成授权，然后粘贴原 Wiki 链接、空间 ID 或点击「从空间列表选择」。
2. **02 连接目标组织与迁入位置**：同上配置目标组织应用并完成授权，指定目标知识空间或目标父节点。
3. **03 扫描目录树并启动迁移**：
   - 点击「扫描源 Wiki 目录树（只读预览）」，按需勾选节点（默认扫描整个空间；取消勾选「扫描整个知识空间」可仅迁单节点及其子树）。
   - 大型知识库建议参数：**并发线程 `4`**（飞书免费版调太高易触发 `99991400` 限流），**超时时长 `20–30` 分钟**（防大附件 / 安装包上传下载超时）。
   - 点击「开始无损迁移」，可在右侧实时观察日志、进度与异常报告；有问题的文档会直接显示「原文档 ↗」和「复制原链接」。
4. **迁移后收尾（可选）**：
   - 点击「原位重迁降级项」可对历史任务中的 Word 降级文档与失败原生画板执行原位修复（不产生重复文档、不破坏子树层级）。
   - 点击「修复子页面列表与互链」可对任意历史任务补跑 Phase 3 修复；跨空间 / 范围外引用因无法确定目标位置会保留原链接并给出提示。
   - 点击「按姓名匹配转移作者」可按姓名自动匹配目标组织成员并批量转移文档所有者（Owner）。
   - 点击「导出对照表 CSV」可下载完整的新旧链接映射表与告警明细。

---

## 安全与隐私说明

- 服务默认仅绑定 **`127.0.0.1`**，所有数据与中转临时文件仅保存在本机 `server/data/`（已在 `.gitignore` 中排除）。
- `App Secret` 仅通过 `stdin` 传给本机 `lark-cli`，不写入项目配置文件或日志。
- 若使用纯 Bot 模式，请注意 Bot 本身必须是源/目标知识空间的成员；推荐使用 User OAuth 扫码授权。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
