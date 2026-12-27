# @ifangdar/felo-cli-v2

只用 **Felo Pro 訂閱點數** 的命令列工具。它只呼叫 Felo 的 `/v2` API，**不會**呼叫扣平台餘額（platform balance）的 `/api/v1/*`、`/v1/beta/*`。

[![CI](https://github.com/tboydar/felo-cli-v2/actions/workflows/ci.yml/badge.svg)](https://github.com/tboydar/felo-cli-v2/actions/workflows/ci.yml)
[![Node.js >= 18.17](https://img.shields.io/badge/node-%3E%3D18.17-339933?logo=node.js&logoColor=white)](#安裝)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

- 指令：`felo-v2`
- 不依賴任何第三方套件，Node.js 18.17 以上
- 會扣點的操作，執行前一定先說明並詢問
- 同一台電腦上所有 `felo-v2` 共用排隊機制，避免一次送出大量請求

## 安裝

```bash
npm i -g @ifangdar/felo-cli-v2
felo-v2 doctor   # 檢查金鑰（不扣點）
```

## 設定金鑰

到 [Felo API Keys](https://openapi.felo.ai/console/api-keys) 建立金鑰，再用下面任一種方式設定（依優先順序）：

1. 指令後面加 `--api-key <金鑰>`
2. 環境變數 `export FELO_API_KEY=<金鑰>`
3. 在 `~/.env` 加一行 `FELO_API_KEY=<金鑰>`

`felo-v2 doctor` 會顯示目前用的是哪一個來源、遮罩後的金鑰，以及金鑰是否有效。

> **金鑰安全**：這個工具只讀 `FELO_API_KEY`（不讀 `FELO_KEY` 或其他名稱）。**不要把金鑰貼進 GitHub issue、PR、聊天室、截圖或任何 commit**；若不慎外洩，請立刻到 [Felo API Keys](https://openapi.felo.ai/console/api-keys) 撤銷並重新產生。也盡量避免把金鑰放在 `--api-key`（可能留在 shell 歷史或行程列表），優先使用環境變數或權限受限的 `~/.env`。回報安全性問題請見 [SECURITY.md](SECURITY.md)。

## 指令與扣點規則

整理自 Felo 官方文件（2026-12-16 查證）。規則可能變動，以 [官方說明](https://openapi.felo.ai/docs/faq/billing-and-credits.md) 為準；也可以隨時執行 `felo-v2 credits` 查看。

| 指令 | API | 扣點 |
|---|---|---|
| `search <問題>` | `POST /v2/chat` | 限時免費（官方標示） |
| `fetch <網址>` | `POST /v2/web/extract` | 限時免費（官方標示） |
| `youtube <網址或ID>` | `GET /v2/youtube/subtitling` | 限時免費（官方標示） |
| `mindmap <主題>` | `POST /v2/mindmap` | 不扣點（官方標示） |
| `x user-info / user-search / user-tweets / search / replies` | `POST /v2/x/*` | 需要 PRO 訂閱；**每筆結果 1 點**，0 筆不扣；帳戶至少要有 10 點 |
| `ppt create <需求>` | `POST /v2/ppts` | 會扣點，**官方未公布固定點數** |
| `ppt export <ppt_business_id>` | `POST /v2/ppts/{id}/export` | **每次新匯出 10 點**；已匯出的只重新取得連結，不扣點 |
| `ppt themes / status / result` | `GET /v2/ppt-themes`、`/v2/tasks/{id}/*` | 查詢用途；官方點數規則表沒有列出 |
| `credits` | 不呼叫 API | — |
| `doctor` | `POST /v2/chat`（空白查詢） | 不扣點：伺服器驗證參數時就會拒絕 |

每個指令都可以加 `--help` 看完整選項與扣點說明，例如 `felo-v2 ppt export --help`。

## 範例

```bash
# 搜尋，指定用正體中文回答
felo-v2 search "台北今天天氣如何" --lang zh-TW

# 擷取網頁主要內文成 Markdown
felo-v2 fetch https://example.com/article --readability

# YouTube 字幕（含時間戳）
felo-v2 youtube "https://www.youtube.com/watch?v=dQw4w9WgXcQ" --lang en --with-time

# 心智圖（時間軸版型）
felo-v2 mindmap "生成式 AI 發展史" --layout timeline

# X 搜尋（會扣點；預設最多 10 則 = 最多 10 點）
felo-v2 x search "felo ai" --limit 5 --since 2026-12-01 --yes

# 生成簡報並等它完成，再匯出 PPTX（匯出 10 點）
felo-v2 ppt themes --keyword minimal
felo-v2 ppt create "介紹 Felo 的 5 頁簡報" --theme <主題ID> --wait --yes
felo-v2 ppt export <ppt_business_id> --yes
```

所有指令都支援 `--json`，會輸出 API 回傳的完整 `data`，方便給程式或 AI agent 使用。

## 怎麼避免意外扣點

- **白名單**：程式只允許 `/v2/` 開頭的路徑，並在 URL 正規化之後再檢查一次（擋下 `%2e%2e`、反斜線等繞過手法）；不跟隨 HTTP 重新導向；主機固定為 `openapi.felo.ai`。不合格的請求在送出前就會被擋下，連網路請求都不會發出。
- **先說明再執行**：會扣點的指令（`x *`、`ppt create`、`ppt export`）在終端機會先說明扣點規則並詢問 `[y/N]`；在非互動環境（腳本、AI agent）必須加 `--yes` 才會執行，否則以 exit code 2 結束。
- **X 的扣點上限**：`x search`、`x user-tweets` 沒有指定 `--limit` 時預設最多 10 則（最多 10 點）；`x user-info` 最多扣「帳號數」點；`x user-search`、`x replies` 的 API 沒有筆數上限參數，確認訊息會特別說明。執行後會告訴你這次實際扣了幾點。
- **PPTX 不重複匯出**：`ppt export` 會先查詢匯出狀態。已經匯出完成就只重新取得下載連結，不扣點；正在匯出中就等待，不重複送出；互動確認後送出前會再查一次；狀態不明時不送出。
- **會扣點的建立請求不自動重送**：`ppt create`、`ppt export` 遇到限流或逾時都不會自動重送，並提醒你先確認是否已受理。
- **`--yes` 不接受值**：`--yes false` 這類寫法會被拒絕，不會被當成同意。
- **金鑰遮罩**：所有輸出都會把已知金鑰遮成 `fk-…1234`；空白的 `--api-key` 會直接報錯，不會改用其他金鑰。
- **錯誤訊息講清楚是哪個錢包**：HTTP 402 會明確寫出是「Felo Pro 點數不足」，不是平台餘額。

## 排隊與限流

同一台電腦上所有 `felo-v2` 行程共用一個佇列（`~/.cache/felo-v2/queue`，權限 0700）：

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `FELO_V2_MAX_CONCURRENT` | 2 | 同時最多幾個請求；額滿時會印出「排隊中」並等待 |
| `FELO_V2_MIN_INTERVAL_MS` | 1000 | 兩次請求之間至少間隔幾毫秒 |
| `FELO_V2_QUEUE=off` | — | 關閉排隊 |
| `FELO_V2_TIMEOUT_MS` | 180000 | 單一請求最多等幾毫秒 |

- 被限流（HTTP 429）時，會依 `Retry-After` 自動等待並重試，最多 3 次，等待時會印出提示；要求等待超過 120 秒就不自動重試。
- `ppt create`、`ppt export` 被限流時不自動重送；其他錯誤一律**不會**自動重試，避免重複送出會扣點的請求。
- 按 Ctrl-C 中斷時會先釋放自己持有的名額；行程意外結束留下的名額，會在確認該行程已不存在（或超過 10 分鐘）後自動回收。

## 給 AI agent 使用

- 搭配 `--json` 取得結構化輸出；錯誤訊息會寫到 stderr。
- Exit code：`0` 成功、`1` API 或執行錯誤、`2` 參數錯誤、缺少金鑰，或需要 `--yes` 才能執行。
- 會扣點的指令要由使用者同意後才加 `--yes`。

## 注意

- Felo 官方新的 `feloapi-cli` 在 README 中把 `/v2` 稱為 "retired"，但官方 API 文件仍列出這些 API，並說明它們接受 Felo Pro 點數。這些 API 將來可能停用或改變計費方式；如果停用，這個工具也會跟著無法使用。
- 這不是 Felo 官方工具。

## 開發

需要 Node.js 18.17 以上（CI 以 Node.js 18、20、22 測試）。

```bash
npm ci --ignore-scripts   # 沒有第三方相依；仍用 package-lock.json 確認可重現
npm test                  # node --test test/*.test.js
npm pack --dry-run        # 檢查會放進 npm tarball 的檔案（不會發佈）
```

- 在 Windows 上，POSIX 專屬的測試（`0700` 權限位元、建立 symlink）會依情況自動 skip；Ubuntu CI 會完整執行。
- CI 設定在 `.github/workflows/ci.yml`：push 到 `main` 與 pull request 都會在 Ubuntu 上跑 Node.js 18／20／22 的 `npm ci`、`npm test`、`npm pack --dry-run`。
- 版本變更記錄見 [CHANGELOG.md](CHANGELOG.md)。目前 `package.json` 的版本與 npm 上已發佈的 `0.1.0` 相同；公開發佈新版本需維護者登入 npm 後執行 `npm publish --access public`。

## 授權

MIT（見 [LICENSE](LICENSE)）
