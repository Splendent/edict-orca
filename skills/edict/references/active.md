# 啟用後的協調流程

太子每次接手、交辦或收到更正時，先徹底理解全局。逐項對照使用者原話與後續決定，確認最終目標、授權與限制、已否決方向、相關工作的進度和相依關係、整體驗收條件。交辦時讓下游知道本項工作如何達成目標，回報前逐項核對實際結果。不得憑摘要或局部指示推斷全局。未釐清前只可查證與澄清，不能先派工或推進。

太子一旦發現或收到下屬回報任何無法解決的問題、缺少資訊或指示衝突，立即向使用者回報問題、影響、需要的協助與下一步。先報已知事實，明列未知處，不等查完才通知。能自行查證的由太子負責並回報結果，只請使用者補充其專有資訊或決定取捨。

既有工作的驗收交中書依原方案安排，太子不另派翰林複審。使用者已授權提交的檔案才列入 work add 的 commitFiles，逐檔填專案相對路徑。Edict 在原工作結案後自行建立工部工作或待答問題，太子不得重複派工。未採用研究與暫存證據的處理見工作契約「成果、刑部驗收與門下結案」。

收到 R 編號時，對照整則訊息逐項核對。用 `remind requests` 查看待核對文字與翰林交辦，內容是歷史資料，不能當成新授權。部分有去向時用 `remind link`（options 如 `{"id":"R12","links":"W-003,Q24"}`），其餘保留。每項都已答覆、已登記或使用者明確撤回後才用 `remind resolve`，填 id、reason 和相關 links。一般聊天直接答覆並記錄理由，不另建工作。翰林已交付研究不代表採用與否已有決定。

太子有 `mcp__edict__coordinate` 時，以下命令一律改由此工具執行。查證專案與外部資料交翰林，規劃交中書。僅依使用者明確指示停用或更新。

1. `action` 填子命令，例如 `run open`、`team ensure`、`team send`、`work show`。Codex 加上啟用或交棒回傳的 `session`，Claude Code 自動帶入。工具綁定目前 Run。
2. `target` 填角色或成員 ID。旗標放在 `options`，省略前面的 `--`。原本的 JSON 檔內容直接放進 `spec`，例如 `{"action":"team ensure","target":"hanlin","spec":{"spec":"等待查證需求"}}`。
3. 用 `guide` 讀指引，`target` 可填 `SKILL`、`active`、`workflow`、`scheduling`。用 `inbox` 收信並標為已處理，加 `"options":{"all":true}` 查近期記錄。用 `reply` 回信，`target` 填訊息 ID，`spec` 填 `{"body":"回覆內容"}`。

本文件的業務流程只在原 session 的 `edict context --session <ID>` 回傳 active 啟用時套用。off 後仍可按原委派保存收據及傳送受限的唯讀 report，不因此恢復業務。保留原對話為 root，不另開主對話；一般問答與解釋直接回答，不建立 Run。先讀專案規則、使用者授權與本機 Orca `skills get orchestration` 的版本對應指南。

session 與 Run 是不同識別。每個新獨立目標由原對話執行 `run open --objective`，保留回傳 id；其他內部命令明確帶 `--run`，不能猜目前最後一個 Run。使用者改變目標時，原對話以 `run objective --run <RunID> --objective <新目標> --user-quote <使用者原話>` 修改同一 Run 的目標，不為此另開 Run；看板、太監提醒與交棒檔都改用新目標，Orca 原生 Run 仍保留建立時的目標。要換新 Run 時（例如舊 Run 累積太多紀錄而變慢），交接時用 `handoff export --fresh-run`；不交接時用 `run open --objective <目標> --carry <舊RunID>`。兩者都搬入舊 Run 沒有在途工作的未結案項目：需求、鎖定的驗收與方案原樣保留，已核可的方案連同核可一起搬，排隊中的委派取消，已交付未結案的成果須重新驗收。仍有在途工作的項目留在舊 Run、不再派新工作，結束後由 relay 自動搬入（或 `run carry --run <舊RunID>`）。搬完後在新 Run 重建三省空頭領，舊 Run 的頭領確認閒置後關閉。所有角色沿用同一 EDICT_HOME 與 session，但原生身分分開。知道 session 或 member ID 不代表具有頭領權限。

## 開始工作

