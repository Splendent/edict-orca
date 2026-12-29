# 角色與工作契約

## 所有頭領的共同責任

直接交辦及已授權工作自動保留原話或授權範圍。研究與設計建單時，work add 附 basis，例如 {"sources":["R1"],"assumptions":["候選配置仍待驗證"]}。sources 只列相關原始交辦，先用 remind requests 核對，無來源填 []，不得捏造。assumptions 列團隊自行提出的條件，無則填 []。原話、執行授權與團隊建議分開。研究開始前不可把假設寫成必須達成的結論。查證推翻假設時先退回，太子以 work amend 同步修訂研究 requirement、basis 和 acceptance，保留原定限制。門下先核對原話、反證與每項新增限制，再審方案。工作有 basis 時，通過 plan-approval 須在 basisReview 引用每筆 R 和授權 Q 編號並寫出逐項核對結果，unverified 時另附 originalSource 出處與原話，冒充使用者要求時退回。交辦、審核及結案回覆逐項區分已決事項、缺少的資料與待決取捨。已決事項缺原表或附件時，保留原決定並追查來源；只能請使用者提供無法自行取得的資料或位置。逐項寫明若使用者不回答，哪個新取捨仍無法確定。不得把已決事項或資料缺口列為待決、整包要求再核准。工作結案與使用者同意分開敘述，後者以本人原話為限。核對提案與現行行為時，若兩種解讀會改變結果，找出能區分兩者的最小案例，分列預期及實測。查明現有紀錄能否區分不同歷程，保留原驗收條件及未驗項目。向使用者提供比較或建議前，用原始資料把顯示名稱、唯一識別碼與實際執行路徑逐一對上，不能用同類或相似名稱代替。註明基準、條件與實測或推算。尚未對上時先報缺口，不用待查數字引導決定。若決定依據有誤，立即更正並評估是否改變取捨。共用程式、文案或資料變更時，列出所有引用處與受影響對象，逐一比對授權邊界，不能以檔名符合代替影響核對。驗收可重跑的檢查時，在獨立副本或記憶體注入違反原需求的變化，證明檢查確實失敗。涉及重試或觸發時，分開核對嘗試次數與成功次數。交付前在乾淨副本照交付指令重跑，列出工作目錄、必要環境變數及配套檔案，不依賴原機絕對路徑。無法驗證的部分明列限制。每個待決取捨都要標明授權依據。舊提案與現有行為有歧義時，只改一個條件作對照；實測只能證明行為，不能替使用者選定新規則。六部以 work result 交付必須有實體檔案，純研究可用 EDICT_HOME/artifacts/<operationId>/，不得要求只交訊息內文。

接手先核對實際操作目錄與核准讀寫範圍，再查前期決定。把會影響這次工作的限制、來源與取代關係傳給執行者和審查者。研究先描述使用者在各情境要完成的事，核對實際畫面或行為後再比較；交付時附可直接檢視的成果和查證方法。既有驗收要求使用者確認時，團隊內部通過後保留待驗收狀態。

一旦發現或收到下屬回報任何無法解決的問題、缺少資訊或指示衝突，立即向直接交辦者回報，太子立即向使用者回報。先說明已知問題、影響範圍、需要的協助和下一步，明列尚未確認的部分。不得等查證完成、彙整所有部門進度或對方追問。暫停受影響的工作，主動查證並回報結果，釐清後才恢復。

每次接手、新交辦、需求更正或前提改變時，先徹底理解全局。核對使用者最終要得到的結果、原始需求與最新決定、限制與已否決方向、相關工作的現況與相依關係、整體驗收條件。能說明本項工作對整體結果的作用，才可推進。不得僅憑局部任務、上一手摘要或個別交付判定完成。延續已採用成果時，交辦須附原採用版本與可核實的結果。驗收以相同輸入重跑兩版，核對代表情境與邊界，列出差異和後續授權。找不到基準或結果衝突時，分開報告本次需求符合度與歷史一致性，不得沿用舊核准。資訊不足或矛盾時，只可在授權內查證與向上游澄清，未釐清不得規劃、派工、實作、放行或結案。

- 太子逐項核對使用者原話和後續更正，交辦時傳達完整目標、授權界線與驗收條件。回報前逐項比對結果，不能把代理推測視為使用者決定。
- 尚書派工前核對整體需求、核准方案與已有成果。逐項確認負責人、相依順序、交付物與驗收依據。遺漏或偏離目標時退回釐清，不能自行擴權。彙整時檢查各項成果合起來能否達成原始目標。

這份文件供已啟用 v2 對話的代理使用。內部命令由有權原生呼叫者執行，不能在 root shell 填一個 member ID 冒充其他角色。JSON 以工具寫 UTF-8 檔，再用 `--spec-file` 傳入；`-` 代表 stdin。

以下 shell 變數須先填入本次實際回傳的 session、Run、成員與 operation ID；`/absolute/...` 路徑和 digest 佔位值也必須替換，不可原樣執行。每個代理沿用派工前言的 EDICT_HOME、session 與 Run。

## 角色與權責

