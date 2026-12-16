# 丰饶之海

一座长期使用的私人知识库。macOS 桌面应用沿用设计好的海浪图标，以海蓝导航、清晰的资料列表和安静的阅读页，收纳个人笔记、课程和讲座。

双击 [`启动丰饶之海.command`](启动丰饶之海.command)，或直接打开构建后的 `dist/desktop/丰饶之海.app`。应用可复制到「应用程序」独立运行，不依赖项目目录、Python 或浏览器。当前安装包面向 Apple Silicon，要求 macOS 13 或更新版本。

- 「笔记」统一收录个人、课程和讲座笔记，支持来源筛选、全文搜索、嵌套文件夹和收藏；课程按整门课程归类，展开后阅读各课次，新增课次自动沿用课程所在文件夹；课程、讲座笔记直接读取原文，保留转写、版本切换与返回来源。
- 个人、课程和讲座笔记均可原位编辑、自动保存，支持撤销、重做和历史版本恢复。双击正文或标题开始编辑，`⌘E` 切换阅读与编辑。课程、讲座的手动修订独立保存，来源刷新后仍保留，并可查看或恢复生成稿；个人笔记支持回收站。文件夹可原位新建、双击改名，通过右键、长按或拖拽移动笔记和子文件夹，操作支持撤销；删除文件夹后，其中笔记移回收件箱。旧专题自动迁移，多重归属保留原选项并标为待整理。
- 导航、笔记列表、大纲、课程分类和服务商侧栏可独立收放，拖动边界调整宽度并记住状态；边界支持方向键调整、双击复原。全文搜索展示命中片段与高亮，打开结果后定位正文；`⌘F` 查找当前笔记，右侧大纲支持阅读定位和 Markdown 编辑定位。
- Markdown 与公式在离线状态下排版，支持列表、引用、表格、代码和图片；导入文件默认进入阅读页，可同时选入文中引用的本地图片。支持导出 Markdown，以及包含个人笔记、课程与讲座手动修订、历史版本、文件夹与收藏的备份。
- 保留课程订阅、讲座、拖拽整理、笔记版本、阅读位置、AI 处理和 Obsidian 导出。
- 课次行的「⋯」、右键或触屏长按可手动「标记放假」：显示灰色「放假」并隐藏错误说明，原位可取消，操作后支持撤销。标记按资料库保存在当前设备，重启和课程资料更新后保留；原始材料与处理记录完整保留。
- 默认打开本机知识库；连接课程资料后，继续使用原有的加密资料和账号配置。

构建、数据位置和恢复说明见 [`desktop/README.md`](desktop/README.md)。下面保留 iCourse 课程订阅系统的部署说明。

日常开发双击 [`启动丰饶之海 Dev.command`](启动丰饶之海%20Dev.command)，或运行
`.venv-course/bin/python scripts/dev_desktop.py`。Dev 直接读取项目源码：前端修改后按 `⌘R`，Python 修改后退出再启动，Swift 修改时自动重编译外壳，无需重装。Dev 沿用现有本机资料库。

## iCourse Subscriber V2

自动监控复旦大学 iCourse 智慧教学平台的课程更新，对新课次的录播视频进行**语音转文字 + PPT OCR + AI 摘要**，保存笔记，在本地网页或 GitHub Pages 中阅读。

录播不可用、没有音轨或识别结果为空时，会尝试读取官方转录。仍没有可用文字的课次保留为待补，空白笔记不会算作完成。旧库中标为完成却没有笔记的课次会在处理时重新检查。课件是补充材料，列表读取最多 2 分钟、准备最多 3 分钟、OCR 最多 5 分钟，失败会留下课件提示并继续生成笔记。每节课在独立工作进程中执行，默认最多 45 分钟（可用 `LECTURE_TIMEOUT_SECONDS` 调整）。超时后保留已提交的材料和笔记，继续处理后面的课次。

部署在 GitHub Actions 上，每天定时运行，**零成本、免服务器、全自动**。

> [!NOTE]
> 本项目严禁大规模传播（例如，不准分享到树洞、班级群、大群等地），否则信息办可能随时ban掉该项目。
> 如果该项目对你有用，请点个**star**⭐作为对作者的鼓励，并将项目**单独**分享给你的好朋友。


