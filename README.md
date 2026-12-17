# Edict for Orca

[![CI](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Splendent/edict-orca/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Splendent/edict-orca?include_prereleases)](https://github.com/Splendent/edict-orca/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

在 Orca 對話裡交代一件工作，Edict 會安排代理擬定方案、分工、驗收，再把結果回報到原對話。你可以隨時查看進度、回答問題或暫停派工。

**[快速開始](#快速開始) · [使用範例](#使用範例) · [常用操作](#常用操作) · [角色架構](#角色架構) · [更新與移除](#更新與移除) · [文件導覽](#文件導覽)**

## 快速開始

**已有 Edict？** 在 Orca 對話輸入 `/edict init`，Codex 使用 `$edict init`。選好代理和模型後，就能在同一個對話交代工作。其他對話預設停用。

> **太子（原對話協調者）的工具權限**
>
> 太子透過 `coordinate` 派工、收信和查進度。查資料交給翰林，規劃交給中書。Claude Code 載入 Edict 外掛後會攔截太子直接讀寫檔案、執行命令和搜尋的要求。
>
> **Codex 需要[另行設定協調工具與執行前檢查](docs/coordinator.md)**。只執行 `$edict init` 不會安裝這兩項設定。即使完成設定，[Codex 的執行前檢查](https://developers.openai.com/codex/hooks/#tool-coverage) 仍無法攔截內建網路搜尋。啟用 Edict 不會自動關閉搜尋。

**首次安裝**需要 Node.js 20 以上、Git、Orca，以及已登入的 Claude Code、Codex 或 Cursor。以下指令適用於 macOS 或 POSIX shell。Windows 完整安裝尚未驗收。

> 已有 v1 工作紀錄的使用者請先閱讀 [v2 使用方式](docs/getting-started.md#從舊版開始使用-v2)。舊資料不會自動轉換。

1. 下載 [已發布版本](https://github.com/Splendent/edict-orca/releases)，檢查原始碼並預覽安裝位置。

   ```sh
   git clone --branch v0.4.0-beta.33 https://github.com/Splendent/edict-orca.git
   cd edict-orca
   node scripts/install-local.mjs --dry-run
   ```

2. 確認安裝位置後建立指令與技能連結。

   ```sh
   node scripts/install-local.mjs
   node bin/edict.mjs --version
   ```

   預期顯示 `edict-orca 0.4.0-beta.33`。請保留安裝目錄，技能連結會指向這裡。

3. 在 Orca 的 **Settings → Orchestration → Nested worker depth** 將代理層數設為至少 **3**。
4. 在工作對話執行 `/edict init`（Codex 用 `$edict init`），依提示選擇代理與模型。
5. 用 `/edict status`（Codex 用 `$edict status`）確認 `active` 為 `true`，再交代工作。

[首次使用指南](docs/getting-started.md) · [找不到技能或無法啟動](docs/troubleshooting.md)

## 使用範例

### 交代工作

```text
修正登入錯誤、更新使用文件，並確認安裝步驟可用。
每項工作分別列出交付物及驗證結果；需要外部發布時先交給我確認。
```

以這項要求為例，中書擬定方案，門下審查。尚書可將登入錯誤交給兵部、文件交給禮部、安裝驗證交給工部。檔案範圍與工作相依關係允許時，各部可以並行。刑部驗收後，尚書彙整結果，門下確認結案。

### 回答問題

待答問題每頁 3 題，預設顯示第 1 頁。對太子說「上一頁」、「下一頁」或「第 2 頁」即可翻頁。Claude Code 可按 `q` 展開「問題」，點選翻頁按鈕，或輸入 `/edict-status 2` 查看第 2 頁。

可以直接回答任何一頁的待答題。即使 Q1 還沒回答，想先答 **Q4 要採用哪個方案？**，請單獨輸入一行。

```text
A4: 採用甲案
```

回答後清單會補入後面的題目，其餘題號不變。已答題號、空白答案或同時回答多題都不會生效。輸入「好」、「繼續」或「為什麼？」會保留待答問題。每次協作（Run）內的題號依序增加，撤回答案後保留原題號。

### 暫停派工

```text
先暫停這項工作的新增派工，列出目前仍在執行及結果未確認的操作。
```

暫停會停止新增派工。已啟動的代理可能仍在執行，請查看回報確認。

## 常用操作

下表在 Orca 對話中使用。Codex 請把 `/edict` 換成 `$edict`。

| 想做什麼 | 對話指令 |
| --- | --- |
| 查看誰在工作、目前等什麼 | `/edict board` |
| 查看啟用狀態和模型設定 | `/edict status` |
| 修改後續派工設定 | `/edict config` |
| 停止新增派工，保留現有工作 | `/edict off` |
| 更新共用安裝 | `/edict update` |

狀態列（`board --brief`）顯示已登記的進度。若要確認交付後檔案是否又被修改，請用完整看板 `edict board`。太監（relay）定期檢查工作，遇到阻塞時提醒原對話。用終端機指令 `edict remind log` 查看檢查紀錄。

### 查看本機效能紀錄

想知道工作花多久、在哪裡等待，可在終端機執行以下指令。請將角括號內的識別碼換成實際值。

```sh
edict perf
edict perf --run <RunID>
```

`0.4.0-beta.31` 可用 `edict perf --run <RunID> --work <工作ID>` 查看單項工作。

先看 `summary` 的整體統計，再看 `works` 的各項工作。重疊時段只計一次。缺少起訖紀錄的耗時顯示為 `null`，不代表零耗時。

<details>
<summary>效能欄位、計算方式與紀錄保存期限</summary>

工作流程命令預設在結束時記錄耗時。常駐 relay 每輪記錄一次，兩輪之間的睡眠時間不計入。設定環境變數 `EDICT_PROFILE=0` 可關閉新啟動程序的紀錄。查詢紀錄不會啟動代理或呼叫 Orca。

`commands` 依命令列出次數、失敗次數、中位數及第 95 百分位數，時間單位為毫秒。Orca 呼叫、狀態檔讀取、JSON 解析、寫入、等待鎖及持鎖時間各自累計。持鎖時間包含部分讀寫，不能把所有欄位相加當作總耗時。`skipped` 表示讀取時略過的損壞紀錄筆數。

指定 Run 時，先看 `summary` 的整體統計與 `works` 的逐項結果。加上 `--work` 可用原工作 ID 篩選。這時 `commands` 只列出包含該工作事件的命令，命令耗時仍涵蓋同輪處理的其他工作。

| 欄位 | 解讀方式 |
| --- | --- |
| `elapsedMs`、`toFirstPlanMs`、`toFirstApprovalMs` | 每項工作建立至核准結案、建立至首次送審、首次送審至首次核可的經過時間。任一端缺失時為 `null` |
| `executorMs`、`phaseMs` | 執行代理派工確認至觀察到結束的時間。依規劃、審案、協調、實作、驗收分列。常駐頭領的存活時間不算入 |
| `waitMs`、`waitByReasonMs` | 合併重疊等待時段。原因分為在佇列中（inQueue）、已保留名額待啟動（slotOffered）、問題登記或重開至回答（answer）、暫停（paused）、訊息待轉送（forward） |
| `waitOutsideExecutorMs` | 等待期間沒有觀察到執行代理在途的時間，可優先檢視。頭領可能仍在處理工作 |
| `unclassifiedMs`、`unmatched` | 已結案工作中未被執行或等待時段涵蓋的時間，以及無法配對的事件數。無法據此推斷空轉或判定原因 |

總時間按時段聯集合計。不同階段和等待原因可以重疊，例如暫停時仍在佇列，不能把分項直接相加。問題只歸入 `--blocks` 指定的工作，同一題影響多項工作時整個 Run 只計一次。未指定工作的暫停與問題只計入 Run。尚未結束的時段不推估耗時。舊紀錄沒有階段時列為 `unknown`，未記錄的事件不會補算。

`counts` 分列執行代理派工（executorStarts）、明確重試（retries）、續辦（continuations）、換手（replacements）、排隊移除（queueDrops），以及方案退回（planReturns）、驗收退回（acceptanceReturns）、結案退回（closureReturns）。續辦和換手可能是正常工作。人工介入可觀察已登記的回答（answers）與撤回答案（reopened），不推測聊天中催促的次數。

`coverage` 顯示事件格式。只有新版為 `current`、只有舊版為 `legacy`、兩者並存為 `mixed`，沒有事件為 `empty`。舊版未收集的次數以 `null` 表示，混合資料中的新增統計只涵蓋有紀錄的部分。格式無法保證所有事件都已保留。

`timeline` 按事件發生時間排列。`at` 是 Unix 時間戳記，單位為毫秒。只有兩端都有紀錄時才會顯示對應的耗時。

| 欄位 | 計時範圍 |
| --- | --- |
| `queueMs` | 訊息被標記為需協調者轉送，到開始轉送 |
| `confirmationMs` | 記下派工或發送要求，到 Edict 確認派工或送達 |
| `observedMs` | 確認派工，到 Edict 觀察到該派工結束。包含等待和同步延遲，無法單獨代表模型推理時間 |

紀錄依 UTC 小時及程序分檔，位於 `EDICT_HOME/performance/`。每次建立新時段目錄時，清理超過 14 天的紀錄，並依約 100 MiB 的容量預算保留近期檔案。Run、工作、派工及訊息識別碼以雜湊值關聯，不保存對話正文、完整命令參數或 Orca 輸出。程序突然中止時可能缺少該輪紀錄。寫入或清理失敗時會發出警告，原本命令繼續執行。

</details>

## 角色架構

```mermaid
flowchart TB
    U[使用者／原對話太子] --> Z[中書令]
    U --> M[侍中]
    U --> S[尚書僕射]
    Z --> ZW[中書舍人：調查與規劃]
    M --> MW[給事中：獨立查證]
    Z -.方案送審.-> M
    M -.核可後交辦.-> S
    S --> H[戶部尚書]
    S --> L[禮部尚書]
    S --> B[兵部尚書]
    S --> X[刑部尚書]
    S --> G[工部尚書]
    S --> R[吏部尚書]
    H --> HW[戶部郎中]
    L --> LW[禮部郎中]
    B --> BW[兵部郎中]
    X --> XW[刑部郎中]
    G --> GW[工部郎中]
    R --> RW[吏部郎中]
```

實線表示管理及派工關係，虛線表示業務交接。三省頭領由原對話平行建立；門下與尚書在收到交接後才處理業務。執行代理不能再建立下層代理。

| 角色 | 頭領／執行職位 | 責任 |
| --- | --- | --- |
| 中書省 | 中書令／中書舍人 | 理解需求、調查、拆分工作、保存正式方案 |
| 門下省 | 侍中／給事中 | 審查方案、退回問題、核對結案證據 |
| 翰林院 | 翰林學士／待詔 | 太子直接交辦的簡單、小或急件：查證、查資料、最多 3 個檔案的小修改，不經方案與審查 |
| 尚書省 | 尚書僕射／左右司郎中 | 協調六部、追蹤相依、彙整結果 |
| 戶部、禮部、兵部 | 各部尚書／郎中 | 資料與成本、文件與規範、工程實作 |
| 刑部、工部、吏部 | 各部尚書／郎中 | 獨立驗收、建置與基礎設施、代理設定與權限 |

必要實作須交付有效成果並結束原生執行，再經驗收及門下結案才進入 Done：程式、素材與會被執行的設定由刑部驗收；研究、方案、文件、commit 與登記決定由門下結案時核對（方案的 acceptanceBy）。暫停關閉新准入；已送出的操作仍需核對。取消須等原生停止或結束證據成立，才可宣稱取消完成。

詳細授權、世代、成果及決策資料見 [角色與資料契約](skills/edict/references/workflow.md)。

<details>
<summary>查看下層派工與 Orca 分頁</summary>

### 查看下層派工

分頁名稱顯示職位、具體子工作、直接上級與成員短碼，例如 `兵部郎中｜W-001 冰霜特效｜←兵部尚書｜a1b2c3d4`。終端已存在但缺少可見版面時，Edict 透過 Orca 顯示該分頁，再返回呼叫者分頁；共用分頁時只命名該代理面板。顯示失敗會另行記錄，不重新派工。

詢問目前狀態時，代理執行 `edict board` 並原樣回覆文字表格：太子列顯示目前等待或待處理的事項，其下逐層列出頭領與在途的執行代理、負責工作、狀態與最後觀測時間，`--all` 連同已結束或已停用的成員一併列出。`/edict status` 或 `$edict status` 輸出含 `hierarchy` 的 JSON，供需要工作樹等完整欄位時使用。未同步狀態須明列未確認，跨工作樹的下屬也會保留在派工關係中。

Orca 側邊欄仍依工作樹分組，Edict 的派工樹由狀態回報呈現。沒有可用終端分頁的代理保留原啟動方式，並標示顯示功能不可用。

</details>

## 進階操作

<details>
<summary>安裝位置、指令路徑與代理層數</summary>

## 安裝與環境

需要 Node.js 20 以上、Git、可用的 Orca，以及使用者已登入的 Claude Code、Codex 或 Cursor。先核對手上的原始碼，再於套件根目錄安裝；以下指令不下載或發布版本：

```sh
node scripts/install-local.mjs --dry-run
node scripts/install-local.mjs
node bin/edict.mjs --version
```

安裝器建立命令與手動技能連結，不啟用對話、不修改代理模型或工作專案。`~/.local/bin` 未在 PATH 時，可用 `node /套件絕對路徑/bin/edict.mjs`；技能也附有 `skills/edict/scripts/edict.mjs` 入口。套件是連結目標，安裝後須保留。

階層需要 Orca 的原生深度至少 3，對應「root → 尚書僕射 → 部尚書 → 郎中」。由使用者在 **Settings → Orchestration → Nested worker depth** 確認。Edict 不自行改 App 設定；深度拒絕時保留操作收據並回報，不另開 Run 或改模型繞過限制。

</details>

<details>
<summary>完整指令、模型設定與對話身分</summary>

## 啟用、設定與對話身分

| 對話命令 | 行為 |
| --- | --- |
| `/edict init` | 問代理／模型、保存設定，啟用目前對話 |
| `/edict status` | 顯示 active、角色設定與協作工作摘要 |
| `/edict board` | 以文字表格顯示太子與各部官員目前狀態及工作項目狀態，不啟用；`--brief` 改為輸出目前 Run 的一行摘要、待回答問題、未完成工作與本終端是否為協調者（`owner`）（JSON），供狀態列使用 |
| `/edict config` | 修改此對話未來派工的角色或職位設定 |
| `/edict off` | 關閉新派工與推進，保留資料，不自動取消現有代理 |
| `/edict update` | 手動更新共用安裝並由本對話重讀指引 |
| `/edict handoff` | 產生交棒檔，把太子職責交給另一個對話；接手對話執行 `/edict handoff accept <交棒檔>` |
| `/edict help` | 顯示說明，不啟用 |
| `/edict-status [session]` | Claude Code 限定：在輸入框上方以一行顯示本對話 Run 的狀態（每 30 秒更新；滑鼠指到或鍵盤 ctrl+x tab 後按 q／o 顯示問題與未完成工作），並印出同樣內容；EDICT_HOME 非預設時在使用者設定 `pluginConfigs["edict@skills-dir"].options.edictHome` 指定 |

Codex 將 `/edict` 換成 `$edict`。安裝、引用範例及一般工作要求均不代表授權 init。`--yes` 只供代理保存使用者已明確選擇的設定，不代表可自選供應商或模型。

CLI 優先沿用代理的原生對話 ID；缺少原生 ID 時，首次 init 回傳 `conversation:UUID`。保留該 ID，後續明確傳 `--session`；不得用專案、終端機或最近一份狀態猜測。壓縮摘要需保留 EDICT_HOME、session、active、模型設定、各 Run 與未完成操作。失去 ID 或上下文時回報，不默默重建。

session、config 與工作資料只接受 v2，不支援 v1 匯入或自動遷移。驗證本實作時使用獨立的新 EDICT_HOME，將同一路徑交給所有下屬；保留原資料及原有工作，不刪除或覆寫它們。既有 v1 對話不能直接套用新版 CLI 繼續工作。

設定完整保留所有角色的 agent／model／effort。`positionOverrides` 可為個別角色的 head 或 executor 保存完整三欄；省略整組就繼承角色設定，null model 明確使用該代理工具預設。不逐欄混用不同供應商設定，不自動降級。

以下變數均須填入本對話的實際值；模型先經使用者指定：

```sh
edict config --session "$EDICT_SESSION_ID"
edict config set bingbu --session "$EDICT_SESSION_ID" --position executor --agent "$SELECTED_AGENT" --model "$SELECTED_MODEL"
edict config set bingbu --session "$EDICT_SESSION_ID" --position executor --inherit
```

同時工作的執行者（實際動手的成員，不含頭領）上限預設 6，適用於共用同一 EDICT_HOME 的所有 Run，可隨時以 `edict limits --executors <N> --session <ID>` 調整，下一次派工即生效。名額已滿的委派會排隊，relay 在名額空出時依優先順序（審查優先）通知頭領以 `edict queue start <佇列ID>` 啟動。

要讓執行中的成員改用新模型，用一個命令安排換手：

```sh
edict team swap zhongshu,shangshu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --agent claude --model "$SELECTED_MODEL" --now
```

它先改各成員所在職位的設定，再請仍在執行的頭領寫交接後結束（`--now` 以 Orca `--interrupt` 打斷目前的回合），relay 在每位成員結束後自動換手並通知太子。`--heads` 代表全部頭領。成員卡住不回應時，經使用者明確同意可改用 `--force`：以 Orca 受控停止結束其派工，Orca 確認停止後立即換手，無法確認時不換。發起者已結束、結果未知的操作由 relay 以 root 身分自動 recover 一次，無法判定時通知太子。

修改設定不更換執行中的代理；續辦沿用原成員設定快照。要讓既有職務改用新設定，或原成員上下文已用盡，由直接上級在原成員結束後執行 `edict team replace <成員ID>`：新成員沿用原職務、scope 與委派範圍，以目前設定啟動，原成員停用，下屬改由新頭領管理。完整 v2 設定可在首次 init 時用 `--import-config` 匯入，已有設定不得再匯入覆寫。

</details>

<details>
<summary>交給另一個對話接手</summary>

## 太子交棒

原對話上下文接近上限，或要改用其他代理協調時，可把太子職責交給同一台機器上的另一個 Orca 對話：

1. 原對話執行 `/edict handoff`，代理以 `edict handoff export --run <RunID>` 產生一次性交棒檔（存於 EDICT_HOME，權限 600）。加 `--to <代理> [--model <模型>]` 時，CLI 以 Orca `agent launch` 在同一專案開啟接手對話並送入 accept 指令，第 2 步自動完成。
2. 開一個尚未協調任何 Run 的新對話，執行 `/edict handoff accept <交棒檔>`。CLI 以 Orca `run-use` 接手並核對身分，原對話之後對此 Run 的命令由 Orca 拒絕（`consumer_fenced`）。
3. 在途 worker 不需重派；之後的提問與 `worker_done` 送到接手對話。

一次只能交出一個未結束的 Run；其他 Run 須已結案或取消，接手後封存為唯讀。已在 macOS、Orca 1.4.251 實測 `run-use` 接手、舊協調者隔離、同一 request ID 去重，以及交棒後 worker 提問與完成回報送達新協調者；Edict 命令層以模擬 Orca 測試。

</details>

<details>
<summary>Cursor 持續啟用</summary>

## Cursor 持續啟用

Cursor 作為目前對話的協調者時，init 帶 `--coordinator cursor`。首次保存為 active=false、pending=cursor-custom-mode；使用者需在原生技能選單選 **Use as Mode**，確認輸入框的模式標記後，代理再以同一 session 執行 `--mode-confirmed`。沒有介面證據或使用者確認時不得宣稱啟用。

當地介面缺少此模式時保持 pending，明列未支援／未驗證；不要要求每則訊息重新附加技能來冒充持續啟用。off 後退出模式標記，尚未退出也仍須遵守停用狀態；再次 init 須重新確認。Cursor 作為 worker 的模型設定與此事分開。

</details>

<details>
<summary>代理內部流程與決策權限</summary>

## 代理內部流程

使用者不必逐次轉交或手動輸入內部命令。代理依 [協調流程](skills/edict/references/active.md)、[角色與資料契約](skills/edict/references/workflow.md)及[派工、訊息與恢復](skills/edict/references/scheduling.md)操作。

| 階段 | 入口與決策者 |
| --- | --- |
| 建立需求與三省 | `run open`（同時在背景啟動 relay）、`work add`，無 work 的 `team ensure` 建立三省平行頭領；修訂需求資源或擴大讀取範圍用 `work amend` |
| 規劃與送審 | 中書 `work plan`（含分工表），再以 `team send` 交給既有門下 |
| 放行與實作 | 門下 `review record` 記 plan-approval；門下以 `team send` 交給既有尚書；尚書建六部頭領，各部 `delegate` |
| 成果與驗收 | implementation executor `work result`；刑部 artifact-acceptance；原生結束後 `sync` |
| 結案與控制 | 門下 closure-confirmation 才能 Done；root `control pause/resume/cancel/restart` |

三省頭領的 scope 都是 `*`。root 建立門下與尚書的空頭領不等於代替中書送審或門下批准；原生 creator 保持 root，正式業務來源仍是中書／門下。所有指定 work 的方案、授權、委派、審查及訊息均帶目前 generation；成果以 operation 綁定原世代。

`team send` 使用成員 ID，`team forward` 使用需 owner 代送的訊息 ID。結果未知用原操作的 `recover` 核對，不另建派工。舊 `dispatch`、`task-create`、`dispatch-ready`、`continue` 入口明確拒絕，不作為免核可替代路徑。

</details>

## 更新與移除

更新只在使用者明確要求時執行，`update` 只取得已發布版本。本方案不設計舊版遷移、跨版本續辦或降版；驗證與使用新架構採全新 v2 狀態，既有資料不自動轉換或清除。

更新器選官方已發布版本，拒絕不符來源、有本機修改、未追蹤檔案或更新鎖的安裝；不用 pull、merge、reset 或自動重試。它仍在共用安裝根目錄切換版本，沒有實作按 Run 保留不可變程式版本的發布機制。後續 CLI 都受影響，其他對話不會自動啟用或重讀。檔案更新完成後，當前代理按 `reload.files` 重讀四份指引及 context，才回報已重讀；不可承諾跨不相容版本的在途相容。

移除前在原對話 off，確認原生工作結束；只移除已核對指向本套件的連結：

- `~/.local/bin/edict`
- `~/.agents/skills/edict`
- `~/.claude/skills/edict`（自訂 CLAUDE_CONFIG_DIR／ORCA_CLAUDE_CONFIG_DIR 時依實際位置）
- `~/.cursor/skills/edict`

保留套件以外的檔案及 EDICT_HOME 內資料。Windows 安裝與移除未完整驗證，不直接套用 POSIX 連結操作。

## 支援與驗證範圍

| 對象 | 可主張的範圍 | 尚未完成的驗證 |
| --- | --- | --- |
| v2 設定與工作政策 | 本機模擬測試涵蓋角色、核可、世代、控制、收據及範圍 | 模擬身分不等於原生身分隔離驗收 |
| macOS、Orca 1.4.249、Codex | 具原生身分的中書送審、門下核可、尚書→部尚書→郎中、刑部驗收、門下結案與限定範圍取消成功 | 有界報告任務；不涵蓋任意開發任務、所有恢復或取消交錯 |
| Claude Code、Codex、Cursor | 可明確設定各角色及職位的代理與模型 | 不宣稱各供應商完整多輪、所有模型及壓縮恢復皆成功 |
| v0.4.0-beta.1 CI | [發布提交的五組 CI 成功](https://github.com/Splendent/edict-orca/actions/runs/41993409294)：macOS／Ubuntu Node 20／24 完整測試與 Windows Node 24 更新器測試 | 不代表 Windows 完整安裝或所有平台原生階層流程已驗收 |

`doctor` 只讀取 help 與執行環境狀態，不派工、不消費信箱。它檢查既有基本介面，不認證完整階層流程、請求去重、Nested worker depth、帳號或特定模型。工作狀態以 Orca 為原生來源；Edict 另保存委派、控制、決策、證據及操作意圖。

政策檢查防止正常代理經 Edict 入口越權，不是同一 OS 帳號的安全沙箱。其他程式仍可能直接修改檔案或呼叫工具；既有 sandbox 及專案授權必須持續生效。commit、merge、push、部署及外部傳送不由流程自動授權。

本專案以 Orca 原生 Run、Task、Dispatch 與對話交涉運作。原版的網頁看板、OpenClaw Gateway、通訊軟體通知與新聞排程不在此套件內。

## 文件導覽

| 需求 | 文件 |
| --- | --- |
| 安裝、首次啟用、聊天設定與更新 | [首次使用指南](docs/getting-started.md) |
| 技能未出現、初始化、深度限制與結果未確認 | [故障排除](docs/troubleshooting.md) |
| 代理協調、角色權限、資料及恢復 | [協調流程](skills/edict/references/active.md)、[工作契約](skills/edict/references/workflow.md)、[派工與恢復](skills/edict/references/scheduling.md) |
| 設計及實測依據 | [階層設計](docs/hierarchical-orchestration-design.md)、[控制語意](docs/research/control-semantics.md)、[原生驗證](docs/verification/native-2026-11-05.json) |
| 開發、回報、授權與維護 | [貢獻指南](CONTRIBUTING.md)、[安全政策](SECURITY.md)、[行為準則](CODE_OF_CONDUCT.md)、[維護指南](docs/maintainers.md)、[來源](NOTICE.md)、[MIT 授權](LICENSE) |

<details>
<summary>開發驗證與專案結構</summary>

## 開發驗證

```sh
npm ci --ignore-scripts
npm test
npm run check
```

測試使用隔離資料及模擬原生介面，不使用供應商憑證。設計與尚未驗收的能力見 [階層協作設計](docs/hierarchical-orchestration-design.md)；設計目標不自動成為本實作的已驗證功能。

## 專案結構

| 路徑 | 內容 |
| --- | --- |
| `bin/`、`scripts/` | CLI 入口與本機安裝器 |
| `src/` | 設定、對話狀態、階層工作流程、原生 Orca 介面與更新器 |
| `skills/edict/` | 手動技能、協調流程及角色資料契約 |
| `test/`、`.github/` | 自動測試、CI、議題／PR 範本及維護設定 |
| `docs/` | 使用指南、設計、研究及實測證據 |

</details>

## 回報與貢獻

一般問題、可重現錯誤與功能提案請使用 [議題範本](https://github.com/Splendent/edict-orca/issues/new/choose)。公開日誌前移除憑證、私有路徑及對話內容；安全漏洞依 [安全政策](SECURITY.md) 處理。提交修改前請讀 [貢獻指南](CONTRIBUTING.md)。

本專案將 [cft0808/edict](https://github.com/cft0808/edict) 的三省六部流程改編為 Orca 對話可使用的命令列與手動技能。來源與改編責任見 [NOTICE.md](NOTICE.md)。