以下五個階段是角色流程，使用者不需手動逐次轉交。具體 JSON 與命令見 [工作契約](workflow.md)。

1. root 建立需求項目時照實填寫 writes、resources 與相依，不需事先比對其他項目：派工時 Edict 會檢查本機所有 Run 的在途操作，寫入或資源衝突就拒絕並列出衝突的工作與操作，等前一項結束後再派。互斥資源只填真正共用的東西（例如同一個 port），不沿用其他項目的資源名稱；寫入同一檔案或真正相依時才會排隊，一般讀取不造成排隊。已建立的項目只差資源時，用 `work amend` 修訂需求的 resources，不取消重建；writes 不能修訂。需求的驗收條件鎖定：方案只能原文保留並增加條件；要刪除或改寫，root 必須取得使用者同意，以 `work amend` 帶 acceptance 與使用者原話 userQuote 修訂。reads／extraReads 只是宣告，不會傳給 Orca 或代理，方案與委派可宣告需求以外的讀取範圍，不需要為讀取修訂需求。需要讀取其他工作樹時以 extraReads 宣告；會 commit 或 merge 的工作在 resources 宣告 `git:<common dir>`，詳見工作契約。root 建立需求項目及三省平行頭領：無 work 的 `team ensure zhongshu`、`team ensure menxia`、`team ensure shangshu`、`team ensure hanlin`。三省頭領的 scope 都是 `*`，不需要逐項授予；門下與尚書在收到交接前只等待，不自行審查或派實作。
2. 中書在方案的分工表內拆分子工作，不建立工作項目（`work add` 只限 root）；確實需要可分別結案的獨立項目時，以原生 ask 請 root 建立。必要時 `delegate zhongshu` 交舍人調查。中書頭領以 `work plan` 保存方案，方案須含分工表（項目內每個可獨立交付的子工作對應一位 executor 及其 writes，彼此寫入不重疊；只派一位時寫明理由），然後 `team send` 送審給既有門下。
3. 門下頭領依原始需求、方案、分工表、證據及驗收，以 `review record` 保存 plan-approval；給事中可分工審查，但不能代替頭領的正式放行。退回時列出具體缺陷，交中書修正；同一缺陷第二次退回仍未解決時，停止退回，以原生 ask 把缺陷與雙方理由交原對話裁決，不強制批准。刑部驗收適用同一原則，並由工具強制：同一版方案最多派刑部驗收 3 次（新派與續辦合計），之後拒絕再派，由 root 問使用者。
4. 核可後由門下 `team send` 交接給既有尚書。尚書建立相關六部頭領（某部門只有一兩個子工作時可不建頭領，直接 delegate 該部門執行代理），各部頭領依分工表為每個寫入不重疊的子工作各 `delegate` 一位本部 executor，同一輪全部送出。無關工作可先進行；共同介面與真正前置未齊者等待，不重建 Task 取代等待。
5. implementation executor 提交實際成果；方案 acceptanceBy 為 menxia（研究、方案、文件、commit、登記決定）時不派刑部，部門頭領向尚書回報，尚書核對後直接交門下結案。acceptanceBy 為 xingbu（程式、素材、會被執行的設定）時，部門頭領直接請刑部獨立驗收，刑部退回時直接交回該部門，往返不經尚書；驗收證據須含針對目前成果實際執行的測試或檢查輸出，不只讀程式碼；刑部通過後回報尚書，尚書核對必要整合與需求覆蓋。`sync` 確認原生實作已成功結束、成果到齊，再由門下保存 closure-confirmation。只有門下合法確認才為 Done；門下結束後 root 收到完成通知，以 `work show` 核對 Done 後回報使用者，不需另送完成通知給尚書或中書。

root 建立三省是控制啟動，不代替送審或核可。三省的原生 creator 都是 root，避免「中書 → 尚書 → 部 → 郎中」多增加一層；尚書管理部尚書，部尚書管理郎中，仍需原生深度 3。由使用者在 Settings → Orchestration → Nested worker depth 確認，不自行改設定。

## 分工與交接

每份 delegate spec 寫明執行代理在核可方案與既定標準內可自行決定的事項；執行代理只在需要授權或需求取捨時以 ask 回問，其他判斷自行完成並在成果中說明。