## 它能做什么？

假设你选了「摸鱼学导论」和「躺平学原理」两门课。在每天设定的时间，iCourse Subscriber 会自动：

1. 登录你的复旦 iCourse 账号（通过 WebVPN）
2. 检查这两门课是否有新的录播视频
3. 如果有：提取音频 → 语音识别 → 提取 PPT 图片 → OCR 转写 → AI 生成课程笔记
4. 将新课次的笔记保存到加密资料库，打开控制台即可查看

笔记支持 Markdown 与 LaTeX 公式排版，使用克制的蓝色、标题层级与细线区分内容；浅色与深色模式均适配。如果老师提到了作业、考试、签到、组队等重要课程事项，会在笔记开头醒目标注。


## 快速部署（5 分钟）

### 第 1 步：Fork 本仓库

点击页面右上角的 **Fork** 按钮，将仓库复制到你的 GitHub 账号下。

### 第 2 步：配置 Secrets

进入你 Fork 后的仓库，点击 **Settings → Secrets and variables → Actions → New repository secret**，逐个添加以下 Secret：

| Secret 名称 | 必填 | 说明 | 示例 |
|---|---|---|---|
| `STUID` | ✅ | 复旦学号 | `22307110000` |
| `UISPSW` | ✅ | UIS 统一身份认证密码 | `your_password` |
| `UIS_TOTP_SECRET` | UIS 要求动态口令时 | 在 UIS 绑定的 Base32 动态口令密钥 | 在 Actions Secret 中填写 |
| `COURSE_IDS` | ✅ | 要监控的课程 ID，多个用英文逗号分隔 | `35472,30251` |
| `DASHSCOPE_API_KEY` | ⬜ | ModelScope 平台 API Key | `ms-xxxxxxxx` |
| `DEEPSEEK_API_KEY` | ⬜ | DeepSeek API Key（推荐） | `sk-xxxxxxxx` |
| `GEMINI_API_KEY` | ⬜ | Gemini API Key | `AIza...` |

> 邮件推送已移除，无需配置发件邮箱或收件邮箱。只有读取旧版加密数据库时，才需保留原有 `SMTP_PASSWORD` 用于旧密钥解密。

> 至少配置一个 LLM API Key（DASHSCOPE、DEEPSEEK 或 GEMINI）。程序按配置顺序自动回退尝试；需要切换模型或添加 OpenAI-compatible 供应商时，可使用下方的本地控制台“模型与 API”页面。

### 第 3 步：获取课程 ID

