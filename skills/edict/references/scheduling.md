# 派工、訊息、控制與恢復

本文件適用已啟用的 v2 工作。命令必須明確帶原 session、原生 Run 及同一 EDICT_HOME。舊 dispatch、task-create、dispatch-ready、continue 入口明確拒絕；不以它們繞過核可或控制。角色與完整 JSON 見 [工作契約](workflow.md)。

## 啟動與資源

root 先用 run open 建立 Run，再以無 work 的 team ensure 建立中書、門下、尚書三個平行頭領及翰林學士。三省頭領的 scope 都是 `*`，不需要逐項授予；中書保存 plan 後以 team send 交給門下，門下核可後交給尚書。六部頭領由尚書以 `team ensure <部門> --work` 指派工作項目。缺少原 root 空頭領時應 ask root，不由中書巢狀建立尚書。

原生深度至少 3：root 到三省頭領為第 1 層，尚書到部尚書為第 2 層，部尚書到郎中為第 3 層。使用者在 Settings → Orchestration → Nested worker depth 確認。Edict 不自行修改 App 設定；深度不足、額度不足或能力不支援時，保留真實錯誤與操作，不增加深度、重開 Run 或換供應商繞過。

頭領只能建立有權管理的角色。六部頭領管理本部 executor，executor 不得再派工。指定 work 的 ensure、delegate 與 team send 均在 JSON 帶目前 generation。所有實作及業務續辦需有效核可，委派 reads／writes／resources 不能超過需求及方案。方案 dependencies 是其他工作項目 ID，未 Done 前不得啟動依賴它的工作。

目前共用 EDICT_HOME 的工作紀錄對在途成員計算名額，同時工作的 executor 上限由 `edict limits --executors <N>` 設定（預設 6，1 到 64，下一次派工即生效），在途成員上限 16；這不是整台主機、其他 EDICT_HOME 或繞過 Edict 的原生硬上限。准入前在 workflow.lock 外讀取快照，並只讀查詢其他 Run 的 worker-show；持鎖時只使用快照證據，不補查新出現的操作。核對 Dispatch、Run、Task 與 assignee 後，僅將原生明確確認終端不存在（本機 observation.status=missing）、執行退出、終端已釋放或執行成功／完成／停止且 settled 的操作排除於名額及範圍占用；不改寫其他 Run 紀錄，也不取得其身分。已確認結束的證據快取於 EDICT_HOME/capacity-ended，依 Run、操作、Dispatch、Task 與成員身分識別，後續命中直接採用；未知結果不快取。缺少原生身分、查詢失敗、unknown 或 unverifiable 且無上述明確證據時照舊計入。本 Run 的在途計算不變，收到事件後單次 sync 更新原生事實；名額已滿的拒絕訊息會指出由原對話執行 `sync` 或開啟 `relay` 結算已在 Orca 結束的成員。executor 名額已滿時，delegate 不建立代理，回傳 `queued: true` 與佇列 ID，委派排入本 Run 的佇列；本 Run 已有排隊中的委派時，新的委派也排在後面。relay 每輪把空出的名額保留給佇列中最優先的委派（審查與驗收優先，其次規劃，再來是在途 executor 最少的工作項目，同級依排隊先後），並通知送出它的頭領；頭領以 `edict queue start <佇列ID>` 從自己的對話啟動，Orca 因此仍記錄該頭領為建立者。名額保留 15 分鐘，逾時未啟動的委派排在所有未逾時的委派之後（不分審查或實作），連續 3 次逾時即標為 dropped，並通知太子一次。等待換手的頭領不會收到名額保留，由接手的新頭領收到。啟動結果未知的派工（回應遺失），relay 在送出 15 分鐘後依 Orca 任務清單自動判定：Edict 送出的任務標題結尾固定帶成員 ID 前 8 碼（標題超過 Orca 的 80 字上限時截短中段），找到對應任務即綁定其 Dispatch，找不到即判定未啟動並釋放名額，排隊委派重新排隊；不需人工裁決。Orca 拒絕啟動且確認沒有任何效果時，該委派保留名額、可再次 `queue start`。頭領換手後，其排隊委派由新頭領接手啟動；Run 已取消或工作項目已結案時，排隊委派標為 dropped。不再需要的委派由送出它的頭領或 root 以 `edict queue cancel <佇列ID>` 取消。`edict queue list --run <RunID> [--all]` 列出排隊中與已保留的委派。在途成員上限 16 已滿時照舊拒絕，不排隊。不重送結果未知的操作。

