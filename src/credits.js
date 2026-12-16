// 扣點規則，整理自 Felo 官方文件（2026-12-16 查證）：
// https://openapi.felo.ai/docs/faq/billing-and-credits.md
// https://openapi.felo.ai/docs/api-reference/x-search.md
// https://openapi.felo.ai/docs/api-reference/ppt-tasks.md

export const CHECKED_AT = '2026-12-16';
export const BILLING_DOC = 'https://openapi.felo.ai/docs/faq/billing-and-credits.md';

export const COST = {
  search: '限時免費（官方標示），仍有請求頻率限制。',
  fetch: '限時免費（官方標示）。',
  youtube: '限時免費（官方標示）。',
  mindmap: '不扣點（官方標示：mindmap 生成不扣使用者點數）。',
  x: '需要 Felo PRO 訂閱；每筆回傳結果扣 1 點（使用者、推文或回覆），0 筆不扣；帳戶至少要有 10 點才能呼叫。',
  pptQuery: '查詢用途；官方點數規則表沒有列出這幾支查詢 API。',
  pptCreate: '會使用 Pro 點數，但官方未公布每次固定扣多少點。',
  pptExport: '每次「新的」匯出扣 10 點；已經匯出完成的檔案只是重新取得下載連結，不扣點。',
};

export const CREDIT_RULES = [
  { command: 'search', endpoint: 'POST /v2/chat', rule: COST.search },
  { command: 'fetch', endpoint: 'POST /v2/web/extract', rule: COST.fetch },
  { command: 'youtube', endpoint: 'GET /v2/youtube/subtitling', rule: COST.youtube },
  { command: 'mindmap', endpoint: 'POST /v2/mindmap', rule: COST.mindmap },
  { command: 'x user-info | user-search | user-tweets | search | replies', endpoint: 'POST /v2/x/*', rule: COST.x },
  { command: 'ppt create', endpoint: 'POST /v2/ppts', rule: COST.pptCreate },
  { command: 'ppt export', endpoint: 'POST /v2/ppts/{id}/export', rule: COST.pptExport },
  { command: 'ppt themes | status | result', endpoint: 'GET /v2/ppt-themes、/v2/tasks/{id}/*', rule: COST.pptQuery },
];