登录 [iCourse 网页版](https://icourse.fudan.edu.cn)，进入你要监控的课程页面，URL 中的数字就是课程 ID：

![课程id如图所示](docs/courseid.png)

多门课用英文逗号隔开：`35472,30251,40123`

### 第 4 步：获取 API Key

选择一个或多个模型服务商：

| 服务商 | 获取方式 | 免费额度 |
|---|---|---|
| **ModelScope**（`DASHSCOPE_API_KEY`） | [API 密钥管理](https://modelscope.cn/my/myaccesstoken) | 每天 2000 次免费调用，推荐 |
| **DeepSeek**（`DEEPSEEK_API_KEY`） | [DeepSeek Platform](https://platform.deepseek.com/) | 注册赠额度 |
| **Gemini**（`GEMINI_API_KEY`） | [Google AI Studio](https://aistudio.google.com/) | flash模型每日免费额度 |

### 第 5 步：运行

- GitHub Actions 每天计划于北京时间 **00:17 和 12:17** 发起订阅检查，实际开始时间受排队影响。
- 在「运行」页选择 GitHub Actions，点击「更新订阅课程」即可检查云端已保存的订阅。已有检查在运行或排队时，页面显示现有任务。也可从仓库 Actions → **iCourse Check** → Run workflow 发起检查。
- 「自定义运行」仍可单独指定课程或课次。这个入口可能与订阅检查同时处理同一课次。

多门课程按保存的顺序轮转，每门连续处理两节。云端订阅检查每组先安排最多 8 节常规课次，再复查最多 2 节此前缺材料或超时的课次。某一类用尽就继续处理另一类。各类中优先处理上次没轮到的课次，仍按课程轮转。上次的队列只影响新一批的排序，新一批会重新核对订阅和课次状态。某门课的目录暂时读取失败时，可先处理已知的待补课次。

云端「iCourse Check」首次扫描时排除明确尚未上课的课次。每轮从任务启动起计时，满 5 小时后不再领取新课次，当前课次按原有时限收尾。剩余队列随数据库加密保存，发布成功后才在同一次工作流内续跑。续跑会跳过已完成、已取消订阅和仍在冷却的课次。缺少材料或单节超时留待下次检查，已到重试时间的转写或摘要失败在本次队列末尾最多再试一次。

队列清空、连续两轮没有生成笔记、跨日或当日累计达到四轮时停止续跑。定时和手动的「iCourse Check」串行执行，按北京时间共用每日四轮上限。自定义运行和本机任务不受此限制。

「运行」页显示资料库最新笔记时间和同步状态。每次生成笔记都会尝试发布加密进度。如果连续缺材料或失败，在距离上次尝试至少 10 分钟后、下一节处理结束时再次尝试发布。页面按任务显示最近一次发布的本轮生成数、等材料数、待重试数和队列剩余数。等待材料和待重试的课次可能留到后续检查，队列清空不代表所有课次都有笔记。

学期结束、平台课次经最后一次核对且全部笔记生成后，该课程会自动停止每日检查，订阅和资料继续保留。缺笔记、录播延迟、处理失败或仍有未来课次时继续检查；也可在课程行点击「检查一次」。平台目录没有具体校历日期，因此使用保守界限：秋季学期至次年 3 月 1 日、春季至当年 8 月 1 日、暑期至当年 9 月 1 日，统一按北京时间判断；无法识别的学期继续检查。

## 统一控制台（本地与 GitHub Pages）

控制台以 `local_web/static/` 为唯一界面源码，采用深色主题、课程卡片分区和统一导航。
项目统一使用蓝色三角形「原点」图标。本地控制台、桌面应用和 GitHub Pages 共用同一图案，参见 [图标资产说明](assets/branding/README.md)。
本地服务直接提供这套页面；GitHub Pages 从同一源码打包，只切换数据访问方式：

访问 `https://你的用户名.github.io/Fudan_iCourse_Subscriber/`

功能介绍：

- **浏览器端解密**：输入你的凭据，浏览器用 WebCrypto 解密 sql.js 读取 shard 数据库，UIS 凭据仅用于当前浏览器内解密，Token 用于 GitHub API 认证
- **统一浏览和管理**：课程分区、置顶、搜索筛选、摘要版本对比、模型管理、批量重跑、订阅与单次运行
- **入口差异**：Pages 在当前标签页内存中使用凭据和解密资料；本地使用 Python 服务与可选 macOS 钥匙串，另支持 Obsidian 同步和模型连接测试
- **导出 PDF**：通过 GitHub Actions 触发导出工作流，生成格式化课程笔记文件，完成后在“运行”页打开运行记录，从 Artifacts 下载（保留 7 天）；也支持 HTML 和 Markdown

> 开发与验证说明见 [统一控制台说明](docs/frontend-readme.md)。以后界面修改只改 `local_web/static/`，Pages 部署工作流会自动打包该目录。

> 前端页面需要你手动在 GitHub Pages 设置中开启（Settings → Pages → Source → GitHub Actions），然后触发一次 Deploy Frontend workflow 即可部署。

### 按需本地 Web 管理界面

没有常开电脑或 NAS 时，可以继续让 GitHub Actions 定时处理课程，只在需要管理和
查看时启动 localhost 控制台：

```bash
python3.12 -m venv .venv-web
source .venv-web/bin/activate
python -m pip install -r requirements-web.txt
python -m local_web
```

在 macOS Finder 中，也可以直接双击项目根目录的
[`启动 iCourse 本地控制台.command`](./启动%20iCourse%20本地控制台.command)：首次会准备本地
界面依赖，之后会自动打开已经运行的控制台，或启动新的本地服务并打开网页。

控制台默认打开 `http://127.0.0.1:8765`，支持同步并本地解密分片、浏览和搜索笔记、
在独立“运行”页选择本地或 GitHub Actions、调整课程与课次优先级、处理新课次或重写笔记，
新生成的笔记自动载入；订阅队列顺序也可保存为每日任务的优先级。在“模型与 API”中管理供应商、
Base URL、模型列表和回退顺序。还可以按需将已生成的笔记预览后同步到本机
Obsidian Vault；该同步不会要求电脑常开，也不会覆盖检测到手动修改的文件。模型配置保存在非敏感的 Actions Variable
`MODEL_PROVIDERS_JSON` 中，API Key 则只写入对应的 Actions Secret；GitHub 不允许
回显 Secret，因此已保存的 Key 留空即保留，测试连接时必须重新输入。配置只影响
之后生成的笔记；如需改写历史笔记，可在该笔记的摘要页按保存顺序重跑，或在课程
页勾选多个课次、在课程总览勾选多个课程后批量重跑。它只复用已有转录与 PPT OCR
重新生成摘要；每个课次会保留不同模型的最新版本，可在摘要页多选并排对比，当前版本
仍会更新 `summary_model`。

桌面版的课次「盲测对比」支持两种生成位置。已连接 data 分支且配置 GitHub 密钥时，默认在云端使用已同步的转写和课件，每个勾选的模型调用一次，只追加历史版本，保留当前笔记。请等待任务完成后再重试，避免重复计费。
本机模式使用本机钥匙串或临时输入的密钥，无法读取 GitHub 密钥。仅保存在本机的课次和讲座请使用本机模式。

在“模型与 API”中，每个模型可以单独选择思考强度。设置跟随模型 ID，调整调用顺序不会改变它。
选择“服务商默认”时不额外指定强度。不同模型支持的档位不同，遇到参数错误可恢复默认。
OpenAI 直连的输出预算参数自动使用 `max_completion_tokens`，手动指定的参数仍优先。
OpenRouter 使用 `reasoning.effort`，小米 MiMo 使用思考开关并沿用原先的默认关闭设置。
测试首个模型使用当前草稿中的选项，保存后再用于课程、讲座和模型对比。

小米 MiMo 的按量付费 Base URL 为 `https://api.xiaomimimo.com/v1`（见
[官方接入文档](https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call)）。
控制台、模型目录和摘要运行时会自动为该官方域名的根地址补上 `/v1`，也接受粘贴
`/v1/chat/completions` 或 `/v1/models` 的完整地址；已保存的旧配置无需重建。
模型 ID 请从“获取模型”中选择或按控制台提供的 ID 手动填写。Token Plan 需使用
平台提供的专属 OpenAI Base URL 和对应 Key，不与按量付费地址混用。
MiMo 摘要会关闭思考模式，为笔记正文保留输出额度；触及额度时增加额度重试一次。
所有任务（定时、手动、重写、标题、讲座、本机终端）均遵循已保存的供应商及模型顺序。
OpenRouter 只使用已添加的具体模型 ID，不允许自动路由或预设扩大可用模型范围。

macOS 上可选择将 Token、学号和 UIS 密码保存到系统钥匙串；本地资料库持久化为加密文件，
启动时先打开上次资料，并校验加密文件与所记录的云端版本是否相符。旧版镜像仍能离线打开，联网后会重新核对。应用运行期间，如果前端连续两分钟没有检查，桌面后端会自动检查更新。明文数据库在退出时清理。模型接口目前只
支持 OpenAI-compatible `chat/completions`。细粒度 GitHub Token 需为该
Fork 授予 Contents: Read、Actions: Read and write、Secrets: Read and write 和
Variables: Read and write。完整安装、升级与安全说明见
[`docs/local-web-console.md`](docs/local-web-console.md)。
如果使用的是带 `repo` 勾选框的 classic PAT，则 `repo` 已覆盖仓库 Variables 与
Secrets API，不会看到单独的 Variables 权限项。

> [!TIP]
>
> ## V2 更新说明
>
> - 重构了代码架构，清晰的分层化设计。
>
> - 更新了 ASR 系统，引入插件化后端机制，目前支持 SenseVoice（默认）、FireRed 与 Zipformer 三种后端，并新增统一的跨后端后处理流程。
>
> - 引入了 PPT OCR 流水线和清洗机制，通过 PPT 信息引导模型生成更丰富的课程总结。
>
> - 引入新的调度系统，以改善 GitHub Actions 低核数环境下的吞吐与稳定性。
>
> - 更新了数据库结构，从原本的单文件数据库演进为按课程约 10MB 的分片结构，支持前端增量加载与按需读取，降低课程加载开销。
>
> - 新增 GitHub Pages 前端查看器，支持加密数据库浏览、订阅编辑器与 PDF 导出等功能。
>
> - 更新了 LLM 调度逻辑，将原本的单一 provider 调用改为多 provider 列表式自动回退机制。
>
> - 设计了完善的版本过渡机制，V1 可以直接升级为 V2，程序会自动处理所有兼容性问题。


> [!CAUTION]
> **⚠️ 合规使用声明**
>
> 本项目的设计初衷仅为辅助本校学生进行**个人的日常学习与复习**与进行技术交流。程序采用"封闭容器、流式处理、阅后即焚"的架构，默认不保存任何视频文件。任何人在部署和使用本项目时，必须严格遵守《复旦大学智慧教学资源平台使用规范》及相关校纪校规。**严禁使用者利用本程序进行以下违规操作，一切因滥用导致的账号封禁或纪律处分（如通报批评、限制平台权限等），均由使用者自行承担，与本仓库及作者无关：**
>
> * **严禁二次分发与传播**：《规范》第二部分明确指出，平台教学资源属于职务作品，未经许可不得传播。**禁止**将资料库中的课程摘要、转录文本或笔记转发给他人，或发布到任何公共网络平台。
> * **严禁修改代码非法下载视频**：《规范》严禁未经许可对平台资源进行复制和下载。基于此，本项目并不留存视频，**严禁**任何人修改源代码将受版权保护的课程录播违规下载、保存到任何本地或云端存储介质。
> * **严禁解密或泄露数据库**：仓库中的 `icourse.db.enc` 仅用于程序追踪课次进度避免重复计算。**严禁**手动解密该数据库以提取、滥用或公开其中的转录和摘要文本信息。
> * **注意账号环境安全**：本程序会使用你的 UIS 凭证进行云端 WebVPN 自动化登录，有触发异地登录风控的可能。请妥善保管个人 Secret，因使用云端自动化服务导致的账号异常风险由使用者自行评估。
>
> **当你 Fork 并配置 Secret 运行本项目时，即代表你已知晓上述风险，并承诺仅在授权范围内为个人学习目的使用本工具，遵守相关校纪校规。**


---

## 技术说明

> 以下部分是对本项目技术细节和设计的讨论，欢迎感兴趣的技术读者阅读。

### 调度器：CPU 反馈闭环

OCR 和 ASR 是两个 CPU-bound 工作负载，在 4 核 GitHub Actions runner 上需要共享算力。RapidOCR 每处理一页 PPT 图片约需 1 秒，保持单核 100% 占用；sherpa-onnx ASR 使用 4 线程 ONNX 推理，需要多核。ASR 的优先级高于 OCR——转录延迟会导致音频流中断。

动态信号量：标准库 BoundedSemaphore 不支持在运行时调整并发上限。DynamicSemaphore 在线程安全的基础上增加了 `set_target(n)` 方法，允许在运行时调高/调低并发目标。正在执行的 worker 不受影响（自然结束后不再补充），等待中的 worker 在 target 上调时被唤醒。

资源监控：ResourceMonitor 每秒采样 `psutil.cpu_percent()`，执行迟滞判断（hysteresis control）：当 CPU > 95% 且 target 尚未到达下限时递减 OCR 并发；当 CPU < 75% 且 target 尚未到达上限时递增。双阈值（95%/75%）制造了一个 20% 宽的死区（deadband），避免系统在单个阈值附近震荡。这套逻辑本质上是一个 bang-bang 控制器。

```mermaid
flowchart TB
    subgraph Pools["并发池"]
        IP["图片下载池<br>20 workers (IO-bound)"]
        OP["OCR 池<br>8 workers (CPU-bound)"]
        AP["音频下载<br>BoundedSemaphore(2)"]
    end

    subgraph Control["控制层"]
        RM["ResourceMonitor<br>每秒采样 CPU%"]
        DS["DynamicSemaphore<br>当前 target: 1-2"]
    end

    subgraph Signal["ASR 阶段信号"]
        SA["set_asr_active(True/False)"]
    end

    RM -->|CPU > 95% ↓| DS
    RM -->|CPU < 75% ↑| DS
    SA -->|限制上限| DS
    DS -->|门控| OP

    style Control fill:#fff0f0,stroke:#d03030
```

OCR_MAX_TARGET 设为 2 而非 8 的原因是：实际运行数据表明，RapidOCR 在 4 核机器上从未超过 2 个并发 worker——其余核心被 ASR 的 4 线程 ONNX 推理占满。更高的 target 仅导致 ResourceMonitor 频繁调整目标值，对吞吐无贡献。

ASR 阶段通过 `set_asr_active(True/False)` 向调度器主动声明状态。这是一个简单的布尔标志位，不需要细粒度的上下文切换，因为 ASR 和 OCR 是两个完全独立的阶段——ASR 运行时没有 OCR 依赖，反之亦然。

音频下载器使用 `BoundedSemaphore(2)` 限制并发 ffmpeg 数量。2 是理论最小值：当前转录课次需要一路，预取课次需要另一路。在 runner 的网络带宽下，两路 ffmpeg 公平共享带宽，各获得约 10 MB/s，远高于 ASR 消费速率。

### 语音识别：继续使用 SenseVoice

该模块经历了 SenseVoice → FireRed → SenseVoice 的三次选择。FireRed 的转录文本更"干净"（纯中文 + 英文，无跨语种污染），但 SenseVoice 的实时倍率约 25x，FireRed 仅约 6x。在 348 节课的批量场景中，FireRed 的 ASR 总时长为 2h41m，SenseVoice 降至约 37m。当将两种模型的输出分别输入 DeepSeek-V4-Pro 生成摘要时，LLM 的摘要质量差异不显著——LLM 自动忽略了 SenseVoice 混入的日语假名和韩语谚文。

当前后处理仅删除已知的 ASR 控制标记并规范空白，保留日语、韩语、英文口头词和重复内容，避免把真实课堂内容当作噪声误删。

VAD 参数调优：Silero VAD 的默认 `min_silence_duration=0.25s` 在课堂场景中将老师的换气、翻页、停顿都切分为独立片段。每个片段需要一次 ASR decode，且 SenseVoice 在短片段（2-3s）上的语言检测倾向于误判为日语（因为缺乏上下文）。将参数调至 0.8s，并将 `max_speech_duration` 设为 30.0s（匹配 SenseVoice 训练感受野）。片段数量减少约 60%，日语误判率大幅下降。

[2026-09-20 完整 129 分钟录音对照](docs/asr-qwen3-comparison-2026-09-20.md)：Qwen3-ASR-0.6B int8 在本机 CPU 上的耗时约为 SenseVoice 的 8.84 倍，峰值内存约为 4.75 倍，术语有改善也有退化。最终继续使用 SenseVoice，撤回 Qwen 实验接入，仅保留评估记录；现有 ASR 代码、依赖、配置和工作流不变。

### PPT 流水线：计算成本驱动的去重策略

iCourse 录播系统每 20-30 秒截取桌面截图。90 分钟课程产生约 200-300 张图片，其中大量是同一张幻灯片的重复截图。直接 OCR 全部图片将浪费大量计算时间和 LLM prompt token 预算。

去重采用两阶段策略：先以 dHash 感知哈希做粗筛，再以 OCR 文本分类做精筛。dHash 的计算成本约每张几毫秒，而 OCR 约每张 1 秒——因此在 OCR 之前执行。

```mermaid
flowchart LR
    A["PPT 图片"] --> B["dHash 感知哈希<br>每张 ~5ms"]
    B --> C["滑动窗口去重<br>窗口=5, 阈值=2bit"]
    C -->|丢弃 50-80%| D["OCR 识别<br>每张 ~1s"]
    C -->|保留| D
    D --> E["invalid 页面检测<br>特征子串匹配"]
    E -->|噪声屏| F["丢弃"]
    E -->|合法内容| G["UI 噪声清洗<br>停用词按行匹配"]
    G --> H["送入 LLM prompt"]

    style B fill:#e8f5e9
    style D fill:#fff9c4
```

滑动窗口去重有一个关键实现细节：已丢弃的页面不成为锚点。防止级联效应——如果第 1 页与第 3 页相似（第 3 页被丢弃），第 2 页与第 4 页相似但第 1 页与第 4 页无关，我们不希望第 1 页引发第 3 页被丢弃后，第 3 页又作为锚点引发第 4 页被丢弃。

OCR 之后执行 invalid 页面检测：通过特征子串匹配（约 20 条模式，如"请不要关闭设备""cfdfudaneducn""智慧教学资源平台使用规范"）识别教室桌面壁纸和 iCourse 资源平台启动页。归一化去掉所有非字母数字字符以容忍 OCR 轻微变异。

PPT 功能区 UI 噪声清洗：PowerPoint 功能区标签（"文件""开始""插入""设计"……）每次截图都被 OCR 识别，占用了 8-18% 的 LLM prompt token。清洗采用按行精确匹配策略，而非子串匹配——例如"选择"在功能区是按钮，在生物学"自然选择"中是正常文本。功能区标签在截图中独占一行，而同一词汇出现在课程内容中时周围有其他文字。100+ 条停用词在 7 节课 × 5 门课数据中零误删。

### 数据库持久化：三环境兼容的加密 + 内容寻址分片

GitHub Actions 每次在全新容器中运行，无法依赖本地文件系统持久化。解决方案是独立的 `data` 分支，每篇笔记完成时发布加密检查点，运行结束时再发布完整数据，下次运行时拉取解密。

AES-256-CBC + PBKDF2 加密方案需要在三种环境中同时兼容：GitHub Actions shell（openssl CLI）、Python（pycryptodome 库）、浏览器前端（Web Crypto API）。`crypto_box.py` 和 `local_web/static/browser/crypto.js` 保持精确对应——相同的 Salted__ 头部格式、相同的 PBKDF2 迭代次数、相同的 AES-256-CBC 模式。密钥由 `sha256("ICSv2:" + stuid + ":" + uispsw)` 派生。

分片的动机是增量传输。数据库约 20MB，通过 GitHub API 完整拉取会显著增加前端加载时间。按课程分组切割为 ~10MB 的 shard，每个独立加密。前端使用 git blob SHA 作为缓存键存储于 IndexedDB，未变化的 shard 自动跳过网络下载、解密、解压。

并发合并策略：两个 workflow 可能并行执行并同时写入数据库。`merge_db.py` 采用 field-level COALESCE——非空覆盖空、版本号取 MAX、错误字段在成功处理后清零。此策略是 CRDT（Conflict-Free Replicated Data Type）的简化版本，不能解决所有冲突（例如两个 workflow 对同一字段的并发写入），但在实际场景中，同一 lecture 不会被两个 workflow 同时处理，因此冲突概率足够低。

Schema 迁移：新增列时，旧的 shard 与新的 schema 之间存在列数不匹配的兼容性问题。`_migrate_shard_schema()` 在 INSERT 之前对每个 attached shard 执行 PRAGMA table_info 差集检查并通过 ALTER TABLE ADD COLUMN 补齐，将 schema 迁移与 shard 管理解耦。

### 前端：在静态页面中解密远程数据库

Pages 入口由 `python3 scripts/build_frontend.py` 打包到 `dist/frontend/`，与本地控制台共用 `local_web/static/` 下的 HTML、CSS 和交互代码；`frontend/` 仅保留开发跳转入口。Pages 运行时使用 `browser/transport.js`，无需后端服务器。它通过 GitHub raw API 拉取位于 `data` 分支的加密 shard，在浏览器中使用 Web Crypto API 解密，并利用 sql.js（SQLite WebAssembly 编译）在内存中构建数据库。

解密凭证（STUID + UISPSW）通过 PBKDF2 派生密钥，不经过网络传输，在浏览器本地内存中完成解密。

订阅编辑器解决了一个特殊的约束：GitHub Actions Secrets API 只支持写入，不支持读取——无法通过 API 获知当前 COURSE_IDS 的值。页面优先读取当前入口保存的课程 ID 快照，再回退到数据库 `meta` 中的订阅快照；保存时通过 GitHub API 将完整列表加密写入 `COURSE_IDS` Secret。

### 技术方法总结

- **控制理论**：ResourceMonitor 的双阈值迟滞比较器（deadband control），防止在单个阈值附近震荡。
- **排队论**：DynamicSemaphore 的可调整并发池，系统过载时减少服务窗口，负载下降后恢复。不影响正在服务的 worker，只影响等待队列。
- **CRDT 思想**：merge_db.py 的 field-level COALESCE，最终一致的并发合并策略。
- **内容寻址存储**：前端以 git blob SHA 为 shard 缓存键，相同内容产生相同 SHA 的特性直接复用。

### 与 Obsidian 共用本地笔记库

本机默认连接已存在的 `~/Documents/丰饶之海`，可用 `SEA_SHARED_NOTES_DIR` 指定其他目录。文件夹和 Markdown 是正文与位置的主存储，数据库保留检索、来源关联和历史版本。首次连接将现有分类与课程层级落为目录，课次各自成为文件；已迁移的问题索引库按课程身份保留课次归属。Obsidian 无需安装额外插件。

运行 Dev 后，后台每两秒检查外部变化；保存前也先检查一次。外部新建、改名、移动、正文修改与删除会反馈到笔记界面，关闭期间的变动在下次启动时读入。笔记操作菜单提供「在 Obsidian 中打开」，索引顶部显示连接状态。两端同时修改时可原位比较、选择版本或编辑合并；旧草稿仍会保留。AI 新生成稿留在版本选择器中，不会直接替换共享正文。

`sea_id` 属性标识笔记身份；`.sea-folder.json` 保留目录身份，请保留这些标识。`.sea/` 保存连接索引、删除前的文件和写入历史，应与整个仓库一并备份。删除笔记可从应用回收站恢复，同步器依据数据库位置、磁盘目录身份和上次同步记录核对移动。已归档笔记的位置丢失时会恢复归属，超过阈值的根目录迁移会中止。普通 Markdown 链接、Obsidian 双链和 PNG/JPEG/GIF/WebP 附件可在共享阅读页打开；复杂插件语法与嵌入整篇笔记仍以 Obsidian 为准。

可用 `.venv-course/bin/python scripts/connect_shared_notes.py '/你的仓库路径'` 预览本机笔记数量，加入 `--apply` 执行连接；执行前会备份笔记数据库。已连接的库使用 `--sync` 更新笔记和问题索引，使用 `--acceptance` 连续同步两次并核验磁盘、主库与索引。全量备份存放在应用数据目录的 `backups/`。问题索引按来源身份保留历史归类，新增材料根据标题及大纲进入具体问题或待核清单。缺失录音保留正文和来源 ID，归入「11 补录、事务与待核」。连接脚本只解锁已有本机课程缓存，不联网。自动验证使用临时配置与缓存目录、`SEA_DISABLE_KEYCHAIN=1`；需要测试共享时将 `SEA_SHARED_NOTES_DIR` 指向临时仓库。

Obsidian 可使用同一套字体和浅色／夜间护眼配色：运行 `.venv-course/bin/python scripts/install_obsidian_theme.py '/你的仓库路径'`。脚本从丰饶之海当前 CSS 生成并启用 `sea-of-abundance` 片段，统一正文宋体／衬线字体、界面字体、17px 正文字号、1.95 倍行高，以及背景、文字、选中态、链接和 Markdown 颜色；两边的重点文字均以红色、常规字重显示，保留原有 Markdown 语义。工具栏使用海蓝色。已有外观配置与片段会备份，原主题、外观模式和其他片段继续保留；关闭片段即可恢复。连接本地共享库后，丰饶之海运行期间会自动刷新已启用的片段，字体或色板更新后无需重新安装；关闭的片段不会被自动开启。若 Obsidian 已打开且尚未刷新，可在「设置 → 外观 → CSS 代码片段」刷新列表。