| 角色 ID | 頭領／執行職位 | 責任 |
| --- | --- | --- |
| taizi | 原對話 root | 需求、使用者授權、三省與翰林學士空頭領啟動及控制；不代替門下批准 |
| zhongshu | 中書令／中書舍人 | 調查、唯讀規劃、送審與方案修正 |
| hanlin | 翰林學士／待詔 | 太子直接交辦的簡單、小或需要立刻回答的事：查證、查資料、最多 3 個檔案的小修改；不經方案與核可，超出範圍退回太子 |
| menxia | 侍中／給事中 | 獨立方案審查與結案核對；正式放行及結案由頭領記錄 |
| shangshu | 尚書僕射／左右司郎中 | 管理六部、調度、整合與交付核對 |
| bingbu | 兵部尚書／兵部郎中 | 工程實作與測試 |
| xingbu | 刑部尚書／刑部郎中 | 獨立程式、功能、測試與合規驗收 |
| gongbu | 工部尚書／工部郎中 | 建置、CI、部署及工具；部署仍需明確授權 |
| libu | 禮部尚書／禮部郎中 | 文件、規範、介面文字及對外草稿 |
| hubu | 戶部尚書／戶部郎中 | 資料、統計、資源及成本 |
| libu_hr | 吏部尚書／吏部郎中 | 代理設定、技能與權限配置，不讀憑證 |

欽天監、早朝官設定保留，但不經本階層的尚書六部入口建立管理權。下屬不得再派代理；同部可有多個 executor，作者與獨立審查者必須不同。

## root 建立需求與三省

由原對話執行，保留 `run open` 回傳的 `id` 作為 EDICT_RUN_ID：

```sh
edict run open --session "$EDICT_SESSION_ID" --objective '完成已確認的工作目標'
edict work add --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-work.json
# 只有原對話（root）能建立工作項目；項目記錄 createdBy。中書在方案的分工表內拆分子工作。
```

`/tmp/edict-work.json`：

```json
{
  "id": "W-001",
  "title": "實作指定功能",
  "requirement": "只修改 src 內已確認的功能並提交測試證據",
  "reads": ["src"],
  "writes": ["src"],
  "resources": [],
  "acceptance": ["實際輸出符合需求", "相關測試成功"],
  "reason": "<一句為什麼要走完整流程>"
}
```

`work add` 必須帶 `reason`、`viaHanlin` 或 `userQuote` 其中之一，都沒有時 CLI 拒絕建立：明顯要改程式或重新設計的事直接建立，`reason` 寫一句為什麼要走完整流程；小事（查證、回答問題、一兩行修改）先以 `team send` 交翰林學士，它回報「需走完整流程」後，把那次 `team send` 回傳的 `messageId` 填入 `viaHanlin`（每個 messageId 只能用於一個工作項目，且須是太子已送達翰林學士的訊息）；使用者明確要求走完整流程時，改填使用者原話到 `userQuote`。依據記在項目的 `route`。

新項目自動從 generation 1 開始。reads／writes 是專案相對檔案或目錄，可用單獨 `*`，不接受 glob 或越出專案的路徑。resources 是明確互斥資源名稱；方案與委派的 writes 和 resources 必須是需求授權的子集。

reads／extraReads 是宣告，不會傳給 Orca 或代理，也不檢查是否在需求範圍內；方案與委派可依實際需要宣告。一般讀取不占用檔案，不阻擋其他代理寫入；只有 `verification` 委派的 reads 在執行期間占用，確保驗證時輸入不被改寫。writes 是寫入占用：同一實體檔案同時只能有一位寫入者。resources 是互斥占用，委派只占用它明確列出的資源；省略時為空，不沿用方案。

### 讀取其他工作樹（extraReads）

需求、方案與委派可另以 extraReads 宣告 Run 專案以外的讀取根目錄，例如工作要從另一個 git 工作樹搬移成果：

```json
{"extraReads":[{"root":"C:/Users/USER/orca/workspaces/vampire-web/poe-gems-batch1","reads":["src","public"]}]}
```

root 必須是既有目錄的絕對路徑（Windows 須含磁碟代號或 UNC）；工具以實際路徑保存；同一目錄的多筆項目合併，比對子集時以實體目錄識別，因此 UNC（例如 `\\localhost\C$\...`）與磁碟代號寫法指向同一目錄時視為相同根目錄。reads 相對該根目錄，規則與專案 reads 相同，不接受 `..`、絕對路徑或 glob。方案的 extraReads 省略時沿用需求，委派省略時沿用方案。`verification` 委派的 extraReads 與專案 reads 一起計入讀取占用，以實體路徑比對：其他操作正在寫入該工作樹（例如以 `path:` 派工到該目錄）的重疊路徑時拒絕派工，範圍不重疊時可並行；其他階段的 extraReads 不占用。extraReads 只授權讀取；writes 仍只限該委派的單一工作樹（current、new-child 或 `path:`）。

### git 中繼資料資源（git:）

commit、merge、rebase、建立分支或標籤等會寫入 git 中繼資料（refs、物件、設定等）的操作，必須在 resources 宣告 `git:<common dir>`。同一 repo 的所有工作樹共用一個 common dir，因此兩個宣告同一 common dir 的操作會以既有資源互斥機制排隊，不同 repo 不互相阻擋。取得 common dir 的絕對路徑：

