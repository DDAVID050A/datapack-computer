import * as vscode from 'vscode';
import * as path from 'path';
import * as jsonc from 'jsonc-parser';
import { ProviderIndex } from './providerIndex';
import { ProjectFacts } from './projectFacts';
import { ProviderKind, detectKind, providerId } from './detect';
import { currentLanguage, tr } from './i18n';

/*
 * A calculator edits either
 *   - a provider JSON file (data/<ns>/context_{float,int}_provider/…json), or
 *   - one /compute command line of an .mcfunction file (a virtual "…L12.compute" resource).
 * Edits only mark the calculator unsaved; the file is overwritten on Ctrl+S / Save.
 */

export const VIEW_TYPE = 'datapackComputer.calculator';
export const CMD_SCHEME = 'datapack-computer-cmd';

type Path = (string | number)[];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Value { json: unknown; scale?: string }

interface CommandTarget {
  type: 'command';
  file: vscode.Uri;
  line: number;
  lineText: string;
}
interface JsonTarget { type: 'json'; file: vscode.Uri }

let Compute: Any;
let Snbt: Any;

export function loadModules(extensionPath: string) {
  Snbt = require(path.join(extensionPath, 'media', 'snbt.js'));
  Compute = require(path.join(extensionPath, 'media', 'compute.js'));
  return { Snbt, Compute };
}

/** The virtual resource for the compute command on `line` of `file`. */
export function commandUri(file: vscode.Uri, line: number): vscode.Uri {
  const base = file.path.split('/').pop() ?? 'function.mcfunction';
  return vscode.Uri.from({
    scheme: CMD_SCHEME,
    path: `/${base} L${line + 1}.compute`,
    query: Buffer.from(JSON.stringify({ u: file.toString(), l: line }), 'utf8').toString('base64url'),
  });
}
function decodeCommandUri(uri: vscode.Uri): { file: vscode.Uri; line: number } | undefined {
  try {
    const o = JSON.parse(Buffer.from(uri.query, 'base64url').toString('utf8'));
    return { file: vscode.Uri.parse(o.u), line: o.l };
  } catch { return undefined; }
}

async function readText(uri: vscode.Uri): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return open.getText();
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}

class CalcDocument {
  /** What is in the file now. */
  saved: Value = { json: 0 };
  /** Unsaved edits from the calculator; null = the expression currently has an error. */
  pending: Value | null | undefined;
  dirty = false;
  kind: ProviderKind = 'float';
  loadError: string | undefined;
  panel!: vscode.WebviewPanel;
  closed = false;

  constructor(readonly uri: vscode.Uri, readonly target: JsonTarget | CommandTarget) {}

  get fileUri() { return this.target.file; }
  /** Tab title without the unsaved mark, e.g. "Float · damage.json" or "compute · tick.mcfunction:12". */
  get title() {
    const base = this.fileUri.path.split('/').pop() ?? '';
    return this.target.type === 'command' ? `compute · ${base}:${this.target.line + 1}` : `${this.kind === 'int' ? 'Int' : 'Float'} · ${base}`;
  }
}

/**
 * Opens calculators the way Datapack TextER opens its text editor: a webview panel that is moved into its own
 * window, whose editor group is then locked. Edits stay in the calculator until Ctrl+S / Save; closing a
 * calculator with unsaved edits asks "Save the changes?" (Save / Don't Save).
 */
export class CalculatorEditorProvider {
  private readonly docs = new Map<string, CalcDocument>();
  private readonly focusFor = new Map<string, Path>();
  private questions: Promise<void> = Promise.resolve();
  facts: ProjectFacts | undefined;
  /** Called right before the calculator opens/moves itself (lets the window-close watcher ignore it). */
  beforeOpen: (() => void) | undefined;

