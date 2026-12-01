# Hush Skip for YouTube (跳過他說話)

Chrome extension (MV3). It fast-forwards or jumps past YouTube segments while an enrolled voice is speaking. Detection runs in the browser using Silero VAD (`onnx-community/silero-vad`, ~2 MB) for speech gating ahead of WavLM speaker embeddings (`transformers.js` / `onnxruntime-web`). It uses WebGPU when available and falls back to WASM, reusing the same ~100 MB `q8` model download with download percentage progress (`Loading model (42%)…`).

## Setup

    npm install          # also copies transformers.js + ORT wasm into vendor/
    npm test             # offline test suite (skipper, content, popup-i18n, runtime, pack)
    npm run test:model   # model smoke check (downloads ~100 MB once)
    npm run pack         # builds dist/hush-skip-v<version>.zip for upload

In Chrome, open `chrome://extensions`, turn on Developer mode, click **Load unpacked**, and pick this folder.

## Use

1. **Enroll:** on a YouTube video, click the icon, then **Mark start** and **Mark end** around a stretch where the person speaks (or use `Alt+Shift+S` / `Alt+Shift+E`). The popup closes when you click the page, but the marks are kept. Without marks, recording starts now and lasts N seconds. **Enroll voices from range** jumps back to the start, plays the range at 1× while recording, and pauses at the end. The recording is split into voices; each one appears with a sample clip, and the one with the most speech is ticked.
   - **Merge into…:** on any voice card, use **Merge into…** to combine multiple enrollments of the same speaker into a single voice.
   - **Skip multiple voices** (off by default): when on, you can tick several voices and any of them triggers skipping.
   - `✕` deletes a voice.
2. **Skip:** on any YouTube tab, click the icon and press **Start skipping**, or press `Alt+Shift+K` to toggle start/stop. When the voice matches, it skips, then listens 1.5s at 1× and decides again.
   - **Skip style:** *Jump ahead* (default, seeks forward a fixed 3–60s step, 10s by default), *Adaptive jump* (`4s → 7s → 10s` scaling on consecutive matches), *Fast-forward 8×*, or *Fast-forward 16×* (plays 1.5s at that speed, muted).
   - **Live settings updates:** changes to **Threshold**, **Skip style**, step, and ticked voices apply immediately while skipping—no **Stop** → **Start** needed.