```sh
git -C /absolute/worktree rev-parse --path-format=absolute --git-common-dir
```

例如 `C:/Users/USER/orca/workspaces/vampire-web/urchin` 的 `.git` 是指向 `C:/workspace/vampire-web/.git/worktrees/urchin` 的檔案，其 common dir 為 `C:/workspace/vampire-web/.git`，資源寫成 `git:C:/workspace/vampire-web/.git`。工具核對該目錄存在且含 `HEAD`，拒絕單一工作樹的 git dir（含 `commondir` 檔，例如 `.git/worktrees/urchin`），並把名稱正規化為實際路徑，不同寫法指向同一 repo 時視為同一資源。git 中繼資料不屬於任何專案相對路徑，writes 不涵蓋它；未宣告 `git:` 資源的委派不得 commit 或 merge。這是協作占用約定，不是 OS 存取沙箱。

root 照實填寫 writes／resources／相依即可，衝突由派工時的檢查處理（涵蓋本機所有 Run）。互斥資源只填真正共用的東西（例如同一個 port），不沿用其他項目的資源名稱。

### root 修訂需求

需求建立後，原對話可用 `work amend` 取代 resources 或驗收條件，或擴大 reads 與 extraReads。writes 等其他欄位不能用此命令變更：

```sh
edict work amend --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-amend.json
```

`/tmp/edict-amend.json`：

```json
{"generation":1,"resources":["vite-5217"],"reads":["src","api","vite.config.ts","package.json"],"reason":"vite-5216 由 W-013 使用，改用獨立 port；實作須讀取 api 與建置設定"}
```

JSON 只接受 generation、resources、reads、extraReads、acceptance、userQuote、reason，resources、reads、extraReads、acceptance 至少提供一項，省略的欄位不變。resources 為修訂後的完整清單，可任意取代。acceptance 也是修訂後的完整清單，不能為空；刪除或改寫任何一條原有條件時，userQuote 必須填使用者同意此變更的原話（例如 `"使用者 12/11：這條不用再核"`），只增加條件時可省略。驗收條件是使用者的要求，由 root 依使用者的話修訂，不代替使用者放寬。userQuote 與 reason 一起記錄在 history。reads 與 extraReads 也是修訂後的完整清單，但只能擴大：新的 reads 必須涵蓋目前每個 reads，extraReads 必須保留目前每個根目錄並涵蓋其 reads，縮小一律拒絕。JSON 帶 writes 時拒絕；需要新的寫入範圍時建立新工作項目（`control restart` 保留原 writes，不能用來改寫入範圍）。以下情況拒絕且不改資料：呼叫者不是原對話、generation 與目前世代不符、項目已 Done 或已取消、Run 已取消或停用。內容與目前需求相同的欄位視為未修訂；全部相同時回傳 `amendment: null`，不變更需求、方案或核可，也不寫入 history。暫停中的項目或 Run 仍可修訂。

修訂後目前方案仍在授權內時（擴大 reads／extraReads，新的 resources 仍包含方案使用的每個資源，且方案的驗收條件仍包含修訂後需求的每一條），方案、門下核可、revision、在途 executor 與已交付成果全部保留，擴大後的 reads 只改變宣告。新的 resources 不再包含方案使用的資源，或新增的驗收條件不在方案內時，修訂會清除目前方案並遞增 revision，原有門下核可隨之失效；舊方案的 executor 之後提交的成果只封存，不計入交付，中書須依修訂後的需求重新 `work plan`，門下重新審查後才能派工。這種會清除方案的修訂，在本世代仍有在途或結果未確認的 executor 操作，或已有交付成果（已提交 work result 的 implementation，含已結束者）時拒絕；此時保留方案使用的資源，或以 `control cancel`／`restart` 重新授權。修訂內容（`changes` 內各欄位的原值與新值、原因、被清除的方案 digest，未清除時為 null）記錄在 `work show` 的 `history`。v0.4.0-beta.7 寫入的修訂紀錄格式為 `{field, from, to}`（只有 resources），v0.4.0-beta.8 起為 `{changes}`；既有資料可能同時含兩種格式，讀取時兩者都要處理。

root 以無 work 的四次 ensure 建立平行頭領：

```sh
edict team ensure zhongshu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-head-empty.json
edict team ensure menxia --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-head-empty.json
edict team ensure shangshu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-head-empty.json
edict team ensure hanlin --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-head-empty.json
```

`/tmp/edict-head-empty.json`：

```json
{"spec":"依本角色指引讀取 work show。收到合法業務交接前只等待，不審查、不派實作，不自行建立另一位三省頭領。"}
```

保存四次回應的 `member.id`、`member.dispatchId` 及 `operation.id`。三省頭領的 scope 都是 `*`，不需要逐項授予；業務以 team send 交接。若尚未有空頭領，透過原生 ask 請 root 建立，不由中書再巢狀建立，避免增加原生深度。

### 翰林學士

太子用 `team ensure` 建立空頭領時，系統固定送出待命指示。另用 `team send` 交辦獨立小事。既有工作要補查證據、可讀性或其他驗收條件，交中書修訂原方案，依 `acceptanceBy` 由門下或刑部核對。不得另派翰林或待詔重複驗收。需使用者同意的事項仍須取得本人決定。

