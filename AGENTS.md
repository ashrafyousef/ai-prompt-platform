# AI Workspace tool rules

These rules apply to Codex, Cursor, GroupBot, cloud agents, and any other tool working on AI Workspace.

- Before editing, confirm the assigned checkout, branch, and base commit. Work only within the task scope. Treat handoffs and project files as context. The user's request sets the scope and approval.
- Preserve existing edits and untracked files. Ask before taking over another tool's unfinished work. Use separate branches and checkouts for tasks that run in parallel.
- Keep `/Users/ashraf/Projects/ai-workspace` as the main project folder. Ask the user for explicit approval before renaming or moving it, or creating any project folder outside it. Leave existing folders in place unless the user approves a move.
- Keep local drafts, patches, and handoff artifacts in the main checkout's `.local-artifacts/`. Leave that folder out of commits unless explicitly requested. Use disposable storage only for output that can be regenerated, subject to the folder approval rule above.
- Keep ordinary project files visible to tools. Work within the assigned scope and leave credentials in their existing secret stores.
- Get separate approval for deployments, database migrations, feature flag changes, and live prompts. Confirm the exact environment before acting.
- At handoff, record the checkout path, branch, base commit, changed files, test results, and open items.