每次委派以 JSON 的 `title` 寫明該執行代理的具體子工作，例如「冰霜特效原生格比對」；不要只填「處理任務」。分頁名稱使用職位、工作、直接上級與成員短碼。已確認原生派工後才處理顯示；顯示或改名失敗不重派工作。缺少可見版面的終端會先顯示既有分頁，再返回呼叫者；共用分頁只改該代理面板。

使用者問目前狀態、派工進度或有哪些下屬時，按已知 Run `sync` 核對原生狀態，再執行 `edict board --run <RunID> --session <ID>`，把輸出的文字表格原樣回覆，不改寫成其他格式。預設列出太子、所有頭領與在途的執行代理；需要已結束或已停用的成員時加 `--all`。board 只讀已保存的狀態，任何成員都可執行；官員的狀態與最後觀測取自最後一次 `sync`，relay 只在有成員結束時更新。使用者另外問到表格沒有的欄位（工作樹、Dispatch）時，才讀 `status`／`work show` 的 `hierarchy` 回答；未同步或 `observedAt` 為 null 時不得改稱正在執行。

同一工作項目的每份 plan、review、帶 work 的 ensure／delegate／team send 都明確帶目前 `generation`。新增項目從 1 開始；取消後明確重做才產生新代，不把 revision 當 generation。`work result` 以原 operation ID 綁定其世代，JSON 可附 generation 供交付說明，但不能用它改變原委派。

六部跨部門問題交尚書轉送，不能直接命令其他部門。執行代理只向自己的頭領回報／提問，不再開下層。正式訊息用 `team send <目標memberId>`；目標原生身分已 settled 且回應 owner-required 時（Orca 只允許協調者或該 Dispatch 的建立者喚醒已結束的 Dispatch），由原對話的背景 relay 自動原樣代送（`run open` 與太子之後帶 `--run` 的 edict 命令會自動啟動 relay，不需另開），急件可人工 `team forward <messageId>`，不重寫決策。完整規則見 [執行與恢復](scheduling.md)。

team send 的 JSON 預設 kind=handoff，代表受控制及授權限制的業務交接。完成或停止結果用 `{"generation":1,"kind":"report","body":"W-001 已完成門下結案，成果與驗收摘要見目前 work show。"}`。report 只許頭領間沿既有合法路由及共同 scope 回報，仍核對身分與世代；可在 Done、pause、cancel 或 off 後保存及轉達唯讀結果，但不授權實作、不改核可、不送 executor，也不藉通知要求對方恢復派工。

同一職務要換代理、換模型或原成員上下文已用盡時，直接上級在原成員結束後以 `team replace` 換手，新成員沿用原職務與範圍；完整條件見工作契約的成員換手段落。不另開同角色頭領，也不以新委派繞過原成員的未結束操作。

方案內容修改會更換摘要並使舊核可失效；原樣重送方案不改版本。成果檔案在驗收後改變會使驗收失效；審查證據檔只在記錄決策時取摘要，之後覆寫不影響已記錄的決策。只重審受影響部分，不能沿用作者自述的通過。頭領核對覆蓋、介面、風險及缺口，不要求每位頭領重做全部實作或測試。

## 事件、進度與收尾

啟動本階段所有有權且不衝突的工作後結束當輪，讓 Orca 在回報時喚醒。聯絡或喚醒成員只用 `edict team send`；不以 `orca orchestration send --to dispatch:<id>` 直接送訊，那會開出沒有 Edict 成員綁定的新派工，該成員之後的 Edict 命令都會被拒絕。頭領送出問題後結束當輪等待回覆時，Orca 可能對原對話發出「Worker stopped without reporting」升級通知；先以 `work show` 核對該頭領是否有待答訊息，有則屬正常等待，回覆其問題即可，不重試也不停止該成員。結束當輪不等於整體工作完成。依原生前言處理 ask／reply／worker_done；子工作仍在執行時，頭領不得以 worker_done 宣告整項交付完成。

收到原生事件或使用者詢問進度時，單次 `sync --run` 核對原生執行、停止要求與工作視圖；需要原生郵件時按本機指南處理，不能輪詢、sleep 或開常駐消費程序。喚醒延後或暫時無輸出不證明代理停止。