  constructor(private readonly ctx: vscode.ExtensionContext, private readonly index: ProviderIndex) {
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeTextDocument((e) => this.fileChanged(e.document.uri)),
      index.onDidChange(() => this.forEachPanel(async (p) => p.webview.postMessage({ type: 'refs', refs: await this.index.refs() }))),
    );
  }

  private forEachPanel(fn: (p: vscode.WebviewPanel, d: CalcDocument) => void) {
    for (const d of this.docs.values()) if (!d.closed) fn(d.panel, d);
  }

  /** Is this tab title one of ours? (for the window-close watcher) */
  ownsTitle(label: string) {
    const l = label.replace(/^● /, '');
    for (const d of this.docs.values()) if (!d.closed && d.title === l) return true;
    return false;
  }

  // ───────────── opening ─────────────

  /**
   * Open (or reveal) the calculator for a provider file or a compute-command URI.
   * mode 'default' follows the `openIn` setting (new window unless changed).
   */
  async open(target: vscode.Uri, opts: { focusPath?: Path; mode?: 'default' | 'beside' | 'window'; column?: vscode.ViewColumn } = {}) {
    const key = target.toString();
    const existing = this.docs.get(key);
    if (existing && !existing.closed) {
      existing.panel.reveal(undefined, false);
      if (opts.focusPath) existing.panel.webview.postMessage({ type: 'focus', path: opts.focusPath });
      return;
    }
    if (opts.focusPath) this.focusFor.set(key, opts.focusPath);
    this.beforeOpen?.();
    const cfg = vscode.workspace.getConfiguration('datapackComputer');
    const mode = opts.mode ?? 'default';
    const newWindow = mode === 'window' || (mode === 'default' && cfg.get<string>('openIn', 'newWindow') === 'newWindow');

    let doc: CalcDocument;
    if (target.scheme === CMD_SCHEME) {
      const t = decodeCommandUri(target);
      if (!t) throw new Error(tr('x.badCmdUri'));
      doc = new CalcDocument(target, { type: 'command', file: t.file, line: t.line, lineText: '' });
    } else doc = new CalcDocument(target, { type: 'json', file: target });
    await this.load(doc);

    const column = newWindow ? opts.column ?? vscode.ViewColumn.Active : opts.column ?? vscode.ViewColumn.Beside;
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, doc.title, { viewColumn: column, preserveFocus: false }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media')],
    });
    doc.panel = panel;
    this.docs.set(key, doc);
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'calc.svg');
    panel.webview.html = this.html(panel.webview);
    panel.webview.onDidReceiveMessage((m) => this.onMessage(doc, m));
    panel.onDidDispose(() => {
      doc.closed = true;
      if (this.docs.get(key) === doc) this.docs.delete(key);
      // like TextER: ask after the tab is gone, one question at a time
      if (doc.dirty) this.questions = this.questions.then(() => this.askToSave(doc)).catch(console.error);
    });

    if (newWindow) {
      if (cfg.get<boolean>('maximizeWindow', true)) await prepareMaximize();
      await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow').then(undefined, () => undefined);
      // lock the new window's group (as Datapack TextER does), so it belongs to the calculator alone
      await vscode.commands.executeCommand('workbench.action.lockEditorGroup').then(undefined, () => undefined);
    }
  }

  /** Read the provider from disk into doc.saved. */
  private async load(doc: CalcDocument) {
    doc.loadError = undefined;
    if (doc.target.type === 'json') {
      doc.kind = detectKind(doc.fileUri.fsPath) ?? 'float';
      const text = await readText(doc.fileUri);
      const errors: jsonc.ParseError[] = [];
      const json = text.trim() ? jsonc.parse(text, errors, { allowTrailingComma: true }) : 0;
      if (errors.length) doc.loadError = tr('x.jsonFileErr');
      else doc.saved = { json };
      return;
    }
    const t = doc.target;
    const lines = (await readText(t.file)).split(/\r?\n/);
    // the command may have moved: prefer the remembered line, then the remembered text
    let idx = t.lineText && lines[t.line] !== t.lineText ? lines.indexOf(t.lineText) : t.line;
    if (idx < 0) idx = t.line;
    const line = lines[idx] ?? '';
    const p = Compute.parseLine(line);
    if (!p) { doc.loadError = tr('x.noComputeOnLine', idx + 1); return; }
    t.line = idx;
    t.lineText = line;
    doc.kind = p.kind ?? 'float';
    if (!p.ok) { doc.loadError = tr('x.computeCmdErr', p.error); return; }
    doc.saved = { json: p.provider, scale: p.scale };
  }

  private setDirty(doc: CalcDocument, dirty: boolean) {
    doc.dirty = dirty;
    if (!doc.closed) doc.panel.title = (dirty ? '● ' : '') + doc.title;
  }

  private async onMessage(doc: CalcDocument, m: Any) {
    switch (m.type) {
      case 'ready':
        await this.sendInit(doc);
        break;
      case 'dirty':
        // Only remember the edit — the file is written on save.
        doc.pending = m.dirty ? (m.valid ? { json: m.json, scale: m.scale } : null) : undefined;
        this.setDirty(doc, !!m.dirty);
        break;
      case 'save':
        await this.save(doc);
        break;
      case 'openText': {
        const ed = await vscode.window.showTextDocument(doc.fileUri, { preview: false, viewColumn: vscode.ViewColumn.One });
        if (doc.target.type === 'command') {
          const r = new vscode.Range(doc.target.line, 0, doc.target.line, 0);
          ed.selection = new vscode.Selection(r.start, r.start);
          ed.revealRange(r, vscode.TextEditorRevealType.InCenter);
        }
        break;
      }
      case 'openRef': {
        const e = this.index.byId(String(m.id).replace(/^#/, ''), m.kind);
        if (!e) { vscode.window.showWarningMessage(tr('x.refNotFound', m.id, m.kind)); break; }
        await this.open(e.uri);
        break;
      }
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text));
        vscode.window.setStatusBarMessage(tr('x.copied'), 2000);
        break;
    }
  }

  private async sendInit(doc: CalcDocument) {
    const cfg = vscode.workspace.getConfiguration('datapackComputer');
    const key = doc.uri.toString();
    const focusPath = this.focusFor.get(key);
    this.focusFor.delete(key);
    const isCmd = doc.target.type === 'command';
    let macroNames: string[] = [];
    if (isCmd) {
      const text = await readText(doc.fileUri).catch(() => '');
      macroNames = [...new Set([...text.matchAll(/\$\(([A-Za-z0-9_]+)\)/g)].map((x) => x[1]))].sort();
    }
    doc.panel.webview.postMessage({
      type: 'init',
      kind: doc.kind,
      id: isCmd ? `compute · ${vscode.workspace.asRelativePath(doc.fileUri)}:${(doc.target as CommandTarget).line + 1}` : providerId(doc.fileUri.fsPath) ?? doc.fileUri.path.split('/').pop(),
      fileName: vscode.workspace.asRelativePath(doc.fileUri),
      target: isCmd ? { type: 'command', line: (doc.target as CommandTarget).lineText, lineNumber: (doc.target as CommandTarget).line + 1, macroNames } : { type: 'json' },
      saved: doc.saved,
      pending: doc.pending ?? undefined,
      loadError: doc.loadError,
      focusPath,
      settings: { namespacedTypes: cfg.get<boolean>('namespacedTypes', true), samples: cfg.get<number>('samples', 2000), lang: currentLanguage() },
      refs: await this.index.refs(),
    });
    if (this.facts) doc.panel.webview.postMessage({ type: 'facts', facts: await this.facts.get() });
  }

  async sendFactsToAll() {
    if (!this.facts) return;
    const f = await this.facts.get();
    this.forEachPanel((p) => p.webview.postMessage({ type: 'facts', facts: f }));
  }
  reinitAll() { this.forEachPanel((_p, d) => this.sendInit(d)); }
  /** Rebuild every calculator page (after a language change); unsaved edits come back with init. */
  reloadAll() { this.forEachPanel((p) => { p.webview.html = this.html(p.webview); }); }

  /** The underlying file changed (typed in the text editor, git, …). */
  private async fileChanged(uri: vscode.Uri) {
    for (const d of this.docs.values()) {
      if (d.closed || d.fileUri.toString() !== uri.toString()) continue;
      const before = JSON.stringify(d.saved);
      await this.load(d).catch(() => undefined);
      if (JSON.stringify(d.saved) === before && !d.loadError) continue;
      d.panel.webview.postMessage({ type: 'update', saved: d.saved, loadError: d.loadError, line: d.target.type === 'command' ? d.target.lineText : undefined });
    }
  }

  /** Ctrl+S / Save: write the pending edit to the file. */
  private async save(doc: CalcDocument): Promise<boolean> {
    if (doc.pending === null) { if (!doc.closed) doc.panel.webview.postMessage({ type: 'saveFailed' }); return false; }
    try {
      if (doc.pending !== undefined) {
        const v = doc.pending;
        if (doc.target.type === 'json') await this.writeJson(doc.fileUri, v.json);
        else await this.writeCommand(doc, doc.target, v);
        doc.saved = v;
        doc.pending = undefined;
      }
      this.setDirty(doc, false);
      if (!doc.closed) doc.panel.webview.postMessage({ type: 'saved', saved: doc.saved, line: doc.target.type === 'command' ? doc.target.lineText : undefined });
      return true;
    } catch (e) {
      vscode.window.showErrorMessage(String((e as Error).message ?? e));
      if (!doc.closed) doc.panel.webview.postMessage({ type: 'saveFailed' });
      return false;
    }
  }

  /** A calculator with unsaved edits was closed: Save / Don't Save. */
  private async askToSave(doc: CalcDocument) {
    const save: vscode.MessageItem = { title: tr('x.save') };
    const dontSave: vscode.MessageItem = { title: tr('x.dontSave'), isCloseAffordance: true };
    const answer = await vscode.window.showWarningMessage(tr('x.askSave', doc.title), { modal: true, detail: tr('x.lostDetail') }, save, dontSave);
    if (answer !== save) return;
    if (doc.pending === null) { vscode.window.showErrorMessage(tr('x.cantSaveClosed')); return; }
    await this.save(doc);
  }

  // ───────────── writing ─────────────

  private indentOf(text: string): string | number {
    const m = /\n([ \t]+)\S/.exec(text);
    if (!m) return 2;
    return m[1].includes('\t') ? '\t' : m[1].length;
  }

  private async writeJson(uri: vscode.Uri, json: unknown) {
    const td = await vscode.workspace.openTextDocument(uri);
    const old = td.getText();
    let text = JSON.stringify(json, null, this.indentOf(old));
    if (old.endsWith('\n') || !old.length) text += '\n';
    if (td.eol === vscode.EndOfLine.CRLF) text = text.replace(/\r?\n/g, '\r\n');
    if (text !== old) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(td.positionAt(0), td.positionAt(old.length)), text);
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error(tr('x.applyJsonFail'));
    }
    if (td.isDirty && !(await td.save())) throw new Error(tr('x.saveJsonFail'));
  }

  private async writeCommand(doc: CalcDocument, t: CommandTarget, v: Value) {
    const td = await vscode.workspace.openTextDocument(t.file);
    // find the command again (lines may have moved since the calculator was opened)
    let idx = t.line < td.lineCount && td.lineAt(t.line).text === t.lineText ? t.line : -1;
    if (idx < 0) for (let i = 0; i < td.lineCount; i++) if (td.lineAt(i).text === t.lineText) { idx = i; break; }
    if (idx < 0) throw new Error(tr('x.cmdMoved'));
    const parsed = Compute.parseLine(t.lineText);
    if (!parsed || parsed.providerStart === undefined) throw new Error(tr('x.cmdUnreadable'));
    const newLine: string = Compute.buildLine(t.lineText, parsed, v.json, v.scale);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(t.file, td.lineAt(idx).range, newLine);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(tr('x.applyFnFail'));
    t.line = idx;
    t.lineText = newLine;
    if (td.isDirty && !(await td.save())) throw new Error(tr('x.saveFnFail'));
    void doc;
  }

  // ───────────── html ─────────────

  private html(w: vscode.Webview): string {
    const media = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', f));
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const scripts = ['i18n.js', 'core.js', 'expr.js', 'snbt.js', 'compute.js', 'calculator.js'].map((f) => `<script nonce="${nonce}" src="${media(f)}"></script>`).join('\n');
    return `<!DOCTYPE html>
<html lang="${currentLanguage()}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource} data:; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${w.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('calculator.css')}">
<title>ComputER</title>
</head>
<body>
<div id="app"><div class="boot">${tr('w.booting')}</div></div>
${scripts}
</body>
</html>`;
  }
}

