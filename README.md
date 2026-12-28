# Edict for Orca

[![CI](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Splendent/edict-orca?include_prereleases)](https://github.com/Splendent/edict-orca/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

在 Orca 的同一個對話裡交代工作、查看分工、回答問題，最後收到驗收結果。Edict 讓多個代理分別負責規劃、審查、實作與驗收。簡單查證可以直接交給翰林。

[快速開始](#快速開始) · [回答問題](#回答問題) · [常用操作](#常用操作) · [角色架構](#角色架構) · [程式架構](#程式架構) · [操作參考](docs/operations.md)

## 快速開始

**已安裝？** 直接跳到[啟用對話](#啟用對話)。首次安裝需要 Node.js 20 以上、Git、Orca，以及已登入的 Claude Code、Codex 或 Cursor。

### 安裝

以下指令適用於 macOS 或 POSIX shell。Windows 完整安裝尚未驗收。已有 v1 工作紀錄請先看[版本相容性說明](docs/getting-started.md#從舊版開始使用-v2)。

```sh
git clone --branch v0.4.0-beta.50 https://github.com/Splendent/edict-orca.git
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

**每頁 3 題。看板會標出等待太子回覆、需開審查頁處理的題目，以及可直接回答的題號。** 回答 Q4 時可以換行補充，整段一起送出。

```text
A4: 決定：採用甲案
1. 保留原本的按鈕。
2. 補測窄螢幕。
```

- **翻頁**　在對話輸入「上一頁」、「下一頁」或「第 2 頁」。Claude Code 可展開「問題」使用翻頁按鈕，或輸入 `/edict-status 2`。
- **作答**　每則訊息回答一題。答完後清單自動遞補，其他題號不變。已回答的題號、空白答案或同時回答多題都不會生效。
- **追問**　輸入「好」、「繼續」或「為什麼？」會保留待答問題。一般單項題可以直接追問，例如「A4: 我想了解差異」。無選項題要把自由文字記為決定，可用「A4: 決定：保留現況」。夾帶追問的選項仍保留討論。需要更正時，可請太子撤回本組最後一筆回答。

### 在瀏覽器回覆

1. 在太子看板展開問題，開啟清單下方的網址。每題都有獨立網址。題號排成一列，空間不足時用左右箭頭捲動。沒有看板時，可在原對話的終端機執行 `edict remind web --run <RunID> --session <ID>` 取得連結。
2. 點題號切換議題，移入查看完整題名與狀態。橘色代表待決定、灰色代表等太子、紫色代表待撤回確認，圓點旁是該題未讀數。查看現況、建議與影響，長文可按「展開全文」。附件和附時間的對話紀錄可分別展開。
3. 在底部輸入文字，按「回覆」或 Ctrl／⌘ + Enter 繼續討論。點選或手打「乙」效果相同。「回覆」會送出文字並保留題目。多項一般題只在要定案的項目按「這項記為決定」，其他文字保留為討論。跨頁送出前可預覽每一項的處理方式。「決定選乙」會列出題名、選項和影響，確認後才記錄決定。研究讀完不代表採用。按「要求撤回」請太子撤題。決定與撤回須確認，等待通知重試時不用重送。

題目已失效時，按「要求撤回」，可填理由再送出。整題會改列「待太子處理」。太子撤題後，重新整理就會移除該題。若太子保留題目，頁面會顯示原因。撤回要求不會取消工作或授權 Git 提交。

連結由常駐 relay 提供，只能在本機使用。持有連結即可查看並回答這次工作的問題，請勿轉傳。relay 重啟後請重開最新連結。草稿存在原瀏覽器。相同連結下改題後可用「取回舊稿」找回上一版未送出的回覆文字，決定仍需重新選擇。重啟前可複製備份。

## 結案與 Git 提交

門下核准後，原工作即顯示已完成。Edict 只追蹤這次交付的專案變更。已授權提交的檔案會另開工部工作。尚未決定的檔案會列入待答問題，選甲交工部 commit，選乙保留在本機。採用研究建議不會自動提交研究報告。

在完整看板查原工作可看到待答題號、工部工作編號或提交版本。提交不包含合併、推送或發布。詳見[工作契約](skills/edict/references/workflow.md#成果刑部驗收與門下結案)。

## 待太子核對的訊息

啟用 Edict 並開啟 Run 後，Claude 外掛會在送出一般文字時收件。Codex 需先[設定並核准收件事件](docs/coordinator.md#codex)。太子交給翰林的無工作編號訊息也會在送達時列入核對。

看板的「待核對」由太子處理，不需要你逐則回答。想核對遺漏時，可以直接說「列出待核對訊息和各自對應的工作」。[收件範圍與資料保存](docs/operations.md#待核對訊息)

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

```mermaid
flowchart TB
    T[太子] --> A[翰林] --> AA[待詔]
    T --> Z[中書] --> ZZ[中書舍人]
    T --> M[門下] --> MM[給事中]
    T --> S[尚書] --> SS[左右司郎中]
    S --> D[六部尚書] --> DD[各部郎中]
    Z -.送審.-> M
    M -.核可後交辦.-> S
```

實線表示派工關係，虛線表示方案交接。三省頭領可以同時建立，尚書收到核可的方案後才派工。

| 工作 | 負責角色 |
| --- | --- |
| 查資料或處理小修改 | 翰林直接接手，小修改最多涉及 3 個檔案 |
| 擬定方案 | 中書拆分工作，列出交付物與驗收條件 |
| 審查與結案 | 門下審查方案，完成後核對交付證據 |
| 派工與驗收 | 尚書協調六部。以登入修正為例，兵部改程式、禮部更新文件、刑部驗收 |

[完整角色圖與職責](docs/operations.md#角色架構) · [查看下層派工](docs/operations.md#查看下層派工) · [查詢工作耗時](docs/operations.md#查看本機效能紀錄)

## 程式架構

```mermaid
flowchart LR
    A[Claude 外掛或 Codex MCP] --> B[協調工具]
    B --> C[Edict CLI]
    C --> D[工作流程]
    D <--> E[(本機工作紀錄)]
    D --> F[Orca 原生介面]
    F --> G[代理終端]
    R[太監 relay] --> D
    C --> H[看板]
```

## 專案結構

| 要查什麼 | 程式入口 |
| --- | --- |
| 對話怎麼呼叫 Edict | [Claude 外掛](skills/edict/hooks/register.tsx)、[Codex 入口](scripts/codex-coordinator.mjs)、[太子權限](src/coordinator.mjs) |
| 工作怎麼建立、審查與結案 | [命令列](src/cli.mjs)、[工作流程](src/workflow.mjs)、[對話身分](src/session.mjs) |
| 代理怎麼啟動與回報 | [Orca 原生介面](src/native.mjs)、[訊息轉送與提醒](src/relay.mjs) |
| 狀態怎麼顯示 | [看板](src/board.mjs) |
| 如何開發與驗證 | [角色與操作規範](skills/edict/)、[測試](test/)、[自動驗證](.github/workflows/)、[設計文件](docs/) |

## 更新與移除

更新會影響共用安裝的所有對話。先確認進行中的工作可相容，再執行更新並讓目前對話重讀指引。移除前請停用 Edict、確認代理已結束，保留工作資料。[更新條件與移除路徑](docs/operations.md#更新與移除)

## 支援與驗證範圍

[自動測試](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml)涵蓋 Ubuntu、macOS 和 Windows 更新器。各平台的實際派工驗證範圍見[驗證紀錄](docs/operations.md#支援與驗證範圍)。太子的工具限制取決於外掛及執行前檢查是否載入。

## 文件導覽

[首次使用](docs/getting-started.md) · [故障排除](docs/troubleshooting.md) · [完整文件](docs/README.md) · [回報問題](https://github.com/Splendent/edict-orca/issues/new/choose) · [貢獻指南](CONTRIBUTING.md) · [安全政策](SECURITY.md)

本專案將 [cft0808/edict](https://github.com/cft0808/edict) 的三省六部流程改編為 Orca 對話可使用的命令列與手動技能。來源與改編責任見 [NOTICE.md](NOTICE.md)。
