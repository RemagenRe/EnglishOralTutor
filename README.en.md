# English Oral Tutor

A one-on-one AI English speaking tutor for Windows: press to record, release to send; the LLM tutor replies in English (or bilingual) and reads it aloud, with live bilingual captions, corrections, more natural phrasing, collocations and phoneme references in the side panel, and Markdown archives at the end.

Speech recognition, TTS and phoneme alignment run locally (ONNX, CPU). Only the transcribed text is sent to the LLM endpoint you configure (official or relay), and the API key is stored with Windows DPAPI.

Current version **1.0.0** (Windows x64). See [docs/USAGE.md](docs/USAGE.md) (Chinese) for the full guide.

## Features

- Manual recording: Start recording → speak → Stop & send; 90 s limit by default (0 = unlimited).
- Recognition: qwen3-asr 0.6b (Chinese/English/mixed, chunked for long recordings), Whisper-tiny for language correction.
- Conversation: 9 topics × 3 modes (topic lesson / free chat / interview) × levels A2–C1. The tutor speaks first; tap "不会说" for a Chinese hint.
- Feedback: sentence analysis, corrections, better phrasing, pronunciation tips, collocations; teaching intensity (rich / balanced / light).
- Shadowing: 16 minimal pairs, model audio at 0.7× with 0.7 s gaps, local phoneme alignment for reference.
- Voices: English Kokoro (54 voices) / Piper / MeloTTS / Matcha unified voice / local HTTP (GPT-SoVITS) / system speech; Chinese Theresa / AISHELL3 (175 voices) / Chaowen / Kokoro Chinese.
- API profiles: multiple official/relay profiles, connection test, model list, extra body/headers.
- Extras: Markdown archive, recent sessions, dark/light theme, performance mode and TTS cache, offline model manager.

## Download and install

Get these from **Releases**: `EnglishOralTutor-Setup-<version>.exe`, `install-models.bat`, `models-qwen3-asr-0.6b-int8.zip`, `models-kokoro-multi-lang-v1_0.zip`, `models-vits-zh-hf-theresa.zip`, `models-whisper-tiny-lid.zip`, plus optional model zips and `SHA256SUMS.txt`.

1. Put the downloaded files in one folder and run `EnglishOralTutor-Setup-<version>.exe` (unsigned; on the SmartScreen prompt choose "More info → Run anyway").
2. Run `install-models.bat`: it verifies and unzips `models-*.zip` into `%APPDATA%\english-oral-tutor\models`.
3. Start EnglishOralTutor → Settings → API profiles → Base URL / model / API key (e.g. `https://api.deepseek.com/v1` + `deepseek-flash`) → Save → "开始/重开".

Or clone and fetch models with the script:

```powershell
git clone https://github.com/RemagenRe/EnglishOralTutor.git
cd EnglishOralTutor
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set core
```

## Voice switching

Settings → English voice / Chinese voice. English engines: auto (Kokoro if present) / Kokoro / Piper / MeloTTS / Matcha unified / local HTTP (GPT-SoVITS) / system. Chinese voices: Theresa (default) / AISHELL3 / Chaowen / Kokoro Chinese. For a single voice across Chinese and English, point the local HTTP engine at GPT-SoVITS (or a MamboTTS gateway) on 127.0.0.1.

## Build from source (Windows)

Requires Windows 10/11 x64 and Node.js 20+.

```powershell
npm ci
npm test          # 64 unit tests (core / turn / pronunciation)
npm run build
npm start
npm run dist      # NSIS installer into release\
```

Adjust `build.extraResources` in `package.json` if `node.exe` is not at `C:/Program Files/nodejs/node.exe`.

## Data and privacy

- Audio is never uploaded; recognition, TTS, phoneme alignment and archives stay on the machine.
- Only transcribed text (and conversation context) goes to your configured LLM endpoint.
- API keys are encrypted by Windows DPAPI in `%APPDATA%\english-oral-tutor\secrets.bin`.
- Archives and settings live in `%APPDATA%\english-oral-tutor\`; uninstalling keeps them.

## License and third parties

- Source license: MIT (see `LICENSE`).
- Dependencies and model sources/licenses: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Model zips are served from Releases and follow their upstream model cards; `models.manifest.json` lists sizes, SHA-256 and license notes.

## Known limitations (1.0.0)

- Pronunciation assessment is not calibrated yet: reference phonemes and model audio only, no scores or right/wrong.
- Matcha unified voice is experimental; Kokoro v1.1-zh, parakeet and MeloTTS models are not shipped.
- By default English and Chinese use different voices (Kokoro + Theresa); one voice needs a local GPT-SoVITS server.
- Windows only; the installer is unsigned.
