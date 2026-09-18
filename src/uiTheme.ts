/** Shared Grok-inspired tokens for webview panels. Keep theme-aware (no hardcoded canvas). */
export const UI_CSS = /* css */ `
:root {
  --tl-fg: var(--vscode-editor-foreground, var(--vscode-foreground));
  --tl-bg: var(--vscode-editor-background);
  --tl-border: var(--vscode-widget-border, var(--vscode-panel-border, rgba(128,128,128,.16)));
  --tl-fill: color-mix(in srgb, var(--tl-fg) 6%, transparent);
  --tl-fill-2: color-mix(in srgb, var(--tl-fg) 11%, transparent);
  --tl-radius: 12px;
  --tl-radius-sm: 8px;
  --tl-pill: 999px;
  --tl-ease: 150ms ease;
}
* { box-sizing: border-box; }
html { -webkit-font-smoothing: antialiased; }
body {
  margin: 0;
  font-family: var(--vscode-font-family);
  font-size: 13px;
  color: var(--tl-fg);
  background: var(--tl-bg);
  letter-spacing: -0.011em;
}
button, input, select, textarea { font-family: inherit; font-size: 13px; }
input[type=text], input[type=password], textarea, select {
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--tl-border);
  border-radius: var(--tl-radius-sm);
  padding: 6px 10px;
  outline: none;
  transition: border-color var(--tl-ease), box-shadow var(--tl-ease);
}
input[type=text]:focus, input[type=password]:focus, textarea:focus, select:focus {
  border-color: var(--vscode-focusBorder);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent);
}
button {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  border: none;
  padding: 6px 14px;
  cursor: pointer;
  border-radius: var(--tl-pill);
  font-weight: 600;
  letter-spacing: -0.02em;
  transition: background var(--tl-ease), opacity var(--tl-ease), color var(--tl-ease);
}
button:hover { background: var(--vscode-button-hoverBackground); }
button:disabled { opacity: .38; cursor: default; }
button.secondary {
  background: transparent;
  color: var(--tl-fg);
  box-shadow: inset 0 0 0 1px var(--tl-border);
  font-weight: 550;
}
button.secondary:hover { background: var(--tl-fill); }
button.ghost, button.tab, button.subtab, button.del, button.play,
button.filter-menu, button.license-badge, button.layout-opt {
  background: transparent;
  color: inherit;
  box-shadow: none;
  font-weight: 500;
}
button.ghost:hover, button.filter-menu:hover, button.play:hover {
  background: var(--tl-fill);
}
.muted { opacity: .55; font-size: 12px; }
.hidden { display: none !important; }
`;
