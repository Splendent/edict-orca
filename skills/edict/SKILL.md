---
name: edict
description: 手動管理目前 Orca 對話的 Edict 模式。只有使用者明確呼叫 init、status、board、config、off、update、handoff、help 時使用；安裝或一般工作需求不代表啟用。
disable-model-invocation: true
---

# Edict 對話命令

使用者指定透過 Edict 辦理時，先核對對話、專案和授權。太子只讀取 Edict 指引與協調紀錄，專案檔案與程式由團隊查證。即使是初始化前的準備，也不先自行讀取專案或執行程式。

這是手動入口。使用者明確 init、選擇代理／模型並完成啟用後，才在目前對話依 Edict 協作；一般問答直接回答。Claude Code／Cursor 使用 `/edict init`，Codex 使用 `$edict init`。不安裝 hook，不自行啟用其他對話；唯一的背景程序是 Edict 自行啟動的 relay（見 references/scheduling.md），代理不另開其他輪詢或常駐指令。

## 對話身分與資料

優先使用代理的原生對話 ID，例如 CODEX_THREAD_ID 或 Claude 原生技能提供的對話 ID。缺少時首次 init 可回傳 `conversation:UUID`。後續每次 CLI 明確帶同一 `--session`，並保留同一 EDICT_HOME；不以工作目錄、專案或終端機冒充對話，不掃描最近狀態猜選。經 `handoff accept` 接手的對話沿用交棒檔的 session ID，之後每次 CLI 都明確帶它。壓縮摘要保留 active、session、EDICT_HOME、設定、Run 與未完成操作；遺失時回報，不重建。

只接受 v2 session、config 與工作資料，不匯入 v1，不自動遷移或刪除原資料。使用獨立新 EDICT_HOME 驗證這份實作；需將同一路徑交給所有下屬。原有 v1 工作保留在原環境，不切換其在途 CLI。

可用已安裝的 `edict`，或 [隨技能 CLI](scripts/edict.mjs)：`node <技能絕對路徑>/scripts/edict.mjs <子命令> --session <ID>`。用工具的結構化 argv 或正確引用，不將含反引號、`$()` 的任務拼進 shell。

## 使用者命令

太子完成 init 或 handoff accept 後，若具備 `mcp__edict__coordinate`，先用 `{"action":"guide","target":"active"}` 讀協調流程。Codex 每次另填 `session`，值取自啟用或交棒結果。後續以此工具操作 Edict，不直接用命令、讀寫檔案或搜尋。只有使用者明確要求停用時才能執行 off。下屬仍依各自角色使用 CLI。

| 命令 | 行為 |
| --- | --- |
| init | 互動確認設定後啟用此對話；再次啟用沿用原 ID 與資料。設定含 Codex 時，於使用者層 Codex 設定（CODEX_HOME/config.toml）寫入 `check_for_update_on_startup = false`，避免無人值守的代理停在啟動更新選單；relay 啟動時也會檢查 |
| status | 查看開關、角色與協作工作摘要，不啟用 |
| board | 以文字表格顯示太子目前等待或待處理的事項、各部官員的任務與狀態、工作項目狀態；把輸出原樣回覆使用者，不啟用 |
| config | 調整本對話角色／職位設定，僅影響新派工 |
| off | 停止新派工與推進，保留資料及在途回報，不自動取消程序 |
| update | 手動更新共用安裝，核對資料格式，再由本對話重讀 |
| handoff | 把目前對話的太子職責交給另一個對話；接手對話執行 `handoff accept <交棒檔>` |
| help | 顯示說明，不啟用 |

明確呼叫入口卻未給子命令時顯示 help。已啟用後的一般工作要求照協調流程處理，不要求每次重打命令；引用範例不構成授權。

Claude Code 會把這個技能資料夾當成外掛 `edict@skills-dir` 自動載入（因為安裝時連結到 `~/.claude/skills/edict`），提供兩件事，Codex 與 Cursor 沒有：

