# Duo Chat
Claude and GPT in one chat inside VS Code, using your Claude and ChatGPT subscriptions.

- Switch models (and their reasoning effort) between messages; the context is handed over.
- Modes: Chat, Plan, Edit with approval, Autonomous.
- Subagents: the main model can delegate tasks to other models; their progress is shown live.
- Expandable thought process, plan usage limits, clickable file paths, several chats per project.

The Claude and GPT rings share one button. Click it to compact Claude, GPT, or both without changing models. Compaction summarizes a provider’s session while keeping your visible chat history intact.

- `/compact` summarizes the selected provider. Claude accepts a focus such as `/compact keep the API decisions`. GPT ignores focus instructions.
- `/compact all` runs Claude then GPT, skipping missing sessions. Each session has its own result. Stop cancels the current operation and skips any remaining session.
- When you send a message with history from another provider, Duo estimates the incoming prompt at four characters per token. If the projected usage reaches 90% of a known window, Duo first compacts the receiving session. If this fails or you stop it, the unsent message returns to the composer.
- A question mark means the provider has yet to report a new token count.