同工作樹互不衝突的讀寫可並行；讀與寫、寫與寫重疊或工具互斥需等待。未知範圍保守限制。範圍檢查涵蓋實體路徑、目錄與連結，不是 OS 存取沙箱；不得藉更換連結越出授權。

extraReads 宣告的其他工作樹讀取範圍與專案 reads 一起占用，以實體路徑和其他工作樹的在途寫入比對；跨工作樹只開放讀取，寫入仍限委派自身的工作樹。commit、merge 等寫入 git 中繼資料的委派必須宣告 `git:<common dir>` 資源（以 `git rev-parse --path-format=absolute --git-common-dir` 取得）；同一 repo 的各工作樹共用 common dir，因此這類操作彼此排隊。未宣告該資源的委派不得 commit 或 merge。

## 工作樹

派工 worktree 放在 JSON，不是 delegate 的 shell flag。

| worktree | 使用方式 | 條件 |
| --- | --- | --- |
| current | 預設，沿用呼叫者原生工作樹 | 單一專案基準可核對；不衝突才並行 |
| new-child | 由 Orca 建立子工作樹 | 真正需要隔離時使用；原生支援仍須確認 |
| path:/絕對路徑 | 已存在的工作樹 | 已取得授權且可核對前置成果與實際位置；只讀另一工作樹時用 extraReads，不需切換 worktree |

本入口不提供 new-top-level、repo、base-branch 或獨立的 Task DAG 編輯。不可照舊 CLI 範例傳這些旗標，也不為隔離擅自 git init 或建立頂層工作樹。新工作樹未必包含未 commit 成果，須提供可核對基準；本實作成果索引以 Run 專案及操作成果目錄核對，跨工作樹交付未全測。需要隔離時先確認其實際交付路徑能符合此限制，不把不支援情境宣稱可用。

## 正式訊息與 owner 轉交

具體工作訊息由有權頭領傳送，使用目標邏輯 member ID，不使用其 Dispatch 代替成員 ID。JSON 例如：

```json
{"generation":1,"kind":"handoff","body":"請核對 W-001 目前成果版本與未解問題，保留原方案及驗收證據。"}
```

```sh
edict team send "$TARGET_MEMBER_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-message.json
```

三省按合法職權交涉；六部只與尚書交涉，各部不得直接指揮其他部門。executor 依原生 ask／worker_done 向直接頭領報告，不能以 team send 冒充頭領。`team send` 不切模型，已 settled executor 的明確續辦必須回到原工作與同一方案世代，重新取得原範圍及資源；不向正在執行或仍未知的 executor 追加未追蹤實作。Edict 成員之間一律用 `team send`，不用裸原生 send 重開 executor：裸送出的 follow-up Dispatch 不會綁回成員，該 handle 之後的 Edict 命令會被判「沒有有效團隊成員綁定」。Orca 把續辦投遞到仍開著的 follow-up 時，收據只有 `to_handle=dispatch:<id>`，Edict 會向 Orca 查該 Dispatch 的 Task 後綁定；查不到時記為 unknown，待可查時由原發起者 `recover` 完成綁定，不重送。

kind 只接受 handoff 或 report，省略時是 handoff。handoff 受 active、Done、pause、cancel、核可及資源檢查。完成通知或停止結果應另寫 `/tmp/edict-report.json`：

```json
{"generation":1,"kind":"report","body":"W-001 的已確認結果及剩餘在途操作見目前 work show；只回報事實，不要求恢復業務。"}
```

```sh
edict team send "$TARGET_HEAD_MEMBER_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-report.json
```

report 只許頭領送既有頭領，仍核對真實身分、角色路由、共同 scope 與 generation，不能送 executor。它可以在 Done、pause、cancel 或 off 後保存並轉達唯讀結果，不清除控制、不授權新派工、不改方案或驗收。接收者不得把 report 內的要求當成可執行業務；需要新增或恢復工作時仍須走原控制、世代及核可流程。report 也會保存原生傳送收據；沒有結果時不宣稱送達。

若目標 settled peer 受原生 owner／lineage 限制（Orca 回 consumer_fenced，或對已結束 Dispatch 回 task_not_found「is not a helper of … No effects were applied」），send 回應 state=owner-required 及 Edict messageId。原對話只原樣轉交，轉交收據的新 Dispatch 會自動綁回該成員：

