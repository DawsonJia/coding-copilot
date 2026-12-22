# Coding Copilot

对照另一个分支手写代码. 插件在旁边同步显示那边的版本, 并且只提示逻辑上的差异.

典型用法是让 AI 在一个分支上写, 你在自己的分支上照着手写一遍. 插件不关心那边的代码是谁写的, 下文统称 "另一侧".

## 安装

```sh
pnpm install
pnpm run package
code --install-extension coding-copilot-0.1.0.vsix
```

装好后在 VS Code 设置里填 `codingCopilot.model.apiKey`. 更新代码后重新执行后两行, 再执行命令 `Developer: Reload Window`.

## 使用

1. 在 VS Code 打开你自己的目录, 停在你要手写的分支上.
2. 执行命令 `Coding Copilot: Select Branch`, 选择另一侧的本地分支. 最近有 commit 的排在前面.
3. 在资源管理器的 `Branch Changes` 里点开文件开始写. 另一侧新建的文件点开后是空文件, 保存时创建.

另一侧的内容从哪里读, 取决于那个分支有没有被别的 worktree 检出:

| 分支状态 | 读取位置 | 适用场景 |
|---|---|---|
| 在另一个 worktree 中检出 | 那个目录, 还没 commit 的改动也会实时显示 | AI 还在写, 你同时跟着写. 用 `git worktree add ../my-repo-other -b other-branch` 准备 |
| 没有检出 | 分支的最新 commit, 右侧只读 | AI 直接在你的目录里新建分支写完了. 先让它把改动全部 commit, 再切回你的分支 |

检出状态变化时 (例如删除 worktree, 或 worktree 切换到别的分支), 插件会继续跟随同一个分支. 如果当前文件仍有改动, 插件会在原来的栏位切换到新版本, 不移动光标焦点. 右侧已经关掉或换成别的文件时不会重新打开, 再次点开文件即可. 文件不再有差异或停止跟随时, 插件会关闭对应的只读预览. 分支被删除或改名时会自动停止跟随.

这里只列出另一侧相对共同基准改过的文件. 只有你改过的文件不会列出. 插件不会执行合并, 删除分支等 git 写操作.

文件树里的勾表示这个文件已完成. 新文件要保存到磁盘, 另一侧删除的文件也需要你删除, 即使文件内容为空.

| 显示 | 含义 |
|---|---|
| 另一侧绿色 | 另一侧写了, 你还没写 |
| 你这侧红色 | 另一侧改掉或删掉了这些行, 你还没动 |
| 另一侧高亮 | 你写了, 但和另一侧不同 (尚未比对, 或逻辑不等价) |
| 你这侧波浪线 | 逻辑不等价 |
| 你这侧行尾文字 | 比对状态: 比对中, 逻辑一致, 具体差异, 或失败原因 |
| 另一侧边框 | 你的光标对应的位置 |

## 语义比对

停止输入 1.5 秒后, 如果当前文件有需要比对的差异, 插件就把两个版本合并成一份发给模型. 继续输入会立即取消本次比对并清除旧判定. 模型会忽略不影响行为的变量改名, 格式, 注释和 log 差异.

插件通过共同基准识别你删除或改写的代码. 还没写的部分只用作上下文, 不会单独触发请求, 包括你删掉了旧代码但还没写新代码的地方. 如果文件末尾没有相同的行可供对齐, 插件会按已写的非空行数估计进度. 把多行逻辑合写成一行时, 这个估计可能有偏差.

每次比对最多等待 60 秒. 服务短暂过载或断线时, 插件会自动重试两次. 仍然失败, 超时, 或服务要求等待 10 秒以上时, 行尾会显示原因, 状态栏停止转圈. 如果模型漏判了某一处, 其余判定仍然有效, 漏判的那一行会单独提示. 这些情况都可以在 Branch Changes 中点 Refresh 重试.

排查问题时, 打开 VS Code 的 Output 面板并选择 Coding Copilot. 日志记录比对开始, 完成, 取消和失败的时间, 以及去掉 API key 后的服务商报错, 不记录请求头或模型原始响应.

在 VS Code 设置里搜索 `codingCopilot.model`.

| 设置项 | 默认值 |
|---|---|
| `codingCopilot.model.apiKey` | 必填, 不填时只显示 diff, 不做语义比对 |
| `codingCopilot.model.baseUrl` | `https://api.anthropic.com` |
| `codingCopilot.model.name` | `claude-haiku-5-5` |

这些是 machine 级设置, 只能写在用户设置里, 不能写进项目的 `.vscode/settings.json`.

服务商需要兼容 Messages API, 并支持其中的 `output_config` (JSON schema 输出和 effort).

## 开发

`pnpm install`, 然后按 F5. F5 默认不挂调试器, 因为挂上后扩展里的网络请求会一直卡住, 需要断点时见 `.vscode/launch.json` 里的说明.

用 `pnpm typecheck && pnpm test && pnpm build` 检查类型, 测试和打包. 测试会创建 `files` 和 `reftable` 两种引用存储格式的临时仓库, 需要 Git 支持 `git init --ref-format=reftable`. 模型响应由测试模拟, 不需要 API key.
