# Pi Durable × LayerFS · 从一次请求的中途另开对话

> **Status:** Research; informative and not a product contract.

用户只说一次「优化预读窗口」。Agent 读到 1 MiB，先改成 4 MiB，后来又改成 8 MiB。这个实验从 4 分别试 2 和 6。原会话保留 8，两个新会话都拿到截至 4 的对话和文件，可以立即接收新要求。

只在实验目录中创建合成项目，唯一可操作的文件是 `/config.ts`。默认使用 Pi 的脚本模型，无需密钥。Pi Durable 真实执行工具并把任务和历史写入 SQLite，LayerFS 真实保存文件、提交、差异和分支。未接入 Connect，不运行 Bash，不读写用户的开发项目。

## 一分钟体验

在仓库根目录运行。需要 Node.js 24.12 或更新版本、npm、能构建当前仓库的 Rust 工具链和本地文件系统。用本机的 Cargo 编译 Node 绑定，无需安装全局 LayerFS CLI。

~~~sh
cd experiments/pi-durable
npm ci --ignore-scripts
npm run build:native
npm run demo
npm start -- shell
~~~

若此工作区已有依赖和原生绑定，直接从 `npm run demo` 开始。切换 LayerFS 源码版本后请重新构建。构建输出在本目录的 `.build/`，不会替换产品包的原生库。构建命令沿用仓库的 ARM64 配置，请在没有自定义 Rust 编译参数或交叉编译目标的环境下运行。

演示会切回原对话。进入 shell 后，逐行输入以下命令。

~~~text
branches
timeline
preview 2
diff 2
switch trial-6
history
switch original
fork 2 trial-10
chat 10
branches
exit
~~~

- 在原对话看到 `#2` 从 1 改到 4，`#3` 从 4 改到 8。每个位置还显示 Pi 条目编号、工具任务号和文件版本前缀。
- 复制 `#2` 的版本前缀，在 shell 中运行 `trace 前缀`。它只查当前可见路径，并区分创建版本和引用版本的记录。
- 切到 `trial-6` 后，`history` 应保留读 1、改 4、新要求和改 6，排除后来写 8 的调用和结果。它是模型消息的可读摘要，省略系统提示和推理内容。
- 退出后用 `npm start -- branches` 重开，应看到原路线为 8，另三条路线为 2、6、10。星号标记当前路线。每条命令都可在 `npm start --` 后单独执行。
- 默认目录 `.state/` 存放会话、文件和进程锁。已有数据时，`init` 和 `demo` 均拒绝覆盖。请保留历史，用另一个空目录做新实验。安装依赖和构建不会重置实验。

## 单次调用与整组调用

下面的命令使用单独的临时目录，目录要在本机受支持的文件系统上。

~~~sh
lab=$(mktemp -d)
npm start -- --home "$lab" init
npm start -- --home "$lab" chat batch 4 8
npm start -- --home "$lab" timeline
npm start -- --home "$lab" preview 1
npm start -- --home "$lab" fork 2 complete
npm start -- --home "$lab" chat 6
~~~

| 离线请求 | 模型回复安排 | 能否在 4 处带着对话另开 |
| --- | --- | --- |
| `chat 4 8` | 先请求改 4，得到结果后才请求改 8 | 可以 |
| `chat batch 4 8` | 在一条模型消息中请求两次编辑，依序执行 | 只能看文件和对话预览。第二个调用的计划已经写进消息，Pi 会为尚未返回的结果补上 `missing_result` |
| `chat read` | 读取当前配置 | 完成后可以，沿用原版本 |
| `chat write 4` | 写入整个示例配置 | 完成后可以。值相同时跳过写入，保留这次调用的记录 |

离线数字命令把输入原样放入用户消息。因此 `chat 4 8` 分叉后仍能读到用户提过 8。要验证后续计划也不可见，请用 `demo`。它的原始用户消息不含数值。编号从 #0 开始，只在当前可见路径内使用。切换后先查看 `timeline`。

### 可选的真实模型

在另一个空目录运行 `npm start -- --home "$lab" init --model "$MODEL_ID"`，其中 `MODEL_ID` 必须是当前 Pi 版本注册的 OpenAI 模型 ID。模型选择随实验目录保存。以环境变量配置 `OPENAI_API_KEY` 后，用 `npm start -- --home "$lab" chat "请先读取配置，再把预读窗口调到 4 MiB"` 交互。此模式会将提示、可见历史和工具数据发送给 OpenAI，可能产生费用。不要输入敏感内容。真实模型自行决定工具调用，编号和分批情况可能与演示不同。自动测试不连接远程服务。

## 设计与恢复边界

1. [项目适配器](src/project.ts) 从仓库的 [Node SDK](../../api/node/README.md) 加载专属原生绑定。创建实验专用的 `lab/window` 和 `original` 分支。读操作指定不可变版本，编辑和写入带版本条件。校验回执中的父版本、文件根和分支，差异使用 [commit.diff](../../docs/architecture/api/sdk/commit.md#commitdiff)。
2. [工具日志](src/journal.ts) 在 Pi 的会话文档中记录当前可写对话和未决操作，用可回溯的对话文档保存分支标识和文件版本。模型工具只接受固定配置的数值。调用前保存意图，调用后保存回执，再与 Pi 的工具任务、调用编号和结果配对。重复调用编号、遗漏结果或未完成的外部写入会阻止后续写入。
3. [请求管理](src/agent.ts) 在同一 Pi 事务里登记请求和运行状态。关闭自动压缩、模型重试和工具重放。原请求正常结束、无剩余工作且文件核对通过后，才允许从完整工具组或回答结束点继续。分叉恢复可见对话，不复制正在运行的任务。
4. [分叉和状态](src/machine.ts) 先记目标名，从选中版本所在的来源分支调用一次 [branch.fork](../../docs/architecture/api/sdk/branch.md#branchfork)，核对新分支，再通过 Pi 的 `fork` 与 `init` 一起建立子对话和独立写入绑定。两次提交之间有中断窗口。一个实验目录同一时间只能有一个 CLI 进程，`owner.lock` 用 SQLite 独占事务持有进程锁，不保存应用记录。不要从其他程序直接修改实验 Store。
5. 重开时先运行 `status`。有未完成的请求或分叉时，整个实验目录暂停写入。只读查看记录、文件版本和差异，不自动重发、不猜测操作成功、不删除已有分支。此版本没有人工解除隔离的命令，请保留目录供检查并使用新目录继续实验。

本实验面向短会话，时间线按页读取并在内存中生成可见列表。仅覆盖单文件和单写入者。没有验证多进程并发编辑、远程服务状态恢复、机器掉电或跨主机迁移。LayerFS SQLite Store 使用 Normal，Pi Durable 是另一套 Agent 运行库。LayerFS Durable 执行状态为 `NOT_RUN — disabled by owner until explicit reauthorization`。

## 验证

已经构建本地绑定后，在本目录使用 GNU timeout 运行。npm 的 pretest 先进行 TypeScript 静态检查。这里只运行 Node 测试。

~~~sh
timeout -k 3s 90s npm test
~~~

[测试](test/rewind.test.ts) 使用全新临时目录，覆盖原路保留、同一位置两次分叉、继承历史再分叉、工具组中途拒绝、重复编号、无效参数、进程互斥和外部写入偏移。[中断用例](test/crash.ts) 在文件已写、回执已保存、文件分支已建立三个位置分别退出子进程，随后重开检查未决记录和写入限制。不会清除实验分支。