- Edict 方框：本對話是協調 Run 的太子時（Orca 確認本終端是 Run 的協調者），在輸入框上方顯示；頭領或只是執行過帶太子 session 指令的其他對話不顯示。每 30 秒更新：有待使用者回答時寫「等你回答」，否則寫太子目前在等什麼，最後是未完成工作數；內容取自 `edict board --brief`。滑鼠指到「等你回答」顯示完整問題，指到「未完成 N」列出未完成的工作；鍵盤以 ctrl+x tab 移到這一行後，Enter 或 q（問題）、o（未完成工作）固定展開，再按一次收起；ctrl+x ctrl+a 收合整行。對話使用的 Edict session 取自本對話執行的 edict 指令的 `--session`；交棒或 resume 後 Claude 對話 ID 與 Edict session 不同也能對上。`/edict-status [session]` 立即更新並印出同一行、待回答的完整問題與未完成的工作，帶 session 時改看該 session。
- 本對話的 Run 在使用者休息模式時，使用者送出任何訊息都會由外掛先執行 `remind back`，並要求太子在回覆第一行寫「已解除休息模式，太監恢復提醒」；Orca 的喚醒訊息不算。休息期間照常處理內部喚醒、協作及修正。內部喚醒或空信箱若不需要使用者處理且尚無成果，處理後直接結束該輪，不輸出進度、已查收或等待訊息。例行進度、收到派工、內部審核與重複狀態都不向使用者發訊息。只在有可交付成果、確實缺少使用者決定或發生無法自行處理的阻礙時通知一次。
- 待答問題由太子逐題執行 `remind ask` 登記，等回答的工作用 `--blocks` 指定。text 只寫一行問題。必傳 spec.brief。先核對使用者原話及已做的決定，已有答案就依授權處理。方案未定可提前用 kind=clarification 釐清需求、discussion 討論方向。background 說明目標、範圍、已知結果和缺口，proposal 寫當前想法及影響，附證據。質疑先查證回覆，修改意見修訂原題並說明差異及理由，不把設計丟回給使用者。已釐清就撤題。report 呈報研究，proposal 確認單一方案內容，question 比較可行方案；認可研究或方案、撤題和沉默均不授權實作。未答繼續原授權內工作。先登記使用者已明確交辦的工作，再提出獨立的討論。審奏前已收件且明確指定單檔修正的指令可用原話和 directPart 核對。引述、否定、假設、有條件或範圍不明時不得使用。討論與釐清題及問號結尾的普通回答記為討論，收到 discussion=true 用 remind reply 回覆。接手時檢查 remind list 的 unusedGrants，核對原授權後接續工作。其餘審奏後新增 results 以外的寫入，先用 kind=authorization 和 execution={title,requirement,writes,acceptance} 列出確切工作與範圍，網頁明確授權後 work add 沿用這四欄並帶 authorization=Q題號，提交另議。一般題預設省略 options，只有存在實質取捨才列 2 至 10 個選項，每筆含 label 與 effect，不湊甲乙。要審閱的檔案用 --file 或 spec.items[].files 登記。改題用 remind reply 傳 spec.title 與完整 spec.brief，補附件傳該項完整 spec.files。若已有明確決定使整題失效，先用 remind withdraw 撤題並用 remind list 確認移除，再告知不用回答。先登記所有已知問題。有審查頁時，聊天只寫進度、題號和要決定的事，不重貼報告、選項、檔案路徑或整頁清單。使用者要求全文或無法開啟時，才用 remind list 讀取並列出指定內容。使用者說上一頁、下一頁或指定頁碼時按要求翻頁，不記作回答。每則訊息可回答任一頁的一題，例如 A4: 甲。只有使用者原話符合「A題號: 非空答案」且只回答一題時（答案可換行，須保留所有補充內容），才執行 edict remind answer --user-quote <完整原話>（可用小寫 a 或全形冒號）。不可代填題號或改寫原話。Claude Code 外掛已附 [edict] 記錄成功訊息時不重送。一般聊天和反問保留待答問題。使用者明確撤題或題目前提已失效時，執行 remind withdraw --id Q題號 --reason 原因，成功後才告知已撤題。不可代替使用者決定或撤掉仍需授權的問題。需要撤回本組最後一筆回答時執行 edict remind reopen，保留原題號。每答一題就推進該題的工作。