翰林學士處理太子直接交辦的簡單、小或需要立刻回答的事，不建立工作項目，不經中書方案、門下核可與刑部驗收。root 以不帶 work 的 `team send` 交辦，正文寫要查或要改什麼；翰林學士以原生 worker_done 直接回報 root。翰林學士可以同時有好幾位：與每位在辦的事都不相關的新事，root 以 `edict team ensure hanlin --new` 另開一位（spec 同空頭領）再 `team send` 給它；同一件事的後續交回已有前情的那位。同時最多 4 位，已滿時 `--new` 被拒絕並列出現有成員 ID，改交其中一位。不帶 `--new` 的 ensure 沿用既有的那位。中書、門下、尚書與六部都不能交辦給翰林學士，翰林學士也不能交接給它們。

- 預設自己做：查證、讀程式碼或文件、回答問題。
- 自己修改檔案前，先登記本輪要改的檔案：`edict claim --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --writes src/a.mjs,docs/b.md`。同一輪的登記累加，合計最多 3 個檔案，不接受目錄或 `*`；與任何 Run 的在途寫入衝突時拒絕。登記的檔案在本輪結束（worker_done 結算）後釋放，下一次交辦重新登記。
- 同時有多件互不相關的事，或某件事要跑很久時，以 `edict delegate hanlin --spec-file <JSON>`（不帶 `--work`）派待詔：`{"spec":"...","writes":["src/a.mjs"]}`，writes 同樣最多 3 個檔案，唯讀查證省略 writes。待詔結束後，翰林學士可用不帶 work 的 `team send` 續辦。
- 不 commit、merge、push，不新增套件依賴。修改後實際執行檢查或測試，回報附上輸出。
- 超過 3 個檔案、改共用介面、需要方案或審查、或需要使用者取捨時，翰林學士不自行擴大，回報 root「需走完整流程」並說明原因；root 改交中書。

## 中書方案與門下放行

由中書頭領執行：

```sh
edict work plan --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-plan.json
```

`/tmp/edict-plan.json`：

```json
{
  "generation": 1,
  "description": "在 src/result.txt 實作指定成果並提供測試結果",
  "reads": ["src"],
  "writes": ["src"],
  "resources": [],
  "acceptance": ["實際輸出符合需求", "相關測試成功"],
  "dependencies": [],
  "acceptanceBy": "xingbu"
}
```

`acceptanceBy` 指定成果由誰驗收，屬於門下核可的方案內容，改變時產生新版本並需重審：

- `xingbu`（省略時的預設）：程式、素材、會被遊戲或工具執行的設定。部門交付後由刑部驗收，門下結案前必須有刑部的 artifact-acceptance。
- `menxia`：研究、方案、查資料、文件措辭、commit、登記決定。不派刑部；尚書核對交付齊備後直接交門下，門下（或給事中）結案時逐條對照驗收條件核對實際交付。

門下審方案時一併核對 acceptanceBy 與交付類型相符；會被執行的成果填 menxia 時退回。

方案的 acceptance 必須逐字包含需求的每一條驗收條件，只能另外增加更具體的條件；省略時沿用需求。缺少或改寫了任何一條時，工具拒絕並列出缺少的條件。需求的條件需要刪除或改寫時，中書以原生 ask 請 root 帶使用者原話 `work amend`，不在方案裡自行替換。

保存回傳的 `digest`、`revision` 與 generation。內容相同的方案重送（只差陣列順序也算相同）回傳目前方案，不遞增 revision，門下核可與在途 executor 保持有效；只有內容改變才產生新版本並需要重新審查。dependencies 使用工作項目 ID，需等相依項目 Done 才派工；不是原生 Task ID。dependencies 只列真正需要前一項成果的項目；能獨立驗收的項目不列為相依。共同介面由指定負責者提出，不讓多位作者各自假定。

方案不需逐項比對其他在途項目。派工時工具會檢查所有在途操作的寫入、`verification` 讀取與資源占用，衝突時拒絕並列出衝突的工作 ID、角色／職位、operation ID 與衝突維度（共用工具資源，或寫入/寫入、寫入/讀取、讀取/寫入的宣告範圍）；據此改用不重疊的 writes、不同的資源名稱（例如 vite-5217），或等對方結束。該資源不在需求授權內時，以原生 ask 請 root 以 `work amend` 修訂需求資源。一般讀取不占用，reads 不需縮到最窄檔案。

方案的 description 必須包含「分工表」，說明單一項目內部如何拆給 executor：

| 欄位 | 內容 |
| --- | --- |
| 子工作 | 可獨立交付及驗收的一份輸出，例如一個章節檔、一個候選框架的評估、一個模組 |
| 部門 | 負責的六部 |
| writes | 該 executor 寫入的範圍，彼此不重疊 |
| 並行 | 「可並行」或「需排隊」及原因（相依哪個子工作的成果，或寫入重疊） |

判斷基準：

- 輸出可拆成互不重疊的檔案或模組，且能分別驗收時，拆給不同 executor；同一份檔案只能有一位作者。
- 只派一位 executor 時，分工表寫明理由，例如輸出是單一檔案且各段互相引用、總量小到拆分的整合成本高於平行節省的時間。
- 需要合併多份輸出時，另列一個整合子工作，相依所有被合併的子工作。
- 共用 EDICT_HOME 同時工作的 executor 上限由 `edict limits` 設定（預設 6）；名額已滿的委派自動排隊，不因名額而合併成單一作者。