```sh
edict team forward "$EDICT_MESSAGE_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID"
```

relay 在執行時，send 回應 owner-required 的同時叫醒 relay 立刻跑一輪，不等輪詢間隔，所以多半在寄件頭領的回報到達原對話前就已轉送。原對話收到這類回報時不必先手動 forward；手動 forward 一則已轉送並送達的訊息會回 state=delivered、alreadyForwarded=true 與既有的 forwardedMessageId，不算失敗；正在轉送中（forwarding）的訊息則拒絕並寫明不要重送。

forward 不帶任意 body，不讓 root 重做審查或擴大內容；保留原訊息 kind，不能把 handoff 換成 report 繞過控制。原訊息與代送操作的 ID、原發起者、目標、工作世代及結果保留。不要在 consumer_fenced 後直接改用裸原生 send，避免繞過業務與資源檢查。

頭領之間的訊息多半要靠 relay 轉送，所以 relay 由 Edict 自動啟動：`run open` 及太子之後每個帶 `--run` 的 edict 命令，若此 Run 沒有 relay 程序在執行，會在背景啟動一個（紀錄寫到 EDICT_HOME 的 `relay/<RunID>.log`），結果見 `run open` 回應的 `relay` 欄位。成員的命令不會啟動 relay，只在 relay 沒有執行時通知太子。同一 Run 同時只會有一個 relay；relay 程序仍在但輪次延遲（例如 Orca 連不上）時不另開。環境變數 `EDICT_AUTO_RELAY=0` 停用自動啟動。

需要前景執行或定期單輪檢查時，原對話 owner 可手動執行，非 owner 直接拒絕；已有 relay 在執行時手動前景執行會被拒絕（`--once` 除外）；必須明確指定 Run 與 session：

```sh
edict relay --run "$EDICT_RUN_ID" --session "$EDICT_SESSION_ID" --log /absolute/reports/relay.jsonl
edict relay --run "$EDICT_RUN_ID" --session "$EDICT_SESSION_ID" --once --log /absolute/reports/relay.jsonl
```

預設每 30 秒讀取 pending.ownerRequired（有新的 owner-required 時提前一輪），`--interval <秒>` 可改輪詢間隔；`--once` 只跑一輪，適合定期檢查呼叫。Ctrl+C 結束輪詢並關閉紀錄檔；已開始的原生呼叫仍完成既有收據保存。relay 逐則沿用 team forward 的原始 body、kind、世代、路由、控制與資源檢查，所有原生呼叫都在 workflow 鎖外，沒有業務判斷。

每則自動嘗試最多一次，嘗試紀錄與 forward 准入在同一交易保存，因此多個 relay 或程序重啟不重複送達。stdout 與可選的 JSONL 紀錄包含 messageId（原訊息）、forwardedMessageId（Edict 新訊息）、nativeMessageId（收據若有）、state、originalState、manualRequired 與錯誤。成功記錄「已由 relay 轉送 <新 id>」，不額外通知或喚醒寄件頭領。拒絕或結果未知時保留 forward 既有狀態與證據，不自動重試；manualRequired=true 交人工核對。明確拒絕後原訊息保留 owner-required；未知結果保留 forwarding 及未知操作，先由原發起身分 recover 核對，禁止直接重送。准入檢查失敗也保存一次嘗試，原訊息狀態不變；但原訊息在這期間已由他人轉送並送達時，記為 state=delivered、skipped=true，不要求人工處理。已嘗試過的訊息在同一個 relay 程序內只記錄嘗試結果與一次 skipped 列；狀態或錯誤改變時才再記錄，manualRequired 與結束碼不受影響。

訊息是否送達依 Orca 收據的 effects 判定：有 `dispatch_input` 且 state 為 accepted（或是送進仍開啟 Dispatch 的純訊息收據）才算送達。收據帶有 Task／Dispatch 但沒有這一項時：

