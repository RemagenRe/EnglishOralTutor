# English Oral Tutor

Windows 桌面端的一对一 AI 英语口语陪练：手动录音发送，老师用英文（或双语）回复并朗读，实时双语字幕，右侧给出纠错、更地道的说法、词搭拓展与跟读参考音素，结束时归档成 Markdown。

语音识别、朗读、音素对齐都在本机离线跑（ONNX CPU，不需要 Python、CUDA 或 Docker）；只有转写后的文本会发给你自己配置的 LLM 接口（官方或中转都行，Key 由 Windows DPAPI 加密保存）。除该接口外不联网。

当前版本：**1.0.0**（首个公开版本，Windows x64）。详细使用说明见 [docs/USAGE.md](docs/USAGE.md)。

## 功能

- 手动录音发送：点「开始录音」→ 说 →「结束并发送」，不想要自动触发；单次上限默认 90 s 可调（0 = 不限）。
- 识别：qwen3-asr 0.6b（中英混说），长录音自动分块；Whisper-tiny 做语种识别，纠正英文被听成中文。
- 对话：9 个主题（自由聊天 / 兴趣爱好 / 旅行 / 人文地理 / 职场交流 / 面试模拟 / 科研与技术 / 社会话题 / 日常生活）× 模式（主题教学 / 自由对话 / 面试模拟）× 难度 A2–C1；AI 先开口，卡壳时点「不会说」给中文提示再拉回英语。
- 反馈：句子分析、纠错、更地道的说法、跟读练习、发音参考、词搭与表达拓展；教学强度可选（强化 / 平衡 / 轻量）。
- 跟读：16 组最小对立词，先听示范（0.7 倍速、词间隔 0.7 s）再跟读，本机音素对齐给参考音素（未校准，不给分数）。内容确认与声学诊断分开：只有 ASR 明确听到目标词才进入诊断；词数近似或中文转写只给「候选」提示；完全对不上直接请重读。
- 语音：英文 Kokoro(54 音色) / Piper / MeloTTS / Matcha 统一音色 / 本地 HTTP（GPT-SoVITS）/ 系统语音；中文 Theresa / AISHELL3(175 音色) / Chaowen / Kokoro 中文；可调语速、中英切换停顿、中文柔化。
- API 档位：类 CCSwitch 的多档位管理（官方 / 中转），测试连接、拉取模型列表、额外请求参数与请求头。
- 其它：Markdown 归档与最近会话、暗色/亮色主题、性能模式与朗读缓存、离线模型管理。

## 下载与安装

到本仓库的 **Releases** 下载以下资产（同一个版本号）：

| 资产 | 大小 | 必需 |
|---|---|---|
| `EnglishOralTutor-Setup-<版本>.exe` | 164 MB | 是（安装程序，当前用户安装，桌面生成快捷方式） |
| `install-models.bat` | 1 KB | 是（把模型 zip 解压到应用数据目录） |
| `models-qwen3-asr-0.6b-int8.zip` | 806 MiB | 是（语音识别） |
| `models-kokoro-multi-lang-v1_0.zip` | 329 MiB | 是（英文默认朗读） |
| `models-vits-zh-hf-theresa.zip` | 113 MiB | 是（中文默认声库） |
| `models-whisper-tiny-lid.zip` | 57 MiB | 建议（语种纠错） |
| `models-phoneme-w2v2-espeak.zip` | 194 MiB | 可选（跟读音素参考） |
| `models-matcha-icefall-zh-en.zip` | 123 MiB | 可选（中英统一音色，实验） |
| `models-vits-zh-aishell3.zip` | 108 MiB | 可选（中文多说话人） |
| `models-vits-zh-chaowen.zip` | 56 MiB | 可选（中文男声） |
| `models-vits-piper-en_US-lessac-medium.zip` | 64 MiB | 可选（轻量英文） |
| `SHA256SUMS.txt` | 1 KB | 校验用 |

步骤（3 步）：

1. 把下载的资产放在同一个文件夹，双击 `EnglishOralTutor-Setup-<版本>.exe` 安装（未签名，SmartScreen 提示时点「更多信息 → 仍要运行」）。
2. 双击同目录的 `install-models.bat`：它会把文件夹里所有 `models-*.zip` 解压到 `%APPDATA%\english-oral-tutor\models`（必需 4 个 zip 即可跑起来）。也可以自己把 zip 解压到这个目录。
3. 启动桌面的 EnglishOralTutor，右上「设置 → API 档位」填 Base URL / 模型 / API Key（官方 DeepSeek 例：`https://api.deepseek.com/v1` + `deepseek-flash`；中转填对方给的根地址），保存后回主界面点左侧「开始/重开」。

也可以不手动下载模型，克隆源码后用脚本按 Release 拉取并校验：

