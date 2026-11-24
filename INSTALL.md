# 安装 / 分享说明（给接收方）

这是 DeepSeek Harness（DSH）客户端插件「文献阅读助手 / Paper Reader」。
在 DSH 0.2.1-rc.5 桌面版实测通过；Web 版（`dsh web`）同样可用。

## 0. 前置条件

- DeepSeek Harness（桌面版或 Web 版）
- `python3` + **PyMuPDF**（PDF 解析引擎）：
  ```bash
  python3 -m pip install pymupdf
  python3 -c "import fitz; print(fitz.__doc__)"   # 能打印版本即可
  ```
  Windows 上插件会自动探测 `python`（没有 python3 也可以）。
- 不需要 Node 依赖、不需要编译；插件自带一个 Python 子进程脚本。

## 1. 安装（二选一）

### 方式 A：让 DSH 里的 AI 安装（最简单，推荐）

1. 把 `dsh-paper-reader/` 整个目录解压到任意位置，记下**绝对路径**，例如
   `/Users/you/plugins/dsh-paper-reader`。
2. 在 DSH 里新开一个会话，发给 AI：
   > 用 plugin_manager 的 install_bundle 安装这个本地插件：/Users/you/plugins/dsh-paper-reader
3. 出现批准提示时批准一次（`install_bundle` 需要 full-access 批准）。
4. **刷新页面**（macOS `Cmd+R`，Windows `Ctrl+R`），左侧栏出现「文献阅读」图标即成功。

### 方式 B：命令行（仅当你能运行 dsh CLI，且不是正在运行的 desktop profile）

```bash
dsh plugin --profile <你的profile名> add /绝对路径/dsh-paper-reader
```

> 桌面版正在运行时，CLI 不允许修改 `desktop` profile，请用方式 A。

## 2. 打开与使用

左侧栏（图标条）里的「书本 + 放大镜」图标 → 中间区域变成阅读器。
空态：拖入 PDF / 选择文件 / 粘贴绝对路径 / 最近打开。

- 选中英文 → 浮动条：翻译 / 解释 / 讨论 / 复制
- 图上虚线框 → 点一下解释这张图
- 顶部「X-ray 速览」→ 全文速览
- `←/→` 翻页，`Esc` 清空选中
- 主对话里也可以直接说：「用 paper_reader 打开 /path/x.pdf 做 X-ray」

## 3. 检查装没装好

- 设置 → 插件 里能看到「文献阅读助手」；
- 浏览器访问 `http://127.0.0.1:<DSH端口>/paper-reader/health`，应返回
  `{"ok":true,"engine":{"pymupdf":true,...},"model":{"available":true,...}}`。

## 4. 卸载

- 让 AI 执行 `plugin_manager` 的 `remove_bundle`，target 填 `dsh-paper-reader`；
- 或在 设置 → 插件 里卸载/禁用。

## 5. 数据与缓存

- 解析缓存、页图、X-ray 缓存：`~/.dsh/paper-reader/`（可随时删除重建）
- 不给任何外部服务上传文件；PDF 只在本机解析，模型调用走你自己 DSH 配置的模型。