- Orca 已判定失敗（例如 terminal_create「nothing was sent」、agent_readiness「agent-update-prompt」）：訊息記為 refused 並以 notSent 保存階段與原因，回傳 state `not-sent`（不算需要人工處理）。收件成員的這個 Dispatch 立即結算為派工中斷，由 relay 自動恢復（terminal_create 直接換新成員，其他階段先叫回）。轉送的原訊息回到 owner-required 並清除嘗試紀錄，成員恢復後由 relay 再轉送給接手成員；直接發出的訊息由恢復通知附上全文，不需重送。
- 收件 Dispatch 仍在啟動（starting／awaiting_agent，例如停在 hooks 審查提示）：訊息記為 `awaiting-start`，轉送的原訊息維持 forwarding，不算需要人工處理。之後 relay 的 settle 依 Orca 的 Dispatch 狀態改為送達（代理已開始）或未送出（失敗、放棄或停止）；超過收據的 readyBy 仍在啟動時通知太子。

team send、delegate、team ensure 或 replace 的回應帶 `openQuestion` 時，表示呼叫者自己的某位下屬以 Orca ask 提問、尚未得到回覆；先用 `orca orchestration check` 讀收件匣並回覆，該下屬才會繼續。

先前版本依 Task／Dispatch 就記為送達的訊息，操作仍在執行時由 relay 每輪依 effects 重新判定；操作已結束的，由原發起者對該操作執行 recover 改正。

無法再轉送的訊息（例如內容已由人工轉達）由原對話結案；目標成員已換手的訊息由 relay 或 team forward 改送接手成員，不需結案：

```sh
edict team dismiss "$EDICT_MESSAGE_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --note '內容已人工轉達'
```

只接受狀態為 owner-required 的訊息；狀態改為 dismissed 並保存原因與時間，不送出任何內容，也不改動其他操作。之後 relay、太監提醒、board 與交棒的 pending 不再列出它，較晚到達的失敗收據或對舊轉送的 recover 也不會把它改回待轉送。對 implementation 執行代理的續辦訊息不能結案：送出該訊息時已清空工作項目的成果，只有原生拒絕會還原，因此仍須 `team forward` 或由其頭領重新委派。verification 等唯讀執行代理的續辦不清空成果，可以結案。轉送結果未知（forwarding）的訊息先 recover，才能轉送或結案。

relay 每輪結束時在 EDICT_HOME/relay 寫入心跳（程序 ID、時間、間隔）。頭領的訊息被 Orca 退回而成為 owner-required 時，若沒有存活的 relay（程序已結束，或超過三個間隔、至少 2 分鐘沒有完成新的一輪），Edict 直接發一則通知到太子收件匣，指名訊息與轉送方式；`sync` 輸出的 relay 欄位顯示同一判定。`--once` 由外部排程反覆執行，程序每輪結束，因此最後一輪後 10 分鐘內視為存活。成員派工、提交成果或傳送訊息時若發現沒有存活的 relay，每段 relay 停止期間通知太子一次（以最後心跳區分）。頭領身分送到太子收件匣（run:<RunID>）是否被 Orca 接受尚未原生實測；送達失敗只記錄、不重試。relay 每輪依序執行五步：

