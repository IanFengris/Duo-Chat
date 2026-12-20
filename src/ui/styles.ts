// CSS as a string so the CSP can allow it via nonce.
export const CSS = `
html, body { height: 100%; margin: 0; padding: 0; }

body {
  --duo-border: var(--vscode-panel-border, transparent);
  --duo-muted: var(--vscode-descriptionForeground, var(--vscode-foreground));
  --duo-surface: var(--vscode-editor-background, var(--vscode-sideBar-background));
  --duo-radius: 8px;
  font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, sans-serif);
  color: var(--vscode-foreground);
  background: var(--vscode-sideBar-background);
}

body:is(.vscode-dark, .vscode-high-contrast) { color-scheme: dark; }

#app { display: flex; flex-direction: column; height: 100%; }

#chat-bar {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px 12px 0;
  border-bottom: 1px solid var(--duo-border);
}

#chat-bar > button { flex: none; white-space: nowrap; }

#chat-tabs {
  display: flex;
  flex: 1;
  gap: 4px;
  min-width: 0;
  padding: 2px 2px 6px;
  overflow-x: auto;
  scrollbar-width: thin;
}

.chat-tab {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  max-width: 100%;
  border: 1px solid transparent;
  border-radius: 5px;
  color: var(--duo-muted);
}

.chat-tab:hover { background: var(--vscode-list-hoverBackground, var(--duo-surface)); color: var(--vscode-foreground); }
.chat-tab.current {
  background: var(--vscode-list-inactiveSelectionBackground, var(--duo-surface));
  color: var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground));
  border-color: var(--vscode-focusBorder, var(--duo-border));
}

.chat-tab button { background: transparent; color: inherit; border: 0; }
.chat-tab button:hover:not(:disabled) { background: transparent; }
.chat-tab-select { display: flex; align-items: center; gap: 5px; min-width: 0; max-width: 22ch; padding-inline-end: 2px; }
.chat-tab-select > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-tab-close {
  min-height: 22px;
  padding: 0 6px;
  opacity: 0;
  font-size: 1.1em;
  line-height: 1;
}
.chat-tab:is(:hover, :focus-within, .current) .chat-tab-close { opacity: 0.7; }
.chat-tab .chat-tab-close:hover:not(:disabled) { opacity: 1; color: var(--vscode-errorForeground); }
.chat-tab:is([data-status="busy"], [data-status="approval"]) .chat-tab-select::after {
  content: "";
  flex: 0 0 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--vscode-progressBar-background, currentColor);
}
.chat-tab[data-status="approval"] .chat-tab-select::after { background: var(--vscode-editorWarning-foreground, currentColor); }

#top {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 8px;
  padding: 10px 12px 8px;
}

#top label {
  display: grid;
  gap: 4px;
  flex: 1 1 94px;
  min-width: 0;
  color: var(--duo-muted);
  font-size: 0.9em;
}

#top select {
  width: 100%;
  min-width: 0;
  min-height: 32px;
  padding: 5px 9px;
  border: 1px solid var(--vscode-dropdown-border, var(--duo-border));
  border-radius: 6px;
  background: var(--vscode-dropdown-background, var(--vscode-input-background));
  color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
  font-size: var(--vscode-font-size, 13px);
  text-overflow: ellipsis;
  cursor: pointer;
}

#top select:hover { border-color: var(--vscode-inputOption-hoverBackground, var(--duo-muted)); }
#top select:focus-visible { outline-offset: 1px; }

@supports (appearance: base-select) {
  #top select, #top select::picker(select) { appearance: base-select; }

  #top select::picker-icon {
    flex: none;
    color: var(--duo-muted);
    font-size: 0.8em;
  }

  #top select:open::picker-icon { rotate: 180deg; }
  #top select:open { border-color: var(--vscode-focusBorder); }

  #top select::picker(select) {
    min-width: min(13.5rem, calc(100vw - 24px));
    max-width: calc(100vw - 24px);
    max-height: min(18rem, 55vh);
    margin-block: 4px;
    padding: 4px;
    border: 1px solid var(--vscode-dropdown-border, var(--duo-border));
    border-radius: var(--duo-radius);
    background: var(--vscode-dropdown-listBackground, var(--duo-surface));
    color: var(--vscode-dropdown-foreground, var(--vscode-foreground));
    box-shadow: 0 4px 14px var(--vscode-widget-shadow, #0003);
    overflow: auto;
  }

  #top optgroup {
    padding: 3px 4px;
    color: var(--duo-muted);
    font-size: 0.85em;
  }

  #top optgroup + optgroup {
    border-top: 1px solid var(--duo-border);
    margin-top: 3px;
  }

  #top option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 4px;
    color: var(--vscode-dropdown-foreground, var(--vscode-foreground));
    font-size: var(--vscode-font-size, 13px);
    white-space: normal;
    overflow-wrap: anywhere;
    cursor: pointer;
  }

  #top option:checked {
    background: var(--vscode-list-inactiveSelectionBackground, var(--vscode-list-hoverBackground));
    color: var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground));
  }

  #top option:is(:hover, :focus-visible) {
    background: var(--vscode-list-hoverBackground, var(--vscode-input-background));
    color: var(--vscode-list-hoverForeground, var(--vscode-foreground));
    outline-offset: -1px;
  }

  #top option::checkmark { order: 1; }
}

#auth {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 0 12px 10px;
  border-bottom: 1px solid var(--duo-border);
  color: var(--duo-muted);
  font-size: 0.85em;
  max-height: 28vh;
  overflow: auto;
  overflow-wrap: anywhere;
}

.accounts { display: grid; gap: 3px; flex: 1; min-width: 0; }
.account-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding-inline-start: 12px;
  position: relative;
}
.account-head::before {
  content: "";
  position: absolute;
  inset-inline-start: 1px;
  top: calc(50% - 2.5px);
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.account-head.ok::before { background: var(--vscode-testing-iconPassed, currentColor); }
.account-head.bad { color: var(--vscode-errorForeground); }
.account-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.rings { display: inline-flex; flex: none; gap: 10px; }
.ring { display: inline-flex; align-items: center; gap: 2px; cursor: default; font-size: 0.85em; }
.ring svg { width: 16px; height: 16px; rotate: -90deg; overflow: visible; }
.ring circle { fill: none; stroke-width: 2.25; }
.ring-track { stroke: currentColor; stroke-opacity: 0.3; }
.ring-fill { stroke: var(--vscode-progressBar-background, var(--vscode-focusBorder)); stroke-linecap: round; }
.ring.warn .ring-fill { stroke: var(--vscode-editorWarning-foreground, orange); }
.ring.high .ring-fill { stroke: var(--vscode-errorForeground, red); }
.ring.loading svg { opacity: 0.4; }
.ring-label { opacity: 0.8; }
.ring-pct { margin-inline-start: 2px; font-weight: 600; font-variant-numeric: tabular-nums; }
.ring.warn .ring-pct { color: var(--vscode-editorWarning-foreground, orange); }
.ring.high .ring-pct { color: var(--vscode-errorForeground, red); }
.ring-reset { margin-inline-start: 2px; opacity: 0.65; white-space: nowrap; font-variant-numeric: tabular-nums; }

button.icon { flex: none; min-height: 24px; padding: 0 7px; }
button.icon.spinning { animation: duo-spin 1s linear infinite; }
@keyframes duo-spin { to { rotate: 360deg; } }

#notice {
  margin: 8px 12px 0;
  padding: 8px 10px;
  border: 1px solid var(--vscode-inputValidation-infoBorder, var(--duo-border));
  border-radius: var(--duo-radius);
  background: var(--vscode-inputValidation-infoBackground, var(--duo-surface));
  color: var(--vscode-inputValidation-infoForeground, var(--vscode-foreground));
  max-height: 20vh;
  overflow: auto;
  overflow-wrap: anywhere;
}

#log { flex: 1; min-height: 0; overflow-y: auto; padding: 12px; }
#log:has(.msg, .card, details) #empty-state { display: none; }

#empty-state {
  margin: clamp(12px, 8vh, 52px) auto 0;
  max-width: 24ch;
  color: var(--duo-muted);
  text-align: center;
}

.msg { margin: 0 0 16px; }
.msg .who {
  margin-bottom: 5px;
  color: var(--duo-muted);
  font-size: 0.85em;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.msg.user .body {
  padding: 8px 10px;
  border: 1px solid var(--duo-border);
  border-radius: var(--duo-radius);
  background: var(--vscode-input-background, var(--duo-surface));
  color: var(--vscode-input-foreground, var(--vscode-foreground));
  white-space: pre-wrap;
}

.body { overflow-wrap: anywhere; }
.body > :first-child { margin-top: 0; }
.body > :last-child { margin-bottom: 0; }
.body p { white-space: pre-wrap; margin: 6px 0; }
.body :is(h3, h4, h5, h6) { margin: 12px 0 4px; }
.body :is(ul, ol) { margin: 6px 0; padding-left: 20px; }

.body pre {
  padding: 8px 10px;
  border: 1px solid var(--duo-border);
  border-radius: var(--duo-radius);
  margin: 8px 0;
  overflow-x: auto;
  white-space: pre;
  overflow-wrap: normal;
  background: var(--vscode-textCodeBlock-background);
}

.body code {
  font-family: var(--vscode-editor-font-family, monospace);
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--vscode-textCodeBlock-background);
}

.body pre code { background: none; padding: 0; }
.body blockquote {
  margin: 8px 0;
  padding-left: 10px;
  border-left: 3px solid var(--vscode-textBlockQuote-border, var(--duo-border));
  white-space: pre-wrap;
}

.body table { border-collapse: collapse; margin: 8px 0; display: block; overflow-x: auto; }
.body :is(th, td) { border: 1px solid var(--duo-border); padding: 4px 8px; }
.body th { background: var(--duo-surface); }
.body a { color: var(--vscode-textLink-foreground); }
a.file-link { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; }
a.file-link:hover { text-decoration: underline; color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
a.file-link code { color: inherit; }

.msg .body + .card, .msg .card + .body { margin-top: 10px; }
.msg .status {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  color: var(--duo-muted);
  font-size: 0.85em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.msg .status::before {
  content: "";
  flex: 0 0 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--vscode-progressBar-background, currentColor);
  animation: duo-pulse 1.2s ease-in-out infinite;
}
@keyframes duo-pulse { 50% { opacity: 0.25; } }

details.thinking {
  margin: 0 0 8px;
  padding: 4px 8px;
  border: 0;
  border-inline-start: 2px solid var(--duo-border);
  border-radius: 0;
  background: transparent;
  color: var(--duo-muted);
}
details.thinking summary { font-weight: 500; }
details.thinking.active summary { animation: duo-pulse 1.6s ease-in-out infinite; }
.thinking-body { margin-top: 4px; max-height: 40vh; overflow: auto; font-size: 0.95em; }
.thinking-body p { white-space: pre-wrap; margin: 4px 0; }
.tag { color: var(--vscode-errorForeground); margin-left: 6px; }

.card, details {
  padding: 8px 10px;
  border: 1px solid var(--duo-border);
  border-radius: var(--duo-radius);
  background: var(--duo-surface);
  overflow-wrap: anywhere;
}

.card { margin-bottom: 12px; border-inline-start: 3px solid var(--vscode-focusBorder); }
.card.done { border-inline-start-color: var(--duo-border); }
.card-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.card .state { margin-top: 6px; color: var(--duo-muted); }
.card pre, details pre { white-space: pre-wrap; margin: 6px 0; }
details { margin-bottom: 8px; font-size: 0.9em; }
summary { cursor: pointer; font-weight: 600; }
details[open] summary { margin-bottom: 6px; }

#footer {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--duo-border);
}

#handoff { max-height: 25vh; overflow-y: auto; }

#agents { max-height: 38vh; overflow-y: auto; }
#agents > summary { font-weight: 600; }
#agents.running > summary::after {
  content: "";
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-inline-start: 6px;
  border-radius: 50%;
  vertical-align: middle;
  background: var(--vscode-progressBar-background, currentColor);
  animation: duo-pulse 1.2s ease-in-out infinite;
}
.agents-list { display: grid; gap: 4px; }
details.job { margin: 0; padding: 4px 6px; background: var(--vscode-sideBar-background); font-size: 1em; }
details.job > summary { display: flex; align-items: baseline; gap: 6px; font-weight: 400; list-style: none; }
details.job > summary::-webkit-details-marker { display: none; }
.job-dot { flex: 0 0 7px; height: 7px; border-radius: 50%; background: var(--duo-muted); align-self: center; }
details.job:is([data-status="running"], [data-status="queued"], [data-status="cancelRequested"]) .job-dot {
  background: var(--vscode-progressBar-background, currentColor);
  animation: duo-pulse 1.2s ease-in-out infinite;
}
details.job[data-status="done"] .job-dot { background: var(--vscode-testing-iconPassed, currentColor); }
details.job[data-status="failed"] .job-dot { background: var(--vscode-errorForeground); }
.job-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.job-meta { flex: none; color: var(--duo-muted); font-size: 0.9em; font-variant-numeric: tabular-nums; }
.job-activity { margin: 4px 0 0 13px; color: var(--duo-muted); font-size: 0.9em; overflow-wrap: anywhere; }
details.job pre.job-result { max-height: 30vh; overflow: auto; margin: 6px 0 2px; }
#handoff .warn { color: var(--vscode-editorWarning-foreground); }

#composer {
  padding: 7px;
  border: 1px solid var(--vscode-input-border, var(--duo-border));
  border-radius: var(--duo-radius);
  background: var(--vscode-input-background, var(--duo-surface));
}

#composer:has(> textarea:focus) { border-color: var(--vscode-focusBorder); }

#row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  padding-top: 6px;
}

#input-hint { flex: 1 1 85px; color: var(--duo-muted); font-size: 0.8em; }

#compact-menu {
  position: fixed;
  inset: auto;
  bottom: anchor(top);
  right: max(8px, anchor(right));
  position-try-fallbacks: flip-inline, flip-block;
  margin: 0 0 6px;
  padding: 4px;
  width: min(220px, calc(100vw - 24px));
  border: 1px solid var(--vscode-menu-border, var(--duo-border));
  border-radius: 6px;
  background: var(--vscode-menu-background, var(--vscode-editor-background));
  color: var(--vscode-menu-foreground, var(--vscode-foreground));
  box-shadow: 0 3px 12px var(--vscode-widget-shadow);
}
#compact-menu button {
  display: flex;
  justify-content: space-between;
  width: 100%;
  padding: 6px 9px;
  background: transparent;
  color: inherit;
  border: 0;
}
#compact-menu button span { opacity: .8; font-variant-numeric: tabular-nums; }
#compact-menu button:is(:hover, :focus-visible):enabled {
  background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground));
  color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground));
}
button.context-rings {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
  padding: 2px 5px;
  border-color: transparent;
  background: transparent;
  color: var(--vscode-foreground);
  cursor: pointer;
}
button.context-rings .ring { cursor: inherit; opacity: 0.55; }
button.context-rings .ring.selected { opacity: 1; }
button.context-rings:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground)); }
button.context-rings:disabled { cursor: default; opacity: 1; }
button.context-rings:disabled .ring-pct { opacity: 0.75; }
button.context-rings:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
button.context-rings .ring.compacting svg { animation: duo-ring-spin 1s linear infinite; }
@keyframes duo-ring-spin { from { rotate: -90deg; } to { rotate: 270deg; } }

select, button, textarea { font: inherit; border-radius: 5px; }

button {
  min-height: 28px;
  padding: 3px 8px;
  border: 1px solid var(--vscode-button-border, transparent);
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  cursor: pointer;
}

button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground, var(--vscode-button-background)); }
button.secondary {
  background: var(--vscode-button-secondaryBackground, var(--duo-surface));
  color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
}

button.secondary:hover:not(:disabled) {
  background: var(--vscode-button-secondaryHoverBackground, var(--vscode-list-hoverBackground));
}

button:disabled { opacity: 0.55; cursor: default; }
:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }

textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-height: 3.5em;
  max-height: 30vh;
  padding: 4px;
  border: 0;
  background: transparent;
  color: var(--vscode-input-foreground, var(--vscode-foreground));
  resize: vertical;
}

textarea::placeholder { color: var(--vscode-input-placeholderForeground, var(--duo-muted)); }
#composer textarea:focus { outline: none; box-shadow: none; }
[hidden] { display: none !important; }
`;
