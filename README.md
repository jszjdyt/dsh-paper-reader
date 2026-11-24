# 文献阅读助手（dsh-paper-reader）

在 DeepSeek Harness 客户端里读英文论文，四个功能一站解决：

1. **指哪打哪** —— 在论文页面上选中任意文字，弹出工具条，一键翻译成学术中文。
2. **解释图** —— 论文里的图会被自动框出，点一下就用图注＋页面上下文（模型支持图片时还会直接读图）讲清这张图。
3. **术语讨论** —— 右侧「讨论」页签里对专业名词、方法细节、统计数字连环追问；X-ray 生成的术语卡点一下就能开聊。
4. **Paper X-ray** —— 先看一屏速览：一句话总结、研究问题、方法路径、关键发现、图注导航、术语表、局限、5 分钟速读路径，再决定精读哪一节。

另外，主对话里也能直接让 agent 读论文（工具 `paper_reader`，支持 open / xray / page / figures / translate / explain_figure / search），例如：
「用 paper_reader 打开 ~/papers/foo.pdf，做一遍 xray，再用中文讲讲 Fig. 2」。

## 在哪用

- 左侧边栏出现「文献阅读助手」图标 → 点开是阅读页；
- 空态支持：拖入 PDF、选择文件、粘贴本机绝对路径、最近打开列表；
- 打开后可翻页、看缩略图、划词、点图、生成 X-ray。

## 常规操作

| 操作 | 效果 |
|---|---|
| 选中文字 | 浮动条：翻译 / 解释 / 讨论 / 复制 |
| 点图上的虚线框 | 切到「图解」并解释这张图 |
| 双击英文词 | 把该词加入讨论上下文 |
| 顶部「X 全文速览」 | 生成/读取缓存的 Paper X-ray |
| `←` `→` / `Esc` | 翻页 / 清空选中 |

## 配置（`cordis.patch.yml` 里本插件的 `config`）

全部可选，默认值即可用：

```yaml
- id: dsh-paper-reader
  name: 'dsh-paper-reader'
  config:
    cacheDir: ~/.dsh/paper-reader   # 解析缓存与页图缓存
    maxUploadMB: 150                # 上传 PDF 大小上限
    pageImageWidth: 1400            # 页图渲染宽度（px）
    figureImageWidth: 1600          # 图裁剪宽度（px）
    maxXrayChars: 90000             # 送进模型做 X-ray 的正文上限（超长自动分块压缩）
    translateTarget: zh-CN
    maxRecent: 30
    provider: ''                    # 留空 = 跟随 DSH 默认模型
    model: ''                       # 留空 = 跟随 DSH 默认模型
    reasoningEffort: ''             # X-ray 用的推理档位，留空 = 模型默认（质量优先）
    translateEffort: 'off'          # 划词翻译：off 最快（实测 0.7s/句）
    explainEffort: 'low'            # 图解/段落解释
    chatEffort: 'low'               # 术语讨论
    maxOutputTokens: 0              # 0 = 按模型上限自动
```

实测（deepseek-flash，24 页 Genome Biology 论文）：解析 0.5s、单页渲染 0.14s、划词翻译 ~0.7s、
点图解释 ~14s（视觉读图）、术语讨论 ~5s、X-ray 首次生成 ~18-45s / 命中缓存 0.01s。

## 依赖

- macOS 上已安装的 `python3` + **PyMuPDF**（`python3 -c "import fitz"` 能跑）。
- 如果没有 PyMuPDF，`/health` 会明确报告引擎缺失原因。

## 排错

- 阅读页空白/报错：看插件页里的错误条，或访问 `http://127.0.0.1:<端口>/paper-reader/health` 检查引擎和模型。
- X-ray 生成失败：多为模型返回的 JSON 不完整，点重试；超长论文会自动先分块压缩。
- 图解释只有图注没有图像：当前默认模型不支持图片输入，插件会自动降级为「图注 + 页面上下文」讲解并在结果里说明。
- 缓存位置：`~/.dsh/paper-reader/`（删掉即可全量重建）。