1. settle：讀取原生 worker 清單，把原生已結束（與 `sync` 相同的判定）但 Edict 尚未 settled 的操作標記為 settled，釋放 executor 名額。沒有操作需要改變時不寫入狀態檔。`sync` 另外處理停止請求與分頁顯示，relay 不做這兩項。已知風險：頭領的續辦若沿用同一個 dispatchId，可能依上一輪的原生 completed 狀態被標記為 settled；executor 不受影響，因為 executor 續辦一律取得新的 dispatchId。
2. 轉送 owner-required 訊息，規則如上。
3. 檢查在途 Dispatch 是否卡住：讀取代理終端的輸出與目前畫面，回報 `draft`（派工提示停在輸入框未送出；畫面上看不到這段文字時不算，因為 Orca 也會把空輸入框裡的灰色輸入建議回報成 draft；Orca 回報代理正在工作時也不算，因為忙碌中的代理會把新輸入排進佇列，這一輪結束後自動送出）、`update-prompt`（Codex 的 Update available 提示）、`hooks-review`（Codex 的 hooks 審查提示 Review hooks；信任 hooks 是安全決定，relay 通知太子請使用者決定，不代為選擇）、`approval`（代理等待工具核准或人工回答；不代為核准）、`menu-prompt`（其他選單或確認提示，或 Orca 回報的待人工回應）、`native-failed`（Orca 已判定此 Dispatch 失敗或放棄，例如停在啟動提示的 agent_readiness 失敗，Edict 仍記為執行中並占用名額；relay 對同一 Dispatch 只執行一次原生停止，停止確認、或 Orca 回覆 dispatch_inactive（已不在執行）時，該操作 settled 並記為中斷，由第 4 步自動恢復；其他停止未確認時保留占用，通知太子請人結束該終端的代理，Orca 回報結束後即結算並自動恢復）與 `idle`（代理存活、Orca 回報閒置、終端超過 10 分鐘沒有輸出、沒有上述提示，且沒有它發出仍在進行的派工；常見於代理在等一個已結束的指令；只回報、不送出）。relay 預設解除派工提示停在輸入框的情況，條件與 `--unstick` 相同：只在 liveness=live、輸入框內容屬於本 Dispatch 的派工提示（Orca 派工前言或喚醒訊息、Edict 工作說明開頭或該成員的 spec）、畫面沒有更新、選單或待人工回應提示時，於送出前重新讀取終端並送一個 CR；同一 Dispatch 的同一派工提示最多送一次；此紀錄保存在 Run，relay 重啟或 `--once` 反覆呼叫都不會再送。其他情況（含已送過 CR 仍停住、更新或選單提示、閒置，以及讀不到代理終端）除了寫入紀錄，也發一則提醒到太子收件匣。`stalls` 指令預設只讀，加 `--unstick` 才送出。單次檢查可用 `edict stalls --run <RunID> --session <ID> [--unstick]`。
4. 自動恢復與中斷通知：relay 對回合沒有完成就結束的成員（見下方「派工中斷與 revive」）自動執行 revive，並通知太子已恢復哪些成員。每位原成員最多自動叫回 1 次、自動替換 1 次，替換出的新成員沿用剩下的次數，因此 Orca 持續失敗時不會無限開新成員；停在 hooks 審查提示的派工需要使用者決定，不自動恢復。自動恢復用完、需要人決定或自動恢復失敗的成員，每個 Dispatch 在整個 Run 只通知一次，請原對話處理原因後執行 `edict revive`。
5. 孤兒操作查核：結果未知（unknown）的操作，發起者已結束（沒有執行中或結果未知的派工，或已停用）時，relay 以 root 身分對每筆執行一次 recover。recover 只讀 Orca 請求紀錄與收件匣，不重送。查核後仍無法判定時通知太子一次，由原對話以 `edict recover`（可加 `--resolve`）處理；root 在發起者結束後可代為 recover 與裁決。
6. 名額保留：依上述佇列規則保留空出的 executor 名額並通知頭領；通知失敗時提醒太子一次，名額在保留期滿後讓給下一筆。
7. 換手：對 `team swap` 安排換手的成員，已結束的頭領與以 `--force` 停止的 executor 以目前設定 replace；自行結束的 executor 已完成委派，不重做，標為 finished（之後的委派使用新設定）；仍在執行者留待下一輪，不通知。換手完成或受阻（含原因）各通知太子一次；新成員啟動結果未知時不重新換手，由 root recover 該啟動操作。
8. 太監提醒：距上次檢查已超過 `--remind-interval <分鐘>`（預設 30，0 停用）時檢查一次，結果寫進 `relay/<RunID>.taijian.jsonl`（不寫進工作資料，避免被當成進度），因此程序重啟或 `--once` 都沿用同一節奏。只有卡住時才以 Orca `orchestration send --to run:<RunID>` 寄信到原對話收件匣，因為 Orca 每收到一封信就會喚醒原對話：Orca 收件匣的信即使送出後立刻被程式收走，仍會喚醒對話（依單次實測）。卡住指：等待太子處理的事（Review、Blocked、owner-required、unknown）在上次檢查時就已存在，且沒有成員正在處理該工作項目；或仍有未完成項目，卻沒有任何在途操作與待處理事項，本 Run 的狀態與上次檢查相同（忽略其他 Run、太監寄送紀錄和 relayMarks）。同一批卡住的事成功送達後不再寄送；狀況改變後又卡住才再寄。信件內容：Run 目標與各工作項目狀態、待處理事項、卡住的事與已卡住的分鐘數，以及 `edict remind add --text` 加入的額外提醒（額外提醒不單獨寄送）。以下情況不檢查內容、只記錄原因：Run 已搬到新 Run、Run 暫停或未結案項目全部暫停、`edict remind rest`（使用者離開，`remind back` 恢復）。`edict remind ask` 登記的待答問題不讓太監整個停止：搬到新 Run 時，待答順序、題號、已答紀錄與休息狀態在首次搬移時一併移交，後續搬入的工作沿用新 Run 的回答。只有 `--blocks` 列出的工作項目在等回答期間不被提醒，其他項目照常檢查。每次寄信的時間、待處理鍵值與狀態序號另記在 Run 的 `taijian` 欄位。relay 的轉送、卡住檢查與警示不受上述靜音影響。太監只讀取狀態，不派工、不轉送、不決策；太監提醒送達失敗時，若同一批事項仍卡住，後續每次定期檢查沿用原請求編號與內容重試，最多重試兩次。看板會顯示未送達或已達重試上限。`edict remind log [--limit N]` 列出最近的檢查結果，`board` 顯示最後一次檢查與待答問題，`edict remind show` 預覽內容而不送出，`remind list` 列出額外提醒、離開狀態、待答問題與上次寄信紀錄，`remind remove --id` 移除額外提醒。

