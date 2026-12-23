# 第三方组件与模型来源（THIRD_PARTY_NOTICES）

本仓库自身源码采用 MIT 许可（见 `LICENSE`）。下面列出应用依赖的运行库与通过 Release 单独分发的模型权重的来源和许可线索；**分发前请逐项核对上游模型卡/许可条款**，本文件只是记录，不构成许可结论。

## 1. 应用依赖（随安装包分发）

| 组件 | 版本（package.json） | 许可 | 用途 |
|---|---|---|---|
| Electron | ^43.0.0 | MIT | 桌面壳 |
| React / React DOM | ^19.0.0 | MIT | 界面 |
| Vite | ^7.0.0 | MIT | 前端构建（开发） |
| TypeScript | ^5.8.3 | Apache-2.0 | 编译（开发） |
| electron-builder | ^26.0.12 | MIT | 打包（开发） |
| sherpa-onnx-node | 1.13.4（依赖） | Apache-2.0 | 朗读（TTS worker） |
| sherpa-onnx-node（npm 别名 sherpa-onnx-node2） | 2.0.4 | Apache-2.0 | 识别 / 语种识别 |
| onnxruntime-node | ^1.31.1 | MIT | 音素模型推理 |
| Node.js 运行时 | 本机 node.exe 复制进安装包 | MIT | 音素 worker 子进程 |

安装包内还包含 Electron 的 Chromium 与 Node 运行时（MIT / BSD 等，见 Electron 许可证文件）。

## 2. 模型权重（Release 的模型 zip，不进仓库）

| 目录（zip 名） | 大小（zip） | 来源 | 许可线索 |
|---|---|---|---|
| `qwen3-asr-0.6b-int8`（`models-qwen3-asr-0.6b-int8.zip`） | 806 MiB | sherpa-onnx 模型库的 qwen3-asr 0.6B int8 转换；上游 Qwen3-ASR-0.6B | 上游权重许可以 Qwen 模型卡为准（**分发前核对**） |
| `kokoro-multi-lang-v1_0` | 329 MiB | csukuangfj/kokoro-multi-lang-v1_0（sherpa-onnx 格式）；上游 hexgrad/Kokoro-82M | Apache-2.0；目录内含 espeak-ng-data（GPL-3.0）与 jieba 词典 |
| `vits-zh-hf-theresa` | 113 MiB | sherpa-onnx 中文 VITS 转换（vits-zh-hf-theresa） | 原模型卡许可（**分发前核对**） |
| `vits-zh-aishell3` | 108 MiB | csukuangfj2/vits-zh-aishell3（AISHELL-3 数据训练） | 仓库标注 Apache-2.0 |
| `vits-zh-chaowen` | 56 MiB | csukuangfj2/vits-zh-chaowen | 模型卡标注 CC0 |
| `vits-piper-en_US-lessac-medium` | 64 MiB | rhasspy/piper-voices → en_US/lessac/medium | 见 piper-voices 的 MODEL_CARD；含 espeak-ng-data（GPL-3.0） |
| `matcha-icefall-zh-en` | 123 MiB | 魔搭 dengcunqin/matcha_tts_zh_en_20251010（sherpa-onnx 整理）；vocos-16khz-univ.onnx 来自 k2-fsa/sherpa-onnx releases | 模型卡未标注（**分发前核对**）；含 espeak-ng-data（GPL-3.0） |
| `phoneme-w2v2-espeak` | 194 MiB | onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX（facebook/wav2vec2-lv-60-espeak-cv-ft），`model_q4.onnx`；目录 `manifest.json` 记了 sha256 | Apache-2.0 |
| `whisper-tiny-lid` | 57 MiB | csukuangfj/sherpa-onnx-whisper-tiny；上游 openai/whisper-tiny | MIT |

说明：

- 每个模型 zip 解压后是一个与上表目录同名的文件夹（例如 `qwen3-asr-0.6b-int8\`），放到 `%APPDATA%\english-oral-tutor\models\` 下即可。
- `espeak-ng-data` 是 eSpeak NG 的发音数据（GPL-3.0），Kokoro、Piper、Matcha 三个模型目录各带一份。再分发时请保留其来源与许可说明，或向使用者指明 GPL-3.0 条款。
- 本仓库不包含任何模型权重；模型 zip 只作为 GitHub Release 资产提供。各模型的哈希在 Release 的 `SHA256SUMS.txt` 里。
- 如果你不想承担某些模型的再分发责任，可以只发布允许再分发的 zip，并在 README 写明其余模型的上游下载地址。

## 3. 代码来源说明

`src/core/pronunciation.ts` 里的 `ctcForward` / `ctcContrast` / `contrastMargin` 与 `contentVerdict` 的阈值/状态设计参考了项目内部的开发指导材料（CTC 序列对比公式、内容确认三态）；实现为本仓库自行编写并附带单元测试，不包含指导材料中的其他文件。