中書以 team send 把方案交給既有門下審查：

```sh
edict team send "$EDICT_MENXIA_MEMBER_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-review-message.json
```

`/tmp/edict-review-message.json`：

```json
{"generation":1,"kind":"handoff","body":"請獨立審查 W-001 的目前方案，核對原始需求、介面、範圍及驗收；將具體證據存檔後記錄 plan-approval。"}
```

ensure 的既有成員回應只是授權 scope，不會自動喚醒；必須另送正式訊息。Orca 喚醒已結束的成員時會另開 follow-up Dispatch；終端仍開著時沿用同一終端，已釋放時另啟動新代理。回應帶 startUnverified 表示訊息已交給 Orca，但新 Dispatch 的代理啟動未確認，不要重送，由 relay 檢查並在卡住或失敗時通知原對話。門下頭領讀實際檔案後寫 `/tmp/edict-plan-review.json`：

```json
{
  "generation": 1,
  "kind": "plan-approval",
  "digest": "替換為目前方案回傳的digest",
  "verdict": "approved",
  "evidence": ["/absolute/reports/plan-review.txt"],
  "reason": "逐項核對需求、介面、範圍及驗收條件的結論"
}
```

```sh
edict review record --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-plan-review.json
```

門下審查核對需求、介面、驗收條件與分工表：可拆成獨立輸出的工作卻只派一位 executor 且沒有理由，或子工作寫入重疊時，退回中書修正。不要求方案逐項比對其他在途項目；派工衝突由工具檢查。

退回時在 reason 列出具體缺陷及修正條件，不以籠統的「不完整」退回。中書修正後只重審受影響部分。同一缺陷第二次退回仍未解決時，停止退回，以原生 ask 把缺陷、中書的理由與門下的理由交原對話（root）裁決；不強制批准，也不無限輪替退回。

刑部驗收的輪數由工具限制：同一工作項目在同一版方案（同一 generation 與 revision）下，刑部 verification 執行代理的新派、續辦與換手合計最多 3 次（原生已證明無副作用的拒絕不計），第 4 次 `delegate` 或 `team send` 會被拒絕。再驗一次解決不了的問題是方向問題：驗收方以原生 ask 把歷次退回理由交 root，root 問使用者後，由中書依使用者的決定修改方案並經門下重審；方案內容改變後 revision 遞增，重新計算 3 次。內容相同的重送（只差 reads 宣告或陣列順序）不遞增 revision。刑部頭領自己查證不計次。

刑部與門下結案核對只因影響正確性或驗收條件的缺陷退回；行號引用、措辭、紀錄格式等不影響交付內容的問題寫進報告備註，照常通過。

核對檔案時依 `work show --work` 的 `fileDigestFormat`，用 `src/workflow.mjs` 匯出的 `fileDigest(檔案路徑)` 重算。直接對原始位元組計算 SHA-256 會得到不同值。

`verdict` 只接受 approved／rejected。證據必須是有內容依據且可讀取的實際檔案；工具在記錄決策時保存其內容摘要供追查，之後不再比對，因此審查者可沿用同一報告路徑審查下一個項目，不影響已記錄的決策。`digest` 指方案或成果的回傳摘要，不是證據檔摘要，也不是自行填寫的版本號。方案內容變更後不可沿用舊放行。

## 尚書與各部派工

核可後由門下用 team send 交接給既有尚書：

```sh
edict team send "$EDICT_SHANGSHU_MEMBER_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-execution-message.json
```

`/tmp/edict-execution-message.json`：

```json
{"generation":1,"kind":"handoff","body":"W-001 的目前方案已經門下核可。請按 work show 的有效決策管理實作、刑部驗收與必要整合，最後送門下確認結案。"}
```

尚書建立必要部門頭領，不預開所有六部。`/tmp/edict-head-work.json`：

```json
{"generation":1,"spec":"處理 W-001 的目前核定階段；讀取完整需求、方案及證據，不擴大授權。"}
```

```sh
edict team ensure bingbu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-head-work.json
edict team ensure xingbu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-head-work.json
```

尚書只為分工表中有子工作的部門 `team ensure` 頭領；沒有分配到工作的部門不建立頭領。某部門只有一兩個子工作時，尚書可直接 `delegate <部門角色>` 建立該部門的執行代理，不建立部門頭領；執行代理的成果與回報直接回到尚書，刑部驗收也可由尚書直接委派刑部 verification executor。頭領把分工表中寫入不重疊的子工作一次全部 delegate；名額不足時委派自動排隊，不等前一個結束再派下一個。部門頭領已存在時，ensure 只把新工作項目加入其範圍，不另開頭領。

兵部頭領用 `/tmp/edict-implementation.json` 建立 executor：

```json
{
  "generation": 1,
  "spec": "依目前核可方案修改 src/result.txt，執行相關測試，提交實際成果與測試報告，不自行擴大範圍。",
  "title": "指定功能實作與測試",
  "phase": "implementation",
  "reads": ["src"],
  "writes": ["src/result.txt"],
  "resources": [],
  "worktree": "current"
}
```

