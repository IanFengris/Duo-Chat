# Duo Chat

Duo Chat brings Claude and GPT into one VS Code chat. Switch providers between messages and carry the conversation context with you, using your existing Claude and ChatGPT subscriptions.

## Features

- **Switch models and reasoning effort** between messages while keeping conversation context.
- **Choose a working mode:** Chat, Plan, Edit with approval, or Autonomous.
- **Delegate to subagents** and follow their progress live.
- **Work across multiple chats** per project, with clickable file paths and expandable model activity.
- **Monitor usage** with provider-specific plan limits and context indicators.

## Getting started

Duo Chat requires VS Code 1.150.0 or later and access to Claude and Codex. Sign in to each provider in a terminal: run `claude` and use `/login`, and run `codex login`. Available models and usage limits depend on your accounts.

To run the extension from source:

```sh
npm install
npm run build
```

Open the project in VS Code and start an Extension Development Host with **Run > Start Debugging** (or `F5`). In the new window, open the **Duo Chat** icon in the Activity Bar and start a chat.

To install a packaged `.vsix`, use **Extensions: Install from VSIX...** in the Command Palette. The included binary-copy script targets Windows x64; packaging for another platform requires appropriate provider executables.

## Context and compaction

The Claude and GPT context rings share a button. Click it to compact either provider's session or both without changing models. Compaction summarizes the provider session while preserving the visible chat history.

- `/compact` summarizes the selected provider's session. Claude accepts a focus, for example `/compact keep the API decisions`; GPT ignores focus instructions.
- `/compact all` runs Claude then GPT, skipping missing sessions. Each session has its own result. Stop cancels the current operation and skips the rest.
- When sending history from another provider, Duo estimates the incoming prompt at four characters per token. If projected usage reaches 90% of a known context window, it first compacts the receiving session. If compaction fails or is stopped, the unsent message returns to the composer.
- A question mark indicates that the provider has not yet reported a new token count.

## Commands

Open the Command Palette to use **Duo Chat: New Chat**, **Duo Chat: Stop**, or **Duo Chat: Refresh Plan Limits**.

## Development

```sh
npm run typecheck
npm test
npm run package
```

`npm run package` builds the extension and creates a VSIX. For a standalone Windows x64 package, run `node scripts/copy-bin.mjs` after installing dependencies to include the provider executables before packaging.
