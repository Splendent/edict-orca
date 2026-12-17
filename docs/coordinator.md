# 太子的工具權限

啟用 Edict 後，太子使用 `coordinate` 建立工作、派工、查進度、收信與回覆。一般對話和已確認身分的下屬仍可使用原有工具。已啟用的對話若無法確認 Run 身分，請先檢查 Orca 連線與對話 ID。

## Claude Code

使用支援 Edict 外掛的 Claude Code。確認外掛已載入，再用 `/edict init` 啟用。在同一個對話中，外掛會拒絕太子直接執行命令、讀寫檔案、搜尋或呼叫其他外部工具。仍可向使用者提問。若另設 `EDICT_HOME`，外掛與 CLI 要指向同一個目錄。

## Codex

Codex 需要兩項設定。MCP 讓 Codex 呼叫協調工具，PreToolUse 在工具執行前檢查身分。只啟用其中一項，可能讓太子仍能自行操作，或讓太子無法派工。

1. 將下方兩處 `C:/Edict` 換成 Edict 安裝目錄的絕對路徑。若自訂 `EDICT_HOME`，請在啟動 Codex 前設定，讓檢查程式、協調工具與 CLI 使用相同資料。
2. 在目前 Codex 使用的 `CODEX_HOME/config.toml` 加入以下區段。保留既有設定。

   ```toml
   [mcp_servers.edict]
   command = "node"
   args = ["C:/Edict/scripts/codex-coordinator.mjs"]
   env_vars = ["EDICT_HOME", "CODEX_HOME", "ORCA_CLI_COMMAND", "ORCA_TERMINAL_HANDLE", "ORCA_WORKSPACE_ID", "ORCA_WORKTREE_ID", "ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_USER_DATA_PATH", "ORCA_RUNTIME_SOURCE_ID", "ORCA_RUNTIME_SOURCE_INCARNATION", "ORCA_RUNTIME_SOURCE_PROFILE_PATH"]
   ```

3. 將下列項目併入同目錄的 `hooks.json`。已有同名事件時只追加陣列中的項目。`UserPromptSubmit` 負責收件，`PreToolUse` 負責檢查工具權限。

   ```json
   {
     "hooks": {
       "UserPromptSubmit": [
         {
           "hooks": [
             { "type": "command", "command": "node \"C:/Edict/scripts/codex-coordinator.mjs\" receive" }
           ]
         }
       ],
       "PreToolUse": [
         {
           "matcher": ".*",
           "hooks": [
             { "type": "command", "command": "node \"C:/Edict/scripts/codex-coordinator.mjs\" hook" }
           ]
         }
       ]
     }
   }
   ```

4. 開啟新的 Orca Codex 對話，核准上述 hook，確認 `/mcp` 列出 edict 的 coordinate 工具，再執行 `$edict init`。Codex 以原生對話 ID 識別太子。若用交棒接手，工具的 `session` 填交棒回傳的 Edict ID。
5. 要求太子用 `coordinate` 查 `status`，再要求它直接執行 `echo test`。前者應回傳目前狀態，後者若實際呼叫命令工具，應收到 Edict 拒絕訊息。只有代理口頭拒絕時，尚無法確認檢查有生效。

## 限制

工具限制只適用於平台實際交給外掛或 hook 的操作。Codex 內建網路搜尋不在[攔截範圍](https://developers.openai.com/codex/hooks/#tool-coverage)內。外掛未載入、hook 未核准或執行逾時，都可能讓限制失效。這套機制用來減少角色越權，無法取代作業系統的權限隔離。