```powershell
git clone https://github.com/RemagenRe/EnglishOralTutor.git
cd EnglishOralTutor
# 只装必需模型（qwen3 + kokoro + theresa + whisper）
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set core
# 需要跟读音素/更多中文声库时
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set all
```

镜像 / 网盘地址（可选）会写在 Release 说明里；`SHA256SUMS.txt` 覆盖所有模型 zip 与安装包，下载后建议 `Get-FileHash` 核对。

## 语音切换

打开「设置 → 英文语音 / 中文语音」：

- 英文朗读引擎：自动（默认，有 Kokoro 用 Kokoro）/ Kokoro / piper / MeloTTS / 统一双语 Matcha / 本地 HTTP（GPT-SoVITS）/ 系统语音。Kokoro 音色用 sid 数字切换（v1.0 有 54 个：0–53）。
- 中文语音：Theresa（默认女声）/ AISHELL3（多说话人，sid 0–174 可试听挑）/ Chaowen（男声）/ Kokoro 中文。可调中文语速、中文柔化、中英切换停顿（默认 180 ms）。
- 低配机器：英文引擎选 piper，性能模式选「低配」，朗读线程 1–2。

有 NVIDIA 显卡、想让中英用同一个音色整句朗读：用「本地 HTTP 引擎」接本机的 GPT-SoVITS（或 MamboTTS 兼容网关），只连 127.0.0.1；「模型管理 → 高级：GPU 语音引擎」可以帮启停 GPT-SoVITS 整合包。详细步骤见 [docs/USAGE.md](docs/USAGE.md) 第五节。

## 从源码构建（Windows）

要求：Windows 10/11 x64、Node.js 20+（开发用 24）、约 2 GB 磁盘（不含模型）。

```powershell
npm ci
npm test          # 56 条单元测试：core / turn / pronunciation
npm run build     # 编译 src/core 与前端
npm start         # 起 Electron（先 build）
npm run dist      # 打包 NSIS 安装包到 release\
```

注意：

- `package.json` 的 `build.extraResources` 默认从 `C:/Program Files/nodejs/node.exe` 复制 Node 运行时（音素 worker 用），你的 Node 装在别处就改这一行。
- 打包走网络下载 Electron / electron-builder 二进制时，可设置 `ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR` 指向镜像。
- 模型目录默认在 `%APPDATA%\english-oral-tutor\models`；用 Release 的模型 zip 或上面的脚本安装。也可以把模型放在程序目录旁的 `models\`（`electron/main.cjs` 会找）。
- `--qa-text`、`--qa-tts`、`--qa-phoneme`、`--qa-lang` 等验收模式需要已配置 API 档位和对应模型，其中音素/识别类用例需要把一段样例录音放到 `testdata/speech1.wav`（不进仓库）。

## 目录结构

```
electron\        主进程（IPC、ASR、TTS worker、音素 worker、QA 模式）
src\core\        纯 TS 业务逻辑（回合协议、发音对齐、语种纠偏、归档等）
src\renderer\    React 界面（设置页、反馈面板、发音练习面板、样式）
prompts\         对话与反馈提示词
topics\          主题列表
pronunciation\   跟读词典与最小对立词对
qa\              验收规范与测试用例模板（csv）
tests\           node --test 单元测试
scripts\         install-models.bat / download-models.ps1
docs\            使用说明等
```

## 数据与隐私

- 录音不上传；识别、朗读、音素对齐、归档全部在本机。
- 只有转写后的文本（和必要的对话上下文）会发给配置的 LLM 接口。
- API Key 用 Windows DPAPI 加密保存在 `%APPDATA%\english-oral-tutor\secrets.bin`，不写入配置、日志、归档。
- 会话归档与配置都在 `%APPDATA%\english-oral-tutor\`；卸载不会删除。

## 许可与第三方

- 本项目源码的许可：见 `LICENSE`（尚未最终确定，发布前替换）。
- 应用依赖（Electron、React、sherpa-onnx、onnxruntime-node 等）与各模型权重的来源、许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 模型权重通过 Release 的模型 zip 单独分发，不随仓库提交，各自遵循上游模型卡；espeak-ng 数据（GPL-3.0）随 Kokoro / Piper / Matcha 模型目录一起分发。

## 已知限制（1.0.0）

- 发音评估模型尚未做人工标注校准：只给参考音素与示范，不给对错或分数。
- 统一双语 Matcha 属实验档；Kokoro v1.1-zh、parakeet、MeloTTS 的模型文件不在发布资产里。
- 中英默认是两个不同人声（英文 Kokoro、中文 Theresa）；同一人声需要本机 GPT-SoVITS（见上）。
- 只有 Windows 构建；安装包未做代码签名。
- 高 DPI 与 800×600 小窗做过截图检查，细节仍可能不完美。