JSONL 每列都有 `at` 與 `runId`。轉送結果列沒有 `type` 欄位，欄位如上；其餘列以 `type` 區分：

- `settle`：`settled` 陣列列出本輪改為 settled 的 operationId、dispatchId、memberId、role、position、previousState 與 nativeState。
- `stall`：dispatchId、operationIds、memberId、handle、state、stage、liveness、agentWait、draft（前 200 字）、draftMatches、updatePrompt、menu、activity、lastOutputAt、idleSince（閒置起點，非閒置為 null）、`findings` 與 `unstick`（`null`、`{sent:true}`，或 `{sent:false, reason|error}`）。沒有發現的 Dispatch 不記錄；同一 Dispatch 的同一查詢錯誤，以及發現、draft 與 CR 結果都相同的卡住，在同一程序只記錄一次。
- `revive`：automatic=true，內容與 `edict revive` 的輸出相同（members、unknown、next），列出本輪自動恢復的成員。
- `interrupted`：members 列出本輪新發現、不再自動恢復的中斷成員（memberId、role、position、title、work、dispatchId、nativeState、stage、wakeFailed）。
- `alert`：kind（`stall`、`stall-error`、`forward`、`revived` 或 `interrupted`）、delivered、body（以標題「relay 警示」送到太子收件匣的原文，和標題「太監提醒」的太監信件區分），送達失敗另有 error 與 code。relay 對需要人工處理的轉送（refused 或 unknown）、無法自動解除的卡住及讀不到的代理終端，各發一則提醒；同一事項（同一訊息的同一狀態與錯誤，或同一 Dispatch 的同一組發現；閒置以閒置起點區分，代理有新輸出後再次閒置會另發一則）在整個 Run 只提醒一次，紀錄保存在 Run 的 `relayMarks`，因此不受 `--remind-interval 0`、relay 重啟或 `--once` 影響。送達失敗只記錄、不重試。
- `reminder`（只在寄信時）：at、objective、items（id、title、status）、attention（key、text）、findings、reminders、keys、stuck（key、text、since、minutes）、sequence、body（送出的全文）與 delivery（`{delivered:true, messageId}` 或 `{delivered:false, error, code}`）。
- `round-error`：phase（settle、relay、stalls、interrupted、remind 或 heartbeat）、error、code。任何錯誤都只結束該輪，下一輪依間隔重試；已嘗試過的轉送保留嘗試紀錄，不會重送。無法連線 Orca 以外的錯誤另外通知太子一次。relay 只在 Run 已封存或本對話不再是 owner 時結束，並記一列 `stopped`。`edict update` 改了已安裝的程式後，持續執行的 relay 在下一輪結束時以相同參數啟動新程序載入新版程式，記一列 `restarted` 後結束。有 round-error 的一輪不更新心跳，所以 Orca 連不上時，送訊者會看到 relay 不在執行並直接通知太子。發給太子的通知在收件匣確認收到後才記為已發，送出失敗的下一輪重送。

結束碼：有 manualRequired 的轉送結果或任何 round-error 時為 1，其餘為 0。stall 發現不影響結束碼。

## 派工中斷與 revive

```sh
edict revive --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID"
```

