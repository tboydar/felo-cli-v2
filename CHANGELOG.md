# Changelog

本檔格式依循 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)，版本號採 [Semantic Versioning](https://semver.org/lang/zh-TW/)。

## [Unreleased]

## [0.1.0] - 2026-12-27

首個 GitHub Release。版本號維持 `0.1.0`，與 npm 上已發佈的 `0.1.0`（`gitHead` 為 `487c4fe`）相同；本次沒有變更執行期程式碼或 API。

### Added

- 命令列工具 `felo-v2`（Node.js ESM，零第三方執行期相依）：`search`、`fetch`、`youtube`、`mindmap`、`x user-info / user-search / user-tweets / search / replies`、`ppt create / export / themes / status / result`、`credits`、`doctor`。
- 只呼叫 Felo `/v2` API（扣 Felo Pro 點數）的白名單：固定主機 `openapi.felo.ai`、路徑正規化雙重檢查、不跟隨 HTTP 重新導向，絕不呼叫 `/api/v1` 或 `/v1/beta`。
- 扣點保護：`x *`、`ppt create`、`ppt export` 先說明再詢問；非互動環境需 `--yes`；`ppt export` 先查狀態避免重複扣點；`ppt create`／`ppt export` 不自動重送；僅真正 HTTP 429 依 `Retry-After` 最多重試 3 次（超過 120 秒不自動等待）。
- 金鑰優先序 `--api-key` → 環境變數 `FELO_API_KEY` → `~/.env` 的 `FELO_API_KEY`，輸出遮罩；跨行程排隊（預設同時 2 個、間隔 1000ms）與逾時控制；所有指令支援 `--json`。
- GitHub Actions CI（`.github/workflows/ci.yml`）：Ubuntu 上以 Node.js 18、20、22 執行 `npm ci --ignore-scripts`、`npm test`、`npm pack --dry-run`。
- `package-lock.json`（lockfileVersion 3），讓 `npm ci` 可重現；`SECURITY.md` 與 README 的 CI／Node.js 徽章、金鑰安全提醒、開發指令。

### Security

- 終端機輸出前移除 API 內容中的控制字元（保留換行與 tab），避免來自推文、網頁、字幕的 ESC 序列改寫終端機標題、剪貼簿或畫面（2026-12-16，已含於 npm `0.1.0`）。
- HTML entity 解碼不再把數字控制碼（例如 `&#27;`）解成 ESC（2026-12-16，已含於 npm `0.1.0`）。
- `--json` 輸出補上 DEL 與 C1 控制字元（`\x7f-\x9f`）的 `\u` 跳脫，資料不遺失也不直接輸出控制字元（2026-12-16，已含於 npm `0.1.0`）。

### Fixed

- 測試在 Windows／Node.js 22 的相容性（僅測試程式，不影響套件執行期行為）：
  - `~/.env` 測試改用 `path.join` 建立預期路徑，相容 Windows 反斜線。
  - 逾時測試自行保持事件迴圈存活至 abort，因 `AbortSignal.timeout` 的計時器是 unref，假 fetch 沒有 socket 時事件迴圈會先耗盡。
  - 0700 權限位元與 symlink 測試在 Windows NTFS／未開啟開發者模式時明確 skip，Ubuntu CI 仍完整執行。

[Unreleased]: https://github.com/tboydar/felo-cli-v2/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/tboydar/felo-cli-v2/releases/tag/v0.1.0