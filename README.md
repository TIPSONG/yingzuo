<p align="center">
  <img src="./assets/icon-256.png" width="72" height="72" alt="">
</p>

<h1 align="center">映作 · Yingzuo</h1>

<p align="center"><strong>为本地 ComfyUI 做的 Windows 绘图工作台</strong><br>
在同一张工作流上切换节点画布和参数表单，排队出图，再回到作品里找原图、看提示词。</p>

<p align="center">
  <strong><a href="https://github.com/TIPSONG/yingzuo/releases/download/v0.1.0-alpha.4/Yingzuo-Setup-0.1.0-alpha.4-x64.exe">下载安装版</a></strong> &nbsp;·&nbsp;
  <a href="https://github.com/TIPSONG/yingzuo/releases/download/v0.1.0-alpha.4/Yingzuo-Portable-0.1.0-alpha.4-x64.exe">下载便携版</a> &nbsp;·&nbsp;
  <a href="https://github.com/TIPSONG/yingzuo/releases/tag/v0.1.0-alpha.4">Alpha 4 更新说明</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/images/workbench-dark.webp">
  <img src="./docs/images/workbench-light.webp" width="1440" alt="映作作品查看器。左侧是一张示例人像，右侧显示提示词、种子、模型，以及收藏、定位文件和导出按钮。">
</picture>

<p align="center"><em>Alpha 2 作品查看器 · 仓库示例数据</em></p>

## 下载与运行

**第一次出图，先准备一份已经能在本机 ComfyUI 运行的工作流 JSON。** 两种下载都是未签名的 Windows x64 测试版。映作自带桌面运行时，绘图使用你自己的 ComfyUI、Python 环境和模型。

1. **连接 ComfyUI。** 打开映作，在「设置」填入 ComfyUI 目录、Python 可执行文件和服务地址。回到首页启动 ComfyUI。如果它已经在运行，点「连接已有服务」。默认地址是 `http://127.0.0.1:8188/`。
2. **导入工作流。** 进入「创作」，点「导入 JSON」，或在新标签页拖入文件。用「节点画布」调整节点和连线，切到「参数表单」修改提示词、尺寸或种子。两种视图编辑的是同一份草稿。
3. **运行并找回原图。** 点「运行」或按 <kbd>Ctrl</kbd> + <kbd>Enter</kbd>。完成后打开「作品」，点「在文件夹中显示」就能找到原图，默认在 `<ComfyUI>/output`。

<details>
<summary>便携数据、文件校验与托盘</summary>

- 想把数据随便携版一起带走，在 exe 同目录创建空文件 `portable.flag`，再启动。映作会使用旁边的 `data/`。[其他数据位置](./docs/使用与开发.md#数据与配置)
- 下载后可用 PowerShell 的 `Get-FileHash` 核对 SHA-256。[下载校验清单](https://github.com/TIPSONG/yingzuo/releases/download/v0.1.0-alpha.4/SHA256SUMS.txt)
- 关闭主窗口默认缩到托盘。要退出工作台或停止它管理的绘图服务，请使用托盘菜单。

</details>

## 工作台里有什么

| 想做什么 | 去哪里 |
| --- | --- |
| 同时做文生图和多图编辑 | 在**创作**里为每张工作流开一个标签，各自保留草稿。常用工作流可存为模板，自选要在表单中显示的参数。 |
| 查清 JSON 为什么跑不起来 | 在**创作**里点「诊断」，定位缺失的节点和模型。找到兼容的本地候选时可替换并撤销，需要换加载器或改连线时会提示核实。 |
| 管理模型和插件 | 在**在线资源**里搜索 Hugging Face、Civitai 并续传下载。在**资源与维护**里查看模型路径、备注和引用，更新插件或恢复备份。 |
| 一次排好几张图 | 在**任务队列**里查看进度、暂停后续提交，或取消某项任务。工作台重启后还能核对后端状态，找回已完成的输出。 |
| 整理作品和参考图 | 在**作品**里查看生成参数、导出原图或分享副本，把想留作参考的图片收进**收藏板**。 |

### 用本地 AI 调用映作

在「设置 → 本地 AI 接口（MCP）」启用接口并复制客户端配置，粘贴到 LM Studio 等支持 MCP 的本机客户端。连接后可以直接说：“用我打开的文生图工作流，画一张雨夜街景，完成后把预览发给我。” 映作沿用当前工作流和队列，本次提示词覆盖只作用于这项任务。[客户端配置、工具与示例](./docs/使用与开发.md#用本地-ai-调用映作)

### 在映作里做视频

在 **设置 → 本地 AI 接口（MCP）** 选好本机 FreeVideo 安装目录，可勾选 **按需启动 FreeVideo**。桌面创作无需开启 MCP。

1. 打开 **视频创作**，选择文生视频或图生视频。也可以从已生成的图片详情点 **用作视频首帧**。
2. 写下画面和镜头运动，选时长、画幅与质量。**预检参数** 可查看实际帧数和时长，**加入队列** 后与图片任务依次执行。
3. 在 **最近的视频** 中点 **查看成片**，可直接播放、拖动进度或打开文件夹。

本地 AI 通过同一个映作 MCP 接口就能从出图接着做视频，还能找回任务、取消指定任务、分段取回 MP4。[配置与图转视频示例](./docs/使用与开发.md#用同一个接口生成视频)

### 后台浏览器验收

给映作可执行文件加上 `--webui`，打开它生成的 `Open-WebUI.html`，就能在浏览器验收工作流，同时在桌面继续做自己的事。浏览器工作台有独立的草稿和数据库。两边连接同一个 ComfyUI 时，会共用显存和出图目录。[启动、停止与数据隔离](./docs/使用与开发.md#后台浏览器验收)

<a name="修复与验证"></a>

## Alpha 4 更新

便携版可以在桌面工作台运行时启动或重新配对 WebUI。每次启动都有独立的解包目录，关闭其中一个实例后，另一个仍能读取自己的界面资源。

重启并恢复备份后，映作会打开工作台并载入还原的草稿。从源码双击 `Start-Desktop.cmd` 也会执行同一套恢复流程。Windows 打包命令支持含空格的项目路径。

### Alpha 3 更新

任务队列现在显示提交时的工作流名称。首页查看 LM Studio 状态时只查询已运行的本机服务；点击「停止 ComfyUI」会先保存画布，成功后侧栏会显示已断开。

### Alpha 2 验证记录

Alpha 2 修复了队列取消时丢失结果、断点续传误报完成、模板切源时导入同名工作流等问题。资源管理现在能区分不同目录里的同名模型，备份也能找回自定义目录里的收藏图片。[完整更新记录](https://github.com/TIPSONG/yingzuo/releases/tag/v0.1.0-alpha.2)

在 RTX 5080 Laptop 上，Qwen Image 2.1 Q6_K 已实际生成 1024 × 1024 文生图，并用人物照和衬衫照完成 896 × 1152 双图编辑。提示词润色模型兼容性仍待单独验证。Alpha 2 发布构建通过了安装升级、卸载、便携数据、托盘和打包版 WebUI 检查。[真机出图记录](./docs/development/2026-12-01-WebUI真机验收.md) · [Windows 发布构建](https://github.com/TIPSONG/yingzuo/actions/runs/46625891886)

## 从源码开发

使用 Node.js 22.12 或更新版本，在仓库根目录运行以下命令。

```powershell
npm ci
npm run desktop
```

[使用与开发指南](./docs/使用与开发.md) · [产品规格](./docs/产品规格.md) · [贡献与 PR 规则](./CONTRIBUTING.md) · [反馈问题](https://github.com/TIPSONG/yingzuo/issues)