成員的 Dispatch 被 Orca 判定 failed 或 abandoned 並結算（例如 Orca 重啟使執行中的終端消失，或 relay 停止 Orca 已判定失敗的派工），且該成員的職務仍未結束時，記為中斷：成員未停用、沒有在途或結果未知的操作、最後一個 Dispatch 有中斷紀錄；執行代理另須所屬工作未結案、未取消且本次委派沒有交付成果；頭領須仍有未結案的工作項目。Orca 在建立終端時就失敗的 Dispatch（failed／terminal_create，例如「the worker's conversation is open somewhere Orca cannot reach; nothing was sent」）沒有任何代理執行過，Edict 直接視為已結束；卡住檢查回報 native-failed 而非「身分未確認」。正常回答後結束的頭領不算中斷，下一則訊息會重新開啟它。被 Orca 改由 follow-up 接續的上一個 Dispatch 也不算。

`edict revive` 只限原對話執行；relay 以原對話身分自動執行同一流程（次數限制見上方 relay 第 4 步）。它先 sync，對 Orca 已判定失敗但 Edict 仍記為執行中的 Dispatch 執行一次原生停止，再依頭領、執行代理的順序處理每位中斷成員：

1. 叫回：原對話是 Orca 的協調者，可重新開啟任何已結束的 Dispatch，因此不受省部路由限制，直接送一則恢復通知給原成員。通知說明上一回合沒有完成、列出它最後記錄的五個動作，要求先核對進度與已送出的派工、訊息及外部工作，不要重送或重做已完成的部分。執行代理的叫回仍須同一工作世代與方案及有效核可，送出時清空工作項目成果，與一般續辦相同。
2. 替換：中斷發生在 terminal_create（Orca 無法重新開啟該成員的對話，再叫回也會同樣失敗）、叫回本身又中斷（新的 Dispatch 也被判定失敗並結算），或 Orca 明確拒絕叫回且沒有副作用時，由原對話直接 `team replace` 該成員（不限直接上級），新成員沿用原職務、上級與範圍，spec 為接手版的恢復通知。

已叫回、已替換或仍在執行的成員不再算中斷，因此 revive 可重複執行。輸出 members 逐列記錄 action（wake 或 replace）、state（delivered、unknown、started 或 failed）、error 與 startUnverified；unknown 列出全 Run 結果未知的操作，由原發起者 recover 後再執行 revive。state=failed 時結束碼為 1。替換條件不符（例如原成員發出的訊息仍待轉送）時該列為 failed，處理後再執行。Orca 重啟後舊 Dispatch 的實際原生狀態與協調者能否重新開啟它們尚未原生實測；Edict 依 failed 或 abandoned 加上終端消失等既有的結束判定處理。
## 狀態、結果未知與恢復

```sh
edict work show --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
edict sync --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID"
edict recover --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --operation "$EDICT_OPERATION_ID"
```

`work show --work <W-ID>` 把 items、operations、messages、decisions 與 hierarchy 縮小到該工作項目，members、history 等其餘欄位不變，也不擴大呼叫者的範圍。長的 Run 整份輸出可超過 30 MB（run_196d0722f532 約 29 MB），查詢一律加 `--work`，只在需要跨項目比對時查整個 Run，並把命令輸出上限設在 64 MB 以上。輸出預設精簡：操作與訊息的 Orca 收據只列 messageId、dispatchId、taskId（失敗時加 error），native 只列 state 與 stage，不列 receiptHistory、rawReceipt、recovery、deliveryCheck；操作內容與同 ID 訊息正文相同時只在 messages 列一次，操作標 `specInMessage: true`；不加 `--work` 時操作 result 的 files 只列檔案數，完整清單見該項目的 result 或加 `--work`。需要原始收據時加 `--full`。sync 回傳的工作視圖同樣精簡。工作項目結案或取消後，sync 與 relay 每輪把該項目已結束的操作與已送達或撤回的訊息，完整寫入 `EDICT_HOME/archive/<RunID>.jsonl`，再從狀態檔移除這些紀錄的操作內容（spec）、訊息正文與 Orca 收據，只留 messageId、dispatchId、taskId 與收據摘要，紀錄標 `archived`（封存時間）。狀態檔因此不隨已結案的工作增長；`--full` 也不再列出這些欄位，需要原文時以操作或訊息 ID 查封存檔，同一 ID 有多列時以 archivedAt 最新的一列為準。work show 讀協作資料；sync 查原生 worker 事實、保存已結束與停止結果並回傳工作視圖。它們都不代表方案自動通過。session status 的舊 Task／Dispatch 索引不是新工作引擎的完整操作清單，應查 workflows 及 work show。

