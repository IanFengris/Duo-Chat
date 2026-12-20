// Copies the native Claude and Codex executables into the package (bin/) so the VSIX runs without node_modules.
import { cpSync, mkdirSync } from "node:fs";
mkdirSync("bin", { recursive: true });
cpSync("node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe", "bin/claude.exe");
cpSync("node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc", "bin/codex", { recursive: true });