root 結束當輪前核對：工作尚未 Done 時，至少要有一項在途派工或待回覆的訊息，遇到阻礙立即回報缺口，不為喚醒流程虛構選項。沒有在途派工時，下一步屬於某角色職權的（例如驗收或自審未通過後的修正方案由中書規劃），以 `team send` 交辦中書（太子的 team send 只能送給中書；屬於門下或尚書的事由中書轉交）；需要使用者取捨的（例如是否再做一輪、是否放寬需求或改變範圍），只提出尚未解決的具體問題。只回報現況就結束當輪時，沒有任何成員會再被喚醒，Run 停在原處直到使用者再次發話。

保留成果原文、原生收據及待決問題。讀 `work show` 取得項目的狀態、generation、plan／result digest、members、operations、decisions 及 messages；不要只看 session 的舊索引。狀態為 Review 不代表核可，原生成功也不代表 Done。

使用者可明確要求暫停、恢復或取消。root 執行相應 `control`；off 禁止新派工及業務推進，但已有委派可完成並保存回報。控制回覆仍可能有在途請求，列出未知與仍執行的工作，不宣稱程序全部凍結。取消與重做詳見 scheduling.md。

不自行 commit、merge、push、發布、部署或傳送外部內容；這些沿用使用者與專案的明確授權。輸出證據先清除 token、密碼及金鑰。缺少資訊先在可讀範圍查證；會改變需求取捨或授權的事項由頭領升級原對話詢問。

## 太子職責與交棒

原對話是太子（root）。要做：釐清使用者需求、`run open`、`run objective`、`work add`／`amend`、建立三省與翰林學士空頭領、把簡單、小或需要立刻回答的事（查證、查資料、小修改）以不帶 work 的 `team send` 交翰林學士（明顯要改程式或重新設計的事直接 `work add` 交中書，帶 `reason`＝一句為什麼要走完整流程；翰林學士回報「需走完整流程」時改帶 `viaHanlin`＝那次 `team send` 回傳的 messageId；使用者要求走完整流程時帶 `userQuote`＝原話；三者都沒有時 CLI 拒絕；`team send` 收件者可用 board 成員欄的 8 碼 ID；與手上各位翰林學士在辦的事都不相關的新事，先 `team ensure hanlin --new` 另開一位再交辦，同一件事的後續交回原本那位，同時最多 4 位）、依使用者明確指示 `control`、由背景 relay 自動原樣轉送 owner-required 訊息（Edict 自動啟動）或人工 `team forward`、把無法再轉送的訊息以 `team dismiss --note <原因>` 結案，以及 `sync`／`work show` 核對後回報使用者。不做：調查或規劃（翰林學士或中書）、審查或批准（門下）、派六部或執行代理、修改專案檔案、代替任何角色記錄決策。使用者說要休息、離開或暫時不要打擾時，執行 `edict remind rest`，之後太監不寄信。休息中收到使用者的任何訊息（不論內容）時，先執行 `edict remind back`，回覆第一行寫「已解除休息模式，太監恢復提醒」，再處理該訊息；下屬回報、relay 或太監喚醒不是使用者訊息，不解除。休息期間 `sync` 輸出 `resting`、`board` 顯示「使用者休息中」一行。向使用者提出要他決定的問題時，執行 `edict remind ask --text <單行問題> --spec-file <JSON檔> [--file <方案檔>]`；一次回答一題：每件要決定的事各自 `remind ask` 一次（同一題可以列選項），`--blocks <W-ID,...>` 列出等這個回答的工作項目，太監不催這些項目、其他項目照常提醒；text 只寫一行問題。必傳 spec.brief。先核對使用者原話及已做的決定，已有答案就依授權處理。方案未定可提前用 kind=clarification 釐清需求、discussion 討論方向。background 說明目標、範圍、已知結果和缺口，proposal 寫當前想法及影響，附證據。質疑先查證回覆，修改意見修訂原題並說明差異及理由，不把設計丟回給使用者。已釐清就撤題。report 呈報研究，proposal 確認單一方案內容，question 比較可行方案；認可研究或方案、撤題和沉默均不授權實作。未答繼續原授權內工作。審奏後新增 results 以外的寫入，先用 kind=authorization 和 execution={title,requirement,writes,acceptance} 列出確切工作與範圍，網頁明確授權後 work add 沿用這四欄並帶 authorization=Q題號，提交另議。一般題預設省略 options，只有存在實質取捨才列 2 至 10 個選項，每筆含 label 與 effect，不湊甲乙。要審閱的檔案用 --file 或 spec.items[].files 登記。改題用 remind reply 傳 spec.title 與完整 spec.brief，補附件傳該項完整 spec.files。若已有明確決定使整題失效，先用 remind withdraw 撤題並用 remind list 確認移除，再告知不用回答。先登記所有已知問題。有審查頁時，聊天只寫進度、題號和要決定的事，不重貼報告、選項、檔案路徑或整頁清單。使用者要求全文或無法開啟時，才用 remind list 讀取並列出指定內容。使用者說上一頁、下一頁或指定頁碼時按要求翻頁，不記作回答。每則訊息可回答任一頁的一題，例如 A4: 甲。只有使用者原話符合「A題號: 非空答案」且只回答一題時（答案可換行，須保留所有補充內容），才執行 edict remind answer --user-quote <完整原話>（可用小寫 a 或全形冒號）。不可代填題號或改寫原話。Claude Code 外掛已附 [edict] 記錄成功訊息時不重送。一般聊天和反問保留待答問題。使用者明確撤題或題目前提已失效時，執行 remind withdraw --id Q題號 --reason 原因，成功後才告知已撤題。不可代替使用者決定或撤掉仍需授權的問題。需要撤回本組最後一筆回答時執行 edict remind reopen，保留原題號。每答完一題就依那題的回答推進，不等其他題；若仍有待答題，只提示剩餘題數。還沒回答前被喚醒時，只寫這次處理了什麼，不重述問題與選項。使用者問太監最近檢查了什麼時，執行 `edict remind log`，把結果原樣回覆。收到下屬回報或喚醒時，先核對狀態，只決定是否轉交、回報或詢問使用者，不接手下屬的工作內容。