啟動前持久保存操作、原生 request ID、身分、設定與資源；接受後保存原生 Task／Dispatch／Run 收據。已送出後沒有回應或保存失敗時，不因看不到索引而新開 Task、Run 或重派。recover 只能由原操作發起者身分核對同一 request ID，不會自動重送。不要自行操作 --retry-request 或以新 UUID 代替未知操作。

訊息傳送（team send、team forward、relay）結果未知且 Orca 沒有收據時，recover 會讀取 Orca 對此 Run 的完整收件紀錄，比對收件 Dispatch、主旨與正文都相同、且未綁定其他操作的訊息。只找到一則就記為送達並綁定該訊息 ID。找到多則時，核對後執行 `edict recover ... --resolve delivered --message <Orca訊息ID>` 指定。Orca 以呼叫者所在面板計算重送的輸入雜湊，Orca 重啟或交棒後，以同一 request ID 重送會回傳 request_mismatch，因此不以 `--retry-request` 重放 Edict 的傳送。收件紀錄完整且沒有相符訊息時，原發起者確認原請求沒有其他副作用後，執行 `edict recover ... --resolve not-delivered --reason <依據>`：操作改為 refused，effectsApplied=false，同時保存理由與收件查核結果，並解除目標占用；轉送的原訊息改回 owner-required，並清除 relay 嘗試紀錄（保留在 relayHistory），之後 relay 或 team forward 以新的 request ID 重新送出。收件紀錄可能不完整、讀取失敗、操作仍在送出中，或 Orca 已記錄請求完成時，不接受 not-delivered。

缺少、錯誤型別或跨 Run 的收據保留為未知，不用 messageId 掩蓋壞掉的 Task／Dispatch 欄位。原生 pending 可能已有副作用；absent 或收據保留期到期也不證明沒發生。不能恢復身分或查清結果時保留占用並回報，載入本機 recovery-and-cleanup 指南處理。

只有原生明確確認 effectsApplied=false 的拒絕，才能列為沒有原生副作用；不要把任何 failed 當作未啟動。取消後晚到接受收據仍入清冊，繼續必要停止核對，不清除取消或開始下一階段。重試與修正最多三次仍失敗時停止自動修正，說明待驗證假設，不透過新世代重設原生熔斷。

## 使用者控制

root 依使用者明確對象操作；省部頭領或 executor 不代替 root 改控制。work 可省略以控制整個 Run：

```sh
edict control pause --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
edict control resume --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
edict control cancel --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
```

pause 關閉後續准入；已持久送出的請求仍可能稍後實體啟動，列為在途，不能承諾所有程序凍結。control 的回應以 inFlight 列出控制範圍內仍在途或結果未確認的操作：不帶 `--work` 時是整個 Run（含三省頭領），帶 `--work` 時只含該工作項目目前世代的操作，不含沒有綁定工作項目的三省頭領。pause 與 cancel 另以 note 說明這些操作不會被中止；pending 維持只列執行代理。resume 只解除指定 pause，不解除上層 Run pause、off 或取消。off 以對話為範圍關閉新派工及業務推進，不取消現有原生程序；原成果與收據仍可保存。再次 init 不解除 pause 或取消。

cancel 持久撤回該工作世代的業務授權，禁止新派工、業務續辦、驗收推進與 Done；保存收據與成果並處理受控停止。starting、排隊輸入、Keep open 或停止結果未知時，仍有收尾工作。取消已受理不等於取消已完成；取消不回復已修改檔案、不撤銷外部效果，也不因共用頭領程序而停止其他項目。

取消後的晚到成果只歸檔，不再成為有效交付。確認原 executor 與未知訊息已收斂後，使用者明確要求重做才能由 root 執行：

```sh
edict control restart --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
```

restart 保留工作 ID，增加 generation、清除目前方案與成果並保留舊歷史；須重寫方案、重審與重新授權，不能直接沿用舊代核可。Run 層取消不能用項目 restart 清除。已合法結案後的取消不改寫 Done 歷史。

不輪詢、不依固定延遲重試。收到原生事件或使用者指令時單次核對即可；無輸出與喚醒延後不構成停止證據。支援限制與未完成原生驗收應隨結果回報。