沒有啟用 Edict 的對話只在使用者送出訊息時查一次 status，不輪詢。EDICT_HOME 不是預設值時，在 `~/.claude/settings.json` 設 `"pluginConfigs": { "edict@skills-dir": { "options": { "edictHome": "<EDICT_HOME>" } } }`。

## 初始化與模型

使用者已指定專案時，首次 init 帶 `--project <專案絕對路徑>`。啟動 Run 前核對回傳的 project。若尚未開工且路徑有誤，沿用設定執行 `init --yes --session <ID> --project <專案絕對路徑>`，省略 agent、model、effort。已有其他專案在執行時，保留原對話設定。

1. 已有 session 先讀 status，保存的 v2 設定有效且使用者未要求改動時，用同一 ID `init --yes --session <ID>` 沿用。
2. 首次問：「各角色先共用哪種代理（Claude／Codex／Cursor）？模型使用工具預設，或指定哪個模型 ID？」等待明確回答，不自選供應商、模型或推理強度。
3. 按回答保存：`init --yes --session <ID> --agent <已選代理> [--model <已選模型>] [--effort <已選強度>]`。缺原生 ID 時首次省略 session，保留 CLI 回傳值。不要在代理非互動 shell 等待 TTY 問答。
4. 保存後讀 `context --session <ID>`，只在 active=true 時讀 [協調流程](references/active.md)；回報目前對話已啟用及設定摘要。

執行中的成員不會因設定改變而換模型；使用者要求換代理或模型時，root 用 `team swap <成員或角色>[,...]|--heads --agent <已選代理> --model <已選模型> [--now]` 一次完成設定與換手安排，relay 在各成員結束後自動換手（見工作契約的成員換手段落）。逐角色設定使用 `config set <role>`；職位設定加 `--position head|executor`，移除整組覆寫用 `--position <職位> --inherit`。職位覆寫未設定即繼承角色整組，null model 表示該代理工具預設。換供應商不保留原模型，改模型清除舊 effort；不因繁忙而自動降級。首次不必逐一詢問職位覆寫；有需求才詢問缺少值。完整 v2 設定匯入僅限首次 init，已有資料不得重複匯入覆寫。

## Cursor 模式

目前協調者是 Cursor 時，init 必須帶 `--coordinator cursor`。首次保存為 active=false、pending=cursor-custom-mode。請使用者在原生技能選單選 **Use as Mode**，確認輸入框模式標記；只有使用者明確確認或取得介面證據後，才沿用原 ID 執行 `init --yes --session <ID> --coordinator cursor --mode-confirmed`。

當地介面沒有這個模式時保持 pending 並回報限制，不用每則附加技能冒充持續啟用。off 後請使用者退出模式標記；即使尚未退出，仍遵守停用狀態，不自動 init。再次啟用重新確認；Cursor 作為 worker 不需這項協調者設定。

## 執行與控制

啟用後讀 [協調流程](references/active.md)；需要角色責任與 JSON 時讀 [工作契約](references/workflow.md)，派工／訊息／控制／結果未知時讀 [執行與恢復](references/scheduling.md)。三省由 root 建立平行空頭領，業務仍由中書送審、門下核可、尚書及六部執行。不要用舊 dispatch、task-create、dispatch-ready 或 continue；CLI 明確拒絕這些入口。

原生深度至少 3；不足時說明 **Settings → Orchestration → Nested worker depth**，由使用者確認，不改 App 設定檔。不要因拒絕、沉默或喚醒延後換 Run、重送派工或重設世代。pause／resume／cancel 依原對話明確要求與具體對象執行；resume 不清除取消，off 也不取消程序。

「結果未知不重送」只適用會送出派工或訊息的命令（launch、team send、team replace 等）。`sync`、`work show`、`stalls`（不加 `--unstick`）等核對與查詢命令可重複執行：命令沒有回傳結果、程序已結束或被中斷時，直接重新執行同一命令，不要停下等待已結束的程序。

## 交棒

使用者明確要求交棒時才執行，用途是原對話上下文接近上限或要改用其他代理協調。