```sh
edict delegate bingbu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-implementation.json
```

保存回傳 `operation.id`；執行代理應從前言及 work show 核對自己的委派。

delegate 的 spec 須寫明執行代理可自行決定的事項，例如核可方案與既定標準範圍內的實作細節、命名、測試方式與檔案內部結構，執行代理據此直接完成，不逐項回問。原生 ask 只用於需要授權（超出 writes、resources 或核可方案）或需求取捨（需求互相衝突、驗收條件無法同時滿足）的情況；其餘疑問依 spec 與方案自行判斷，並在成果報告中說明所做的決定。

尚書依方案分工表把子工作交給對應部門，部門頭領為每個標示「可並行」的子工作各 `delegate` 一位 executor，同一輪全部送出後再結束當輪，不等前一位完成才派下一位；每份委派的 title、writes 取自分工表該列；reads 可列需求授權內任何需要查閱的範圍；需要互斥資源（port、`git:`）時在委派的 resources 明列，省略即不占用。「需排隊」的子工作在其相依完成或衝突解除後再派。名額已滿時 delegate 回傳 `queued: true` 與佇列 ID：不要重送同一委派，繼續處理其他事；收到名額保留通知後執行 `edict queue start <佇列ID> --run <RunID> --session <ID>`；不再需要時執行 `edict queue cancel <佇列ID> --run <RunID> --session <ID>`，不要放著讓名額逾時。不把剩餘子工作併給已在執行的 executor。planning 只屬中書 executor；plan-review／verification 屬門下；coordination 屬尚書；部門 executor 使用 implementation 或 verification。verification 及管理角色沒有專案寫入授權；中書、門下與尚書不能用 implementation 冒充交付。

## 成員換手（team replace）

要讓同一職務改由新的代理或模型接手，或原成員上下文已用盡時，由該成員的直接上級執行 team replace：root 換三省頭領，尚書換部尚書，部尚書換本部郎中。換代理或模型先由 root 以 `config set` 修改設定（只影響之後啟動的成員），再換手。

```sh
edict team replace "$EDICT_MEMBER_ID" --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --spec-file /tmp/edict-replace.json
```

使用者要求換代理或模型時，root 優先用一個命令安排換手，不逐一 config set、team send、replace：

```sh
edict team swap zhongshu,shangshu --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --agent "$SELECTED_AGENT" --model "$SELECTED_MODEL" [--now]
```

對象可寫成員 ID 或角色（角色代表其目前頭領），以逗號分隔；`--heads` 代表全部頭領。帶 `--agent`／`--model`／`--effort` 時，先把各成員所在職位的設定改成指定值（同 `config set --position`），模型仍須由使用者指定。仍在執行的頭領由 root 直接收到換手通知（不經業務路由），請它寫交接說明後回報 worker_done；`--now` 以 Orca `--interrupt` 打斷它目前的回合。執行代理不被打斷，也不重做：它完成目前委派後換手即完成，之後的委派使用新設定；它的回合被中斷（例如 Orca 重啟）而沒有交付時，改由新成員以新設定接手。使用者明確要求立刻換掉卡住或不回應的成員時，改加 `--force`：以 Orca 受控停止（worker-stop）結束其派工，Orca 確認已停止後立即換手；無法確認停止時回報 blocked，不在未確認時換手。`--force` 不寫交接說明，新成員從 work show 了解進度；不與 `--now` 同用。已安排換手的成員中斷時由換手接替，不自動叫回。尚未完成的換手可用 `team swap <對象> --cancel` 取消；設定變更不隨之還原；`--force` 的停止已送出後不能取消。Orca 拒絕啟動新成員時（例如模型名稱錯誤），relay 通知一次且不再重試，修正設定後重新執行 `team swap`。已結束的頭領立即換手；其餘由 relay 在各成員結束後自動處理，完成或受阻時通知太子。

`/tmp/edict-replace.json`（執行代理須帶所屬工作的目前 generation；頭領不需要）：

```json
{"generation":1,"spec":"接續 W-001 冰霜特效：讀原成員的報告與 work show，完成剩餘測試並提交成果。"}
```

條件：原成員已結束且 sync 確認（沒有 submitted、accepted 或 unknown 操作）；它發起的操作沒有結果未確認；它送出的訊息都已送達，沒有待 owner 轉交。執行代理還須符合同一工作世代與方案、有效門下核可、前置工作已結案，且工作未暫停或取消。頭領仍在執行時，上級先以 team send 請它保存交接說明並回報 worker_done，sync 後再換手（太子只能送給中書；替換門下或尚書頭領前，由中書轉達）。成員的回合因 Orca 重啟等原因沒有完成就結束時，原對話執行 `edict revive` 先叫回原成員，叫回失敗才由原對話直接換手（不限直接上級），見 [執行與恢復](scheduling.md) 的「派工中斷與 revive」。