3. **Shortcuts & HUD:** `Alt+Shift+S` marks start, `Alt+Shift+E` marks end, and `Alt+Shift+K` starts/stops skipping. Actions show a brief on-video HUD toast on the YouTube player.
4. Tune **Threshold** using the live score shown in the popup. See [Tuning](#tuning-sentences-not-skipped).

Enrolled voices and your ticks are saved in the browser and kept across videos and restarts. A running session keeps skipping when you move to the next video in the same tab.

## Tuning: sentences not skipped

Look at the status line while the person talks before you change anything:

- **`listening, score 0.78`** (below your threshold): the voice is just under the cut-off. Lower the threshold.
- **`listening (quiet)`**: Silero VAD / the speech gate did not detect active speech, so WavLM never ran. Raising or lowering the threshold won't help.
- **High scores, but the start of each sentence still plays:** expected. Each check needs 1.5s of audio plus inference time, so roughly the first 1.5–2s of each stretch of speech is always heard. After every fast-forward burst it also plays 1.5s at 1× to check again. Remarks shorter than about 2s often get through at any threshold.

How far to lower it: in tests, windows from the same voice scored 0.83–0.98 and different voices 0.45–0.76. About **0.80** is a sensible floor; below roughly 0.78, other (especially similar-sounding) voices start to trigger skips. Lower it 0.02 at a time—changes take effect immediately during a running session.

A better fix than a lower threshold is to enroll the person again from a different stretch (different mood, mic, or background): either use **Merge into…** on the voice card to combine both enrollments into one voice, or turn on **Skip multiple voices** and tick both.

Silero VAD (`onnx-community/silero-vad`, ~2 MB) runs ahead of WavLM to gate out background music and non-speech noise before speaker comparison.

Limits:
- You must click the icon (or press `Alt+Shift+K` on the active tab) to start on each tab, because Chrome's `tabCapture` requires a user gesture.
- Only one tab at a time.
- The first run downloads the ~100 MB `q8` WavLM model (reused across both WebGPU and WASM) plus ~2 MB Silero VAD from Hugging Face, showing download percentage progress (`Loading model (42%)…`). Both are cached after that.

Debug: while a session runs, open `chrome://extensions`, find this extension, and click **Inspect views: offscreen.html**. Model and audio errors show up in that console.

## 繁體中文說明

### 安裝、測試與打包

    npm install          # 同時將 transformers.js 與 ORT wasm 複製到 vendor/
    npm test             # 執行離線測試套件（skipper、content、popup-i18n、runtime、pack）
    npm run test:model   # 模型檢查（首次執行會下載約 100 MB 模型）
    npm run pack         # 產生可上傳的 dist/hush-skip-v<version>.zip

在 Chrome 開啟 `chrome://extensions`，開啟右上角「開發人員模式」，點選**載入未封裝項目**並選擇此資料夾。

### 使用方式與快捷鍵

1. **錄製聲音：** 在 YouTube 影片頁面上點選擴充功能圖示，於目標人物說話的片段前後按**標記開始**與**標記結束**（或直接按快捷鍵 `Alt+Shift+S`／`Alt+Shift+E`）。點選頁面時彈出視窗會關閉，但標記會保留，影片畫面也會顯示 HUD 提示通知。若未設定標記，會從現在開始錄製指定秒數。點選**從標記範圍錄製**後，影片會跳回起點以 1 倍速播放並錄音，到終點時自動暫停，並切分為多個人聲供試聽與勾選。
   - **合併至…（Merge into…）：** 可在聲音卡片上將同一位講者在不同片段錄製的聲音合併成一個項目。
   - **可跳過多個聲音**（預設關閉）：開啟後可同時勾選多個聲音，任一個符合即會觸發跳過。
2. **開始跳過：** 在任一 YouTube 分頁點選**開始跳過**，或按 `Alt+Shift+K` 快速開始／停止（影片上方會顯示 HUD 提示）。偵測到符合的聲音時會執行跳過，接著以 1 倍速監聽 1.5 秒再重新判斷。
   - **跳過方式：** 提供**直接跳轉**（預設，固定往前跳 3–60 秒，預設 10 秒）、**自適應跳轉（Adaptive jump）**（連續命中時依 `4s → 7s → 10s` 逐步拉長跳轉秒數）、**8 倍速快轉**與**16 倍速快轉**（靜音快轉 1.5 秒）。
   - **設定即時套用：** 調整**靈敏度門檻**、**跳過方式**、**每次跳轉**步長或勾選的聲音時，會立即套用至進行中的工作階段，不需先按**停止**再重新**開始跳過**。
3. **快捷鍵總覽：** `Alt+Shift+S` 標記開始、`Alt+Shift+E` 標記結束、`Alt+Shift+K` 開始／停止跳過；操作時會在影片上顯示簡短的 HUD 提示通知。

### 調整：有些句子沒被跳過

先別急著調門檻，說話時先看彈出視窗的狀態列：

- **「監聽中，分數 0.78」**（低於你設定的門檻）：聲音差一點就達標，調低**靈敏度門檻**就有用。
- **「監聽中（安靜）」**：Silero VAD 語音活動偵測或靜音檢查未偵測到有效語音，WavLM 模型沒有執行。調門檻沒用。
- **分數很高，但每句開頭還是會播出來**：這是設計使然。每次判斷需要 1.5 秒音訊加上推論時間，所以每段發言的前 1.5～2 秒一定會聽到；每次快轉後，也會用 1 倍速播 1.5 秒重新確認。短於約 2 秒的話，不管門檻多少都常常會漏掉。

可以調多低：測試中同一個人的片段分數為 0.83～0.98，不同人為 0.45～0.76。**0.80** 左右是合理下限；低於約 0.78，其他人（尤其聲音相近的）就會開始被誤跳。每次調降 0.02 即可，新門檻會在進行中即時生效，不須重按停止與開始。

比調低門檻更好的做法：從另一段（不同情緒、麥克風或背景）再錄一次同一個人；你可以使用聲音卡片上的**合併至…（Merge into…）**將兩次錄製合併，或勾選**可跳過多個聲音**並把兩個聲音都勾起來。任一個符合就會跳過，門檻就能維持在高一點。

語音偵測說明：目前在 WavLM 之前會先經由 Silero VAD（`onnx-community/silero-vad`，約 2 MB）進行語音活動偵測過濾，減少背景音樂與非語音雜訊的干擾。

### 限制與除錯

- 因為 Chrome 的 `tabCapture` 需要使用者主動操作，每個分頁都必須點選圖示（或在該分頁按下 `Alt+Shift+K`）才能開始。
- 同一時間只能處理一個分頁。
- 首次執行會從 Hugging Face 下載約 100 MB 的 `q8` WavLM 模型（WebGPU 與 WASM 共用同一份模型）及約 2 MB 的 Silero VAD，並顯示下載百分比進度（如 `Loading model (42%)…`），之後即會快取在本地端。
- 除錯方式：執行期間開啟 `chrome://extensions`，找到本擴充功能並點選**檢查檢視：offscreen.html**，模型與音訊錯誤都會顯示在該主控台。
