# English Oral Tutor

Windows 桌面端一对一英语口语陪练：手动录音发送，LLM英语口语陪练用英文（或双语）回复并朗读，实时双语字幕，右侧给出纠错、更地道的说法、词搭拓展与跟读参考音素，结束时归档成 Markdown。

语音识别、朗读、音素对齐在本机离线运行（ONNX CPU，不需要 Python、CUDA 或 Docker）；转写后的文本发给你配置的 LLM 接口（官方或中转均可，Key 用 Windows DPAPI 加密保存）。

当前版本 **1.0.0**，Windows x64。用法见 [docs/USAGE.md](docs/USAGE.md)。

## 功能

- 手动录音：点「开始录音」→ 说 →「结束并发送」；单次上限默认 90 s 可调（0 = 不限）。
- 识别：qwen3-asr 0.6b（中英混说，长录音自动分块）；Whisper-tiny 做语种纠正。
- 对话：9 个主题 × 3 种模式（主题教学 / 自由对话 / 面试模拟）× 难度 A2–C1；AI 先开口，卡壳时点「不会说」给中文提示。
- 反馈：句子分析、纠错、更地道的说法、发音参考、词搭与表达拓展；教学强度可选（强化 / 平衡 / 轻量）。
- 跟读：16 组最小对立词，先听示范（0.7 倍速，词间 0.7 s）再跟读，本机音素对齐给参考音素；ASR 文本与目标词不一致时只提示「候选」，完全对不上请你重读。
- 语音：英文 Kokoro（54 音色）/ Piper / MeloTTS / Matcha 统一音色 / 本地 HTTP（GPT-SoVITS）/ 系统语音；中文 Theresa / AISHELL3（175 音色）/ Chaowen / Kokoro 中文；可调语速、中英切换停顿、中文柔化。
- API 档位：多档位（官方 / 中转）管理、测试连接、获取模型列表、额外请求参数与请求头。
- 其它：Markdown 归档与最近会话、暗色/亮色主题、性能模式与朗读缓存、离线模型管理。

## 下载与安装

在 **Releases** 下载：

| 资产 | 大小 | 必需 |
|---|---|---|
| `EnglishOralTutor-Setup-<版本>.exe` | 164 MB | 是，安装程序（当前用户安装） |
| `install-models.bat` | 1 KB | 是，把 `models-*.zip` 解压到应用数据目录 |
| `models-qwen3-asr-0.6b-int8.zip` | 806 MiB | 是，语音识别 |
| `models-kokoro-multi-lang-v1_0.zip` | 329 MiB | 是，英文朗读 |
| `models-vits-zh-hf-theresa.zip` | 113 MiB | 是，中文声库 |
| `models-whisper-tiny-lid.zip` | 57 MiB | 建议，语种纠正 |
| `models-phoneme-w2v2-espeak.zip` | 194 MiB | 可选，跟读音素 |
| `models-matcha-icefall-zh-en.zip` | 123 MiB | 可选，中英统一音色（实验） |
| `models-vits-zh-aishell3.zip` | 108 MiB | 可选，中文多说话人 |
| `models-vits-zh-chaowen.zip` | 56 MiB | 可选，中文男声 |
| `models-vits-piper-en_US-lessac-medium.zip` | 64 MiB | 可选，轻量英文 |
| `SHA256SUMS.txt` | 1 KB | 校验用 |

1. 把下载的资产放在同一个文件夹，运行 `EnglishOralTutor-Setup-<版本>.exe` 安装（未签名；SmartScreen 提示时点「更多信息 → 仍要运行」）。
2. 运行 `install-models.bat`：把同目录（及 `zips\`）里所有 `models-*.zip` 解压到 `%APPDATA%\english-oral-tutor\models`，结束后提示必需模型是否齐全。
3. 启动 EnglishOralTutor →「设置 → API 档位」填 Base URL / 模型 / API Key（官方例 `https://api.deepseek.com/v1` + `deepseek-flash`）→ 保存 → 左侧「开始/重开」。

或者克隆源码后用脚本拉取模型并校验：

```powershell
git clone https://github.com/RemagenRe/EnglishOralTutor.git
cd EnglishOralTutor
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set core   # 必需模型
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set all    # 含可选模型
```

下载后可用 `SHA256SUMS.txt` 校验（`Get-FileHash`）。

## 语音切换

「设置 → 英文语音 / 中文语音」：

- 英文朗读引擎：自动（默认，有 Kokoro 用 Kokoro）/ Kokoro / piper / MeloTTS / 统一双语 Matcha / 本地 HTTP（GPT-SoVITS）/ 系统语音。Kokoro 用 sid 切换音色（v1.0 共 54 个：0–53）。
- 中文语音：Theresa（默认女声）/ AISHELL3（sid 0–174 可试听挑选）/ Chaowen（男声）/ Kokoro 中文；可调语速、柔化、中英切换停顿（默认 180 ms）。
- 低配：英文引擎选 piper，性能模式「低配」，线程 1–2。

想让中英用同一个音色整句朗读：用「本地 HTTP 引擎」接本机的 GPT-SoVITS 或 MamboTTS 网关；「模型管理 → 高级：GPU 语音引擎」可以启停 GPT-SoVITS 整合包。见 [docs/USAGE.md](docs/USAGE.md) 第三节。

## 从源码构建（Windows）

要求：Windows 10/11 x64、Node.js 20+、约 2 GB 磁盘（不含模型）。

```powershell
npm ci
npm test          # 60 条单元测试（core / turn / pronunciation）
npm run build     # 编译 src/core 与前端
npm start         # 构建并启动 Electron
npm run dist      # 打包 NSIS 安装包到 release\
```

- `package.json` 的 `build.extraResources` 从 `C:/Program Files/nodejs/node.exe` 复制 Node 运行时（音素 worker 用），Node 装在别处时改这一行。
- 下载 Electron / electron-builder 二进制较慢时，可设 `ELECTRON_MIRROR`、`ELECTRON_BUILDER_BINARIES_MIRROR`。
- 模型默认在 `%APPDATA%\english-oral-tutor\models`，也可放在程序目录旁的 `models\`。
- `--qa-text`、`--qa-tts`、`--qa-phoneme`、`--qa-lang` 验收模式需要已配置的 API 档位与对应模型；音素/识别类还需要 `testdata/speech1.wav`（不入库）。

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

- 录音不上传；识别、朗读、音素对齐、归档在本机完成。
- 只有转写文本（及必要上下文）发给你配置的 LLM 接口。
- API Key 用 Windows DPAPI 加密存在 `%APPDATA%\english-oral-tutor\secrets.bin`，不写入配置、日志、归档。
- 会话归档与配置在 `%APPDATA%\english-oral-tutor\`，卸载不删除。

## 许可与第三方

- 源码许可：见 `LICENSE`。
- 依赖与模型来源、许可：见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 模型权重通过 Release 的模型 zip 分发，各自遵循上游模型卡；`espeak-ng-data`（GPL-3.0）随 Kokoro / Piper / Matcha 模型目录分发。

## 已知限制（1.0.0）

- 发音评估未做人工校准：只给参考音素与示范，不判对错、不计分。
- Matcha 统一音色为实验档；Kokoro v1.1-zh、parakeet、MeloTTS 未随发布提供。
- 中英默认两个人声（英文 Kokoro、中文 Theresa）；同一人声需本机 GPT-SoVITS。
- 仅 Windows 构建，安装包未签名。