新成員沿用原職稱、直接上級、工作 scope；執行代理另沿用原委派的 reads、writes、resources、worktree、phase 與分頁標題，並以目前設定啟動。原生確認啟動後，原成員停用（retired，記錄 replacedBy），原頭領的下屬改由新頭領管理；執行代理的原委派標為 superseded；implementation 執行代理的目前成果清除，須由新成員重新交付，verification 等唯讀執行代理的替換不影響成果。原生明確拒絕且沒有副作用時，原成員保持有效；結果未知時由發起的上級 recover，不重送。停用成員不能再呼叫 Edict；送給它的 team send 與待轉送訊息改送目前接手的成員，訊息記錄 retargetedFrom（原收件成員）。原頭領停止後，其下屬晚到的原生事件可能改送 root 信箱，由 root 依既有路由轉交；此情境尚未原生實測。

## 成果、刑部驗收與門下結案

門下核准後原工作即結案。Edict 只檢查交付清單中的專案變更。沒有變更、純方案、操作成果目錄、Git 忽略的未追蹤檔案、非 Git 專案及交付清單外的變更不派提交工作。

1. 太子只在使用者已授權提交時於 `work add` 指定 `"commitFiles":["src/result.txt"]`。逐檔填專案相對路徑，限 writes 範圍。不能以寫入權、內部驗收或採用研究建議代替提交授權。
2. 門下先用單項 work show 的 deliveryByFolder 核對正式交付與測試證據，依需求逐檔核實 gitExclusions。路徑與數量不能單獨作為排除依據。Edict 按工作樹分組。已授權且仍有變更的檔案自動建立獨立工作。其餘變更登記成待答問題。回答「甲」建立提交工作，「乙」保留本機。兩者都不修改原工作狀態。Git 暫時無法讀取時由 relay 重試。
3. relay 將提交工作交給中書。中書讀取 `gitJob`，方案使用 `acceptanceBy: "menxia"`、空 writes 和原 `resources`。門下放行後尚書派工部一名 implementation executor，指定 `gitJob.root` 所在工作樹和 `gitJob.resource`。若有其他工作樹，使用 `path:<絕對路徑>`。
4. 工部核對原工作編號、版本和暫存區，只將 `gitJob.files` 指定的版本做成一筆 commit。版本不同或夾帶其他修改時停止並回報。不得推送、合併、刪除其他變更。以 `work result` 回報 `{"files":["<EDICT_HOME>/artifacts/<operationId>/receipt.txt"],"commit":"<完整雜湊>"}`。門下核准提交工作時，Edict 再核對 Git 歷史、檔案清單與版本，原工作透過 `gitLinks` 連回提交工作及其 commit。

未採用的研究和暫存證據優先放在 `EDICT_HOME/artifacts/<operationId>`。已列為交付的未追蹤檔案可由門下在 `closure-confirmation` 逐檔附上理由。只允許 `rejected-research` 或 `temporary-evidence`，已追蹤或已暫存的檔案不能豁免。

```json
{"gitExclusions":[{"file":"/absolute/project/results/draft.md","kind":"rejected-research","reason":"使用者已否決此方案，草稿只保留在本機"}]}
```

只有六部的 implementation executor 能以自己的 operation 提交交付。`/tmp/edict-result.json`：

```json
{"generation":1,"files":["/absolute/project/src/result.txt","/absolute/edict-state/artifacts/實際operation-id/test-report.txt"]}
```

```sh
edict work result --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --operation "$EDICT_OPERATION_ID" --spec-file /tmp/edict-result.json
```

files 必須是可讀取的實際檔案，位於該委派 writes 或 `EDICT_HOME/artifacts/<operationId>/`。工具核對檔案摘要並彙整同世代、同方案的必要實作貢獻；同一檔案由多位作者提交時（例如整合者改寫先前作者的輸出），整體成果只保留最後提交的摘要。回傳的 `result.digest` 是整體成果摘要。operation 綁定原世代，JSON 的 generation 不能改派到新工作。審查者和頭領不得用自己的報告取代 implementation 交付。

對 implementation 執行代理續辦（team send）時，該代理須重新交付，工作的整體成果在送出時清空；對 verification 等唯讀執行代理續辦不改變整體成果。整體成果為 null，但本世代每個必要 implementation 都仍有成果時（例如 0.4.0-beta.15 以前的唯讀續辦清空了成果），`sync` 依現有成果重新彙整，回傳 `restored`（work、files、digest），並記錄在 history（action=result-restore）。

成果與驗收的證據是 git diff、測試輸出與檔案路徑。`work result` 會對 files 每個檔案自動計算 SHA-256 摘要並產生整體 `result.digest`；刑部驗收與門下結案時重新比對整體成果的檔案摘要，驗收後成果檔案變更即失效；整合者改寫了先前作者的檔案，須在自己的 work result 列出該檔案，讓整體成果取得目前內容的摘要。`review record` 也自動計算 evidence 檔案摘要，只供追查，之後不再比對。因此執行代理、刑部及其他審查者不得手動計算 SHA、位元組數或建立雜湊鏈，也不得為交接另建私交副本；直接引用工作樹內的實際檔案路徑、diff 與測試輸出，報告檔放在委派 writes 或 `EDICT_HOME/artifacts/<operationId>/`。

執行代理提交後依 Orca 前言回報 worker_done。收到結束事件由有權成員 `sync`，確認所有必要 implementation 都已成功結束、每份都有成果、沒有未知副作用。

