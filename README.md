# Edict for Orca

[![CI](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Splendent/edict-orca?include_prereleases)](https://github.com/Splendent/edict-orca/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

在 Orca 的同一個對話裡交代工作、查看分工、回答問題，最後收到驗收結果。Edict 讓多個代理分別負責規劃、審查、實作與驗收。簡單查證可以直接交給翰林。

[快速開始](#快速開始) · [回答問題](#回答問題) · [常用操作](#常用操作) · [角色架構](#角色架構) · [操作參考](docs/operations.md)

## 快速開始

**已安裝？** 直接跳到[啟用對話](#啟用對話)。首次安裝需要 Node.js 20 以上、Git、Orca，以及已登入的 Claude Code、Codex 或 Cursor。

### 安裝

以下指令適用於 macOS 或 POSIX shell。Windows 完整安裝尚未驗收。已有 v1 工作紀錄請先看[版本相容性說明](docs/getting-started.md#從舊版開始使用-v2)。

```sh
git clone --branch v0.4.0-beta.34 https://github.com/Splendent/edict-orca.git
cd edict-orca
node scripts/install-local.mjs --dry-run
```

確認預覽路徑後執行安裝。請保留下載的目錄，指令和技能連結會指向這裡。

```sh
node scripts/install-local.mjs
node bin/edict.mjs --version
```

在 Orca 的 **Settings → Orchestration → Nested worker depth** 將深度設為至少 **3**，讓尚書能透過各部派工給執行者。

### 啟用對話

在要工作的 Orca 對話輸入啟用指令，依提示選擇代理和模型。檢查狀態顯示 `active: true` 後就能交代工作。其他對話維持原設定。

| 使用的代理 | 啟用 | 檢查狀態 | 注意事項 |
| --- | --- | --- | --- |
| Claude Code | `/edict init` | `/edict status` | 載入 Edict 外掛後可在輸入框上方操作看板 |
| Codex | `$edict init` | `$edict status` | 太子的工具限制需[另外設定](docs/coordinator.md)，仍無法攔截內建網路搜尋 |
| Cursor | `/edict init` | `/edict status` | 擔任太子時須[確認對話模式](docs/getting-started.md#cursor-模式確認) |

### 交代工作

直接輸入需求、驗收方式和需要你核准的動作。

```text
修正登入錯誤，更新使用文件，並確認安裝步驟可用。
請列出各項交付物和驗證結果。對外發布前先問我。
```

## 回答問題

**每頁 3 題，任何一題都能先答。** 假設你想先決定 Q4，請單獨送出一行。

```text
A4: 採用甲案
```

- **翻頁**　在對話輸入「上一頁」、「下一頁」或「第 2 頁」。Claude Code 可展開「問題」使用翻頁按鈕，或輸入 `/edict-status 2`。
- **作答**　每則訊息回答一題。答完後清單自動遞補，其他題號不變。已回答的題號、空白答案或同時回答多題都不會生效。
- **追問**　輸入「好」、「繼續」或「為什麼？」會保留待答問題。需要更正時，可請太子撤回本組最後一筆回答。

## 常用操作

| 目的 | Claude Code / Cursor | Codex |
| --- | --- | --- |
| 查看進度、待答問題與分工 | `/edict board` | `$edict board` |
| 調整後續派工的代理與模型 | `/edict config` | `$edict config` |
| [交給另一個對話接手](docs/operations.md#太子交棒) | `/edict handoff` | `$edict handoff` |
| 停用目前對話的 Edict | `/edict off` | `$edict off` |
| 更新共用安裝 | `/edict update` | `$edict update` |

只想暫停一項工作時，直接說「暫停 W-001 的新增派工，列出仍在執行的操作」。暫停及停用都不會自動終止已啟動的代理。

## 角色架構

你只需和原對話的**太子**溝通。太子負責釐清需求和協調進度，太監（relay）定期檢查工作，遇到阻塞時提醒太子。

| 工作 | 負責角色 |
| --- | --- |
| 查資料或處理小修改 | 翰林直接接手，小修改最多涉及 3 個檔案 |
| 擬定方案 | 中書拆分工作，列出交付物與驗收條件 |
| 審查與結案 | 門下審查方案，完成後核對交付證據 |
| 派工與驗收 | 尚書協調六部。以登入修正為例，兵部改程式、禮部更新文件、刑部驗收 |

[完整角色圖與職責](docs/operations.md#角色架構) · [查看下層派工](docs/operations.md#查看下層派工) · [查詢工作耗時](docs/operations.md#查看本機效能紀錄)

## 更新與移除

更新會影響共用安裝的所有對話。先確認進行中的工作可相容，再執行更新並讓目前對話重讀指引。移除前請停用 Edict、確認代理已結束，保留工作資料。[更新條件與移除路徑](docs/operations.md#更新與移除)

## 支援與驗證範圍

[自動測試](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml)涵蓋 Ubuntu、macOS 和 Windows 更新器。各平台的實際派工驗證範圍見[驗證紀錄](docs/operations.md#支援與驗證範圍)。太子的工具限制取決於外掛及執行前檢查是否載入。

## 文件導覽

[首次使用](docs/getting-started.md) · [故障排除](docs/troubleshooting.md) · [完整文件](docs/README.md) · [回報問題](https://github.com/Splendent/edict-orca/issues/new/choose) · [貢獻指南](CONTRIBUTING.md) · [安全政策](SECURITY.md)

本專案將 [cft0808/edict](https://github.com/cft0808/edict) 的三省六部流程改編為 Orca 對話可使用的命令列與手動技能。來源與改編責任見 [NOTICE.md](NOTICE.md)。