/**
 * Maximize the floating window that the calculator is moved into.
 * VS Code has no API for this, so on Windows a small PowerShell helper records every visible top-level
 * window of this VS Code process, reports READY, then maximizes the first *new* window that appears
 * (the one created by "Move Editor into New Window"). Resolves once the snapshot is taken (or after 3 s).
 */
export function prepareMaximize(): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve();
  const script = [
    'Add-Type @"',
    'using System; using System.Collections.Generic; using System.Runtime.InteropServices;',
    'public class DcWin {',
    '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);',
    '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);',
    '  public static List<IntPtr> Visible(uint pid) {',
    '    var list = new List<IntPtr>();',
    '    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);',
    '    return list;',
    '  }',
    '}',
    '"@',
    '$owner = [uint32]$env:DC_OWNER_PID',
    '$before = [DcWin]::Visible($owner)',
    "[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()",
    'for ($i = 0; $i -lt 60; $i++) {',
    '  Start-Sleep -Milliseconds 100',
    '  foreach ($h in [DcWin]::Visible($owner)) { if (-not $before.Contains($h)) { Start-Sleep -Milliseconds 150; [void][DcWin]::ShowWindow($h, 3); exit } }',
    '}',
  ].join('\n');
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const cp = require('child_process') as typeof import('child_process');
      // Top-level windows belong to the main Electron process, which is the extension host's parent.
      const child = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        env: { ...process.env, DC_OWNER_PID: String(process.ppid) },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      child.stdout?.on('data', (d: Buffer) => { if (d.toString().includes('READY')) finish(); });
      child.on('error', finish);
      child.on('exit', finish);
    } catch { finish(); }
    setTimeout(finish, 3000);
  });
}