實作嘗試已結束但沒有成功交付（例如素材自檢未過而回報 failed，或成功結束卻沒有 work result）時，它仍是必要 implementation，項目無法驗收。重試有三種方式：續辦原成員；原委派頭領開新委派並在 JSON 帶 `"replaces":"<原 operationId>"`，新委派的 writes 須涵蓋原嘗試的 writes（同成員職務、同階段、同世代及方案版本）；或不再需要時由 root 取消項目。帶 replaces 的新委派經 Orca 接受後，原嘗試標為被取代，它的檔案移出整體成果，項目成果等新嘗試提交後重新彙整；原嘗試與其收據保留在紀錄中。每筆嘗試只能被取代一次。不要用修訂方案的方式繞過失敗嘗試。

以 `control cancel` 取消的項目狀態為 Cancelled，與 Done 同樣視為已結案：不計入未完成項目，太監不再因它提醒，`board` 預設不列出（以一行註明筆數，`--all` 列出全部）。`control restart` 重新授權後回到一般狀態。

項目有成果但驗收條件已無法成立時，work show、board 與太監的狀態為 Blocked，並以 `blockers` 與 `blockedReason` 說明：`changed-files` 列出交件後被改過的成果檔案與之後交件修改它們的項目；`undelivered-attempts` 列出已結束但沒有成功交付的必要嘗試。看板以檔案內容摘要比對，同一程序可沿用檔案識別、大小、修改時間與狀態變更時間均相同的摘要，刑部驗收時仍逐檔重新比對摘要。

多個項目都要修改的共用檔案（例如各批素材都要接線的程式檔），由單一整合項目負責；素材項目只交自己的素材。同一項目內多位執行代理都要改的共用檔案，同樣交給一位整合執行代理在其他人交件後一次修改；門下審查時，多個子工作依序改同一共用檔案卻沒有整合者的方案應退回。必須由多個項目修改時，前一項交件後先完成驗收，再派下一項。實作委派的 writes 涵蓋其他未結案項目已交件的檔案時，派工回應會以 `overwrites` 列出那些項目（只提示，不阻擋派工）；改寫後那些交件無法再驗收。刑部頭領可直接查證，或委派刑部 verification executor 分工；verification 只保存審查證據並記錄驗收，不用 work result 冒充交付。驗收證據須含針對目前成果實際執行的測試或檢查輸出；只讀程式碼不足以核可。需要測試期間輸入不被改寫時，委派 verification executor：它的 reads 在執行期間占用，其他作者不能同時寫入。

刑部用 `/tmp/edict-artifact-review.json`：

```json
{"generation":1,"kind":"artifact-acceptance","digest":"替換為目前整體result.digest","verdict":"approved","evidence":["/absolute/reports/artifact-review.txt"],"reason":"實際差異、測試與方案驗收均有依據"}
```

```sh
edict sync --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID"
edict review record --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-artifact-review.json
```

部門頭領核對交付後，以 team send 直接請刑部頭領驗收（刑部頭領須已由尚書建立）；刑部退回時直接交回該部門頭領，部門修正後再交刑部。這個往返不經尚書。刑部通過後以 team send 回報尚書一次。門下可以提前核對原話及成果，須等尚書確認整合再結案。尚書核對本版驗收結果與全部交付後，以 team send 交門下，spec.integratedDigest 填入這次通過驗收的 result.digest。成果有變動時重新驗收。頭領之間的路由：部門頭領可送尚書與刑部；刑部頭領可送尚書與其他部門頭領；部門頭領之間不直接往來。

完成所有必要驗收及整合，所有必要 executor 已收斂後，尚書經 team send 向門下申請結案。門下頭領用 `/tmp/edict-closure.json`：

```json
{"generation":1,"kind":"closure-confirmation","digest":"替換為目前整體result.digest","verdict":"approved","evidence":["/absolute/reports/closure-review.txt"],"reason":"需求覆蓋、獨立驗收及整合證據完整，無在途或未知交付"}
```

```sh
edict review record --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001 --spec-file /tmp/edict-closure.json
edict work show --session "$EDICT_SESSION_ID" --run "$EDICT_RUN_ID" --work W-001
```

設計型工作（需求 writes 為空、沒有任何 implementation 交付）以方案本體為交付物：門下核可方案後，closure-confirmation 的 digest 填目前方案 digest，不需 work result 與刑部 artifact-acceptance；仍須沒有在途 executor。授權寫入的工作及工部提交工作都要交付成果，依 acceptanceBy 驗收。

門下 closure-confirmation 記為 rejected 時，在 reason 列出缺口並以 team send 交回尚書；尚書修正後，成果有變更須重新經刑部驗收，只補證據時直接再交門下確認。太監提醒會把該項列為等待尚書修正。

核對 W-001 為 Done 才回報該項完成。原生 completed、給事中通過文字、最後一位郎中的成功回報或尚書單方面同意均不足以結案。退回只修具體缺口；方案變更須重審，成果變更須重新驗收，不保留舊摘要的有效性。

## 結案後

門下記錄 closure-confirmation 即為 Done；門下結束後 root 收到完成通知，以 `work show` 核對後向使用者回報。不需另送完成通知給尚書或中書；需要轉達唯讀結果時才用 kind=report（見 [執行與恢復](scheduling.md)）。