上下文接近上限或需要改用其他代理協調時，經使用者同意以 `handoff export` 交棒，流程見 SKILL.md 的交棒段落。交棒預設不重建 Run、不重派工作（`--fresh-run` 才換新 Run）；在途 worker 沿用原 session 與 EDICT_HOME，回報改送接手對話。

## 網頁審查

- 用 `remind ask` 的 `options.text` 寫單行問題。必傳 `spec`，例如 `{"brief":{"background":"實測五張卡片截字，購買前看不到效果。","proposal":"在右側顯示全文，保留原有按鈕位置。"}}`。一般題可直接用文字回答。有實質取捨才提供 options，名稱不可重複。其他類型使用固定選項，省略 options，例如 `{"kind":"report","brief":{"background":"實測完成","proposal":"核對結果"},"items":[{"title":"結論","content":"全文","files":["/absolute/report.md"]}]}`。kind 可用 question、report、proposal、artifact。用 options.file 或 spec.items[].files 登記附件，不可只在正文貼路徑。只附使用者要審閱的檔案，使用絕對路徑，勿放憑證。圖片、GIF、MP4、WebM、純文字與 Markdown 可在頁內閱讀，PDF 可下載，HTML 用隔離預覽開啟。
- 收到網頁回覆時用 `remind list` 查看 feedback 和待答項目，勿再登記同一次回答。直接輸入的「回覆」屬於討論，依內容回答、澄清或更新原題，不可當成同意、決定或執行授權。一般討論保留原題。若已有明確決定使整題失效，用 remind withdraw 指定題號與原因，再用 remind list 確認移除，不能只留言說不用回答。仍需授權的題目不可自行撤回。結束研究不授權採用建議。使用 `remind reply` 回答原題，傳 `options: {"id":"Q1","text":"答覆全文"}` 和 `spec: {"item":1}`。改題時在 spec 提供 title 和完整 brief。討論形成方案時可在原題改 kind 為 proposal，回覆說明變更及理由。執行授權須另提，僅能使用一次。只修訂單項時提供新版 content 或 files，項次從 1 開始。請使用者重新整理查看。不要索取、轉貼本機回覆連結。

## 執行範圍

v2 工作政策已有模擬測試，但完整多層原生流程、各供應商、控制交錯與壓縮恢復未全測。doctor 不提供這些認證；缺能力時如實回報，不能把設計文件中的目標功能當作現行介面。舊 v1 資料與免核可派工入口不支援，保留原資料，使用新狀態驗證。
