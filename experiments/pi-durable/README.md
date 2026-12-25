# Pi Durable × LayerFS · 从一次请求的中途另开对话

> **Status:** Research; informative and not a product contract.

用户只说一次「优化预读窗口」。Agent 读到 1 MiB，先改成 4 MiB，后来又改成 8 MiB。这个实验从 4 分别试 2 和 6。原会话保留 8，两个新会话都拿到截至 4 的对话和文件，可以立即接收新要求。

只在实验目录中创建合成项目，唯一可操作的文件是 `/config.ts`。默认使用 Pi 的脚本模型，无需密钥。Pi Durable 真实执行工具并把任务和历史写入 SQLite，LayerFS 真实保存文件、提交、差异和分支。未接入 Connect，不运行 Bash，不读写用户的开发项目。

两份演示说明分别讲解[对话和文件一起分叉](readgit/first.md)与[进程中断后从哪里继续](readgit/second.md)。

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

## 亲手试一次中断恢复

在本目录完成上述安装和构建后，回到系统终端运行。每次运行都创建一个独立的临时目录，无需先跑 `demo`，不会打开默认的 `.state/`。

~~~sh
npm run crash-demo
~~~

子进程先把 1 改到 4 并完成回答。下一次请求写入 9 后，子进程在保存文件回执前退出。演示进程重开同一目录，显示 Pi 记录的 4、LayerFS 实际的 9、文件差异和可恢复起点。此时没有重新发送写入。若只想检查，输入 `exit`，用屏幕上打印的带 `--home` 的命令再次打开。

在 `>` 后逐行输入。**`recover rescued` 是明确的恢复操作**，它将停止中断的任务，保留原分支为只读，并从上一次完整的对话和文件版本创建新分支 `rescued`。

~~~text
status
recover rescued
history
chat 6
branches
switch original
status
switch rescued
exit
~~~

恢复分支的对话只到 4，继续修改后为 6。原分支仍是 9，可以查看中断记录。每次用新的名字恢复，完成后没有未决操作，再次执行 `recover` 会被拒绝。

| 系统终端命令 | 进程退出的位置 | 恢复后保留什么 |
| --- | --- | --- |
| `npm run crash-demo` 或 `npm run crash-demo -- applied` | 文件已写，Pi 还没有文件回执 | 原分支 9 只读，从前一次回答的 4 继续 |
| `npm run crash-demo -- recorded` | Pi 也记下了 9，尚未收到工具结果 | 同样从 4 继续，保留原文件与回执 |
| `npm run crash-demo -- forked` | 文件分支 `reserved` 已建，Pi 尚未记录分叉回执 | 原分支 4 只读，保留未绑定的 `reserved`，从原选中位置 4 另开 |

逐条命令的预期结果和原因见[第二次提交说明](readgit/second.md)。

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
5. [恢复检查](src/recovery.ts)在调度暂停时核对文件、历史、任务和回执。有未决操作时整个实验暂停普通写入。`recover <新名称>` 只接受能核实来源的离线分叉，或一次独立编辑、写入产生新版本后且工具结果返回前的中断。先在 Pi 记录中保留旧操作、观察到的文件和新分叉意图。对中断的写入，先将工具与生成任务都标记为停止，确认没有其他工作，再运行取消处理并核对结束状态。最后从确认的历史位置另开。原来的文件与对话留在原分支，实验命令不再允许写入该分支。
6. 回执缺失时不会凭同名分支或相同内容认定操作成功。未绑定分支不会被接管。恢复过程再次中断、版本链异常、多工具请求中断或真实模型请求中断时，保持只读，保留目录供检查。实验没有提供跨两个存储的原子提交或通用的任务续跑。

本实验面向短会话，时间线按页读取并在内存中生成可见列表。仅覆盖单文件和单写入者。没有验证多进程并发编辑、远程服务状态恢复、机器掉电或跨主机迁移。LayerFS SQLite Store 使用 Normal，Pi Durable 是另一套 Agent 运行库。LayerFS Durable 执行状态为 `NOT_RUN — disabled by owner until explicit reauthorization`。

## 验证

已经构建本地绑定后，在本目录使用 GNU timeout 运行。npm 的 pretest 先进行 TypeScript 静态检查。这里只运行 Node 测试。

~~~sh
timeout -k 3s 90s npm test
~~~

[测试](test/rewind.test.ts) 使用全新临时目录，覆盖原路保留、同一位置两次分叉、继承历史再分叉、工具组中途拒绝、重复编号、无效参数、进程互斥和外部写入偏移。[中断用例](test/crash.ts) 在文件已写、回执已保存、文件分支已建立三个位置分别退出子进程，随后重开检查未决记录和写入限制。交互演示测试还检查恢复后的历史、原分支只读、同值的外部改写和恢复再次中断。不会清除实验分支。
