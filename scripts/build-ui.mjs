import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(REPO_ROOT, 'ui-src', 'settings.js');
const OUT_HTML = join(REPO_ROOT, 'antigravity-plugin', 'ui', 'settings-app.html');

const bundled = await build({
  entryPoints: [ENTRY],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
});

const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const css = `
:root {
  color-scheme: light dark;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 0;
  background: var(--color-background-primary, #f8fafc);
  color: var(--color-text-primary, #0f172a);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  line-height: 1.5;
}
.container {
  max-width: 760px;
  margin: 0 auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.header h1 {
  margin: 0 0 4px;
  font-size: 17px;
  font-weight: 600;
}
h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
p { margin: 0; }
.small { font-size: 12px; }
.muted { color: var(--color-text-secondary, #64748b); }
.card {
  background: var(--color-background-secondary, #ffffff);
  border: 1px solid var(--color-border-primary, #e2e8f0);
  border-radius: 10px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.row-actions {
  display: flex;
  gap: 8px;
}
.badge {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  font-weight: 500;
}
.badge-ok {
  background: rgba(22, 163, 74, 0.14);
  color: var(--color-text-success, #16a34a);
}
.badge-off {
  background: rgba(239, 68, 68, 0.14);
  color: var(--color-text-danger, #dc2626);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.label {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text-secondary, #475569);
}
.input {
  width: 100%;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid var(--color-border-primary, #cbd5e1);
  background: var(--color-background-primary, #ffffff);
  color: var(--color-text-primary, #0f172a);
  font: inherit;
}
.pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.pill {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--color-border-primary, #cbd5e1);
  background: var(--color-background-primary, transparent);
  color: var(--color-text-primary, inherit);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.pill-active {
  background: var(--color-background-info, #2563eb);
  border-color: var(--color-border-info, #2563eb);
  color: var(--color-text-inverse, #ffffff);
  font-weight: 500;
}
.toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}
.btn {
  padding: 6px 11px;
  border-radius: 7px;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid transparent;
}
.btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.btn-primary {
  background: var(--color-background-info, #2563eb);
  color: var(--color-text-inverse, #ffffff);
}
.btn-secondary {
  background: var(--color-background-tertiary, rgba(148, 163, 184, 0.14));
  color: var(--color-text-primary, inherit);
  border-color: var(--color-border-primary, #cbd5e1);
}
.btn-danger-ghost {
  background: transparent;
  color: var(--color-text-danger, #dc2626);
  border-color: rgba(220, 38, 38, 0.3);
  padding: 4px 8px;
}
.notice {
  padding: 8px 10px;
  border-radius: 7px;
  background: rgba(234, 179, 8, 0.12);
  color: var(--color-text-warning, #b45309);
  font-size: 12px;
}
.toast {
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
}
.toast-success {
  background: rgba(22, 163, 74, 0.14);
  color: var(--color-text-success, #16a34a);
}
.toast-error {
  background: rgba(220, 38, 38, 0.14);
  color: var(--color-text-danger, #dc2626);
}
.toast-info {
  background: rgba(37, 99, 235, 0.14);
  color: var(--color-text-info, #2563eb);
}
.session-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.session-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--color-border-secondary, #e2e8f0);
}
.session-info { min-width: 0; flex: 1; }
.session-title {
  font-weight: 500;
  word-break: break-all;
}
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>DSH Review Settings</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script>${jsCode}</script>
</body>
</html>
`;

mkdirSync(dirname(OUT_HTML), { recursive: true });
writeFileSync(OUT_HTML, html, 'utf8');
console.log(`Built ${OUT_HTML} (${Buffer.byteLength(html, 'utf8')} bytes)`);