1. 原對話先處理完已收到的喚醒訊息，再執行 `handoff export --run <RunID> --session <ID> [--note <交接說明>]`。CLI 會拒絕本對話另有未結束 Run 或上一筆接手未確認的情況；照實回報，不建新 Run 繞過。回報輸出的交棒檔路徑，交棒檔含一次性憑證，不貼進聊天或外部服務。
2. 使用者指定接手的代理（與模型）時，export 加 `--to <代理> [--model <模型>] [--effort <強度>]`：CLI 以 Orca `agent launch` 在同一專案開啟接手對話，並送入 accept 指令，不必再請使用者操作。launchError 不為空時不重複啟動，先請使用者確認 Orca 是否已出現新對話。未加 `--to` 時，請使用者在同一台機器開另一個尚未協調任何 Run 的 Orca 對話（Claude Code 或 Codex），在該對話輸入 `/edict handoff accept <交棒檔>`（Codex 用 `$edict`）。接手代理沿用同一 EDICT_HOME 執行 `handoff accept --file <交棒檔>`；CLI 以 Orca run-use 接手並核對協調者身分。
匯出後原對話就停止協調，不等接手完成：收到喚醒或下屬訊息時不處理、不轉送、不派自己的子代理審查，只回覆使用者「已交棒，等待接手」。CLI 會拒絕原對話的派工、轉送、審查與修改命令，只保留查詢、sync 與 relay 的自動轉送；未處理的訊息留在收件匣由接手對話處理。要自己繼續協調時先 `handoff cancel`。
3. 成功後接手對話依輸出的 next：之後每次帶交棒檔的 session、讀 context 與[協調流程](references/active.md)、`sync --run` 核對，並處理 pending 內的 owner-required 轉交與結果未確認操作。原對話之後對此 Run 的命令由 Orca 拒絕；原對話停止協調，只回答使用者問題。
4. 接手失敗或結果未確認時，以同一交棒檔再次 accept，CLI 重用同一 request ID 由 Orca 去重；不重新 export、不建新 Run。尚未接手前，原對話可用 `handoff cancel --run <RunID> --session <ID>` 撤回。

換新 Run：使用者要求交接時換一個新的 Run（例如舊 Run 累積太多紀錄而變慢），export 加 `--fresh-run`。接手對話先以 run-use 接手舊 Run，再建立新 Run，搬入所有沒有在途工作的未結案項目（需求、鎖定的驗收、方案原樣保留；已核可的方案連同核可一起搬；排隊中的委派取消，到新 Run 重新派；已交付未結案的成果須重新驗收）。仍有在途執行代理或未送達訊息的項目留在舊 Run、不再派新工作，結束後由接手對話的 relay 自動搬入新 Run；接手對話同時協調新舊兩個 Run。接手後依輸出 note 在新 Run 重建三省空頭領，舊 Run 的頭領確認閒置後關閉。建立新 Run 失敗時照輸出的 next 以 `run open --carry` 補做，不重新 export。

限制：一次只能交出一個未結束的 Run，其他 Run 須已結案或取消，接手後封存為唯讀（Orca run-use 只讓一個對話保留一個接手的 Run）。交棒檔放在 EDICT_HOME，跨機器不支援。Cursor 協調者模式的交棒未驗證。

## 更新與重讀

更新僅在明確要求時執行。先核對目標版本支援 v2，以及所有共用安裝對話的未完成工作；不能用更新完成資料遷移。此工作目錄尚未發布，不承諾 `update` 會取得它，亦不承諾舊版在途 writer 相容。

用既有 session 執行 `edict update --session <ID>`；從未建立 session 時可只用 `edict update`，不為更新 init。更新器會拒絕來源不符、本機修改、未追蹤檔案、更新鎖及下載失敗；不自行 stash、reset、改遠端或重試。更新改變共用安裝的後續 CLI，其他對話不會自動重讀。

成功後依 `reload.files` 實際重讀 SKILL.md、active.md、scheduling.md、workflow.md，再讀原 session context；updated=false 仍需重讀。只有 active=true 才套用流程，停用或 pending 不變。不重派既有工作、不搬工作樹，不將切換檔案等同完整階層實測。終端機只更新檔案，不能向對話自動注入指令。
