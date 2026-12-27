# 安全性政策

## 支援版本

| 版本 | 支援安全性更新 |
|---|---|
| 0.1.x | 是 |

## 回報漏洞

**請不要用公開 GitHub issue 回報安全性問題。**

請改用 GitHub 的 [Private vulnerability reporting](https://github.com/tboydar/felo-cli-v2/security/advisories/new)（repo 的 **Security** 分頁 → **Report a vulnerability**）。回報時請盡量包含：

- 受影響的版本、指令與選項；
- 重現步驟或最小示範；
- 影響說明（例如金鑰外洩、終端機注入、扣點保護被繞過）。

請勿在回報中附上真實的 Felo API 金鑰或任何個人資料；需要示範時請使用明顯的假字串，或在測試前先撤銷該金鑰。

## 金鑰與敏感資料

- 本工具只讀取 `--api-key`、環境變數 `FELO_API_KEY` 或 `~/.env` 裡的 `FELO_API_KEY`；不讀 `FELO_KEY` 等其他名稱。
- 不要把真實金鑰貼進 issue、pull request、commit、討論區、聊天室或截圖。若不小心外洩，請立刻到 [Felo API Keys](https://openapi.felo.ai/console/api-keys) 撤銷並重新產生。
- `--api-key` 可能留在 shell 歷史或行程列表，建議改用環境變數或權限受限的 `~/.env`。
- CLI 會遮罩輸出中的已知金鑰，但無法防止其他程式讀取你的環境或家目錄；請妥善保護執行環境。
- 排隊資料夾位於 `~/.cache/felo-v2/queue`，以 `0700` 權限建立，並拒絕使用符號連結或不屬於目前使用者的資料夾。

## 範圍

- 本工具只呼叫 `https://openapi.felo.ai` 的 `/v2/` 路徑，固定主機、不跟隨 HTTP 重新導向；`/api/v1` 與 `/v1/beta` 不在允許範圍。
- 終端機一般輸出會移除控制字元（保留換行與 tab），`--json` 模式則以 `\u` 跳脫 DEL 與 C1 控制字元。
- 本政策涵蓋本 repo 的 CLI 程式碼與測試；Felo 服務本身或第三方 API 的漏洞請向 Felo 官方回報。