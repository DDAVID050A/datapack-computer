import * as vscode from 'vscode';

import { Facts, FileFacts, factsOfFunction, factsOfJson } from './factScan';
export type { Facts } from './factScan';

export class ProjectFacts implements vscode.Disposable {
  private readonly perFile = new Map<string, FileFacts>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private scanning: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor() {
    const w = vscode.workspace.createFileSystemWatcher('**/*.{mcfunction,json}');
    const update = (u: vscode.Uri) => { if (this.relevant(u)) this.readFile(u).then(() => this.changedSoon()); };
    this.disposables.push(
      w,
      w.onDidCreate(update),
      w.onDidChange(update),
      w.onDidDelete((u) => { if (this.perFile.delete(u.toString())) this.changedSoon(); }),
      vscode.workspace.onDidSaveTextDocument((d) => update(d.uri)),
      this._onDidChange,
    );
  }

  private relevant(u: vscode.Uri) {
    const p = u.path;
    if (p.includes('/node_modules/')) return false;
    return p.endsWith('.mcfunction') || /\/context_(?:float|int)_provider\//.test(p);
  }

  private changedSoon() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._onDidChange.fire(), 300);
  }

  private async readFile(u: vscode.Uri) {
    try {
      const text = Buffer.from(await vscode.workspace.fs.readFile(u)).toString('utf8');
      if (u.path.endsWith('.mcfunction')) this.perFile.set(u.toString(), factsOfFunction(text));
      else { try { this.perFile.set(u.toString(), factsOfJson(JSON.parse(text))); } catch { /* invalid JSON */ } }
    } catch { /* unreadable */ }
  }

  scan(): Promise<void> {
    if (!this.scanning) {
      this.scanning = (async () => {
        const [fns, providers] = await Promise.all([
          vscode.workspace.findFiles('**/*.mcfunction', '**/node_modules/**', 20000),
          vscode.workspace.findFiles('**/context_{float,int}_provider/**/*.json', '**/node_modules/**', 5000),
        ]);
        // read in small batches so huge packs don't open thousands of files at once
        const all = [...fns, ...providers];
        for (let i = 0; i < all.length; i += 64) await Promise.all(all.slice(i, i + 64).map((u) => this.readFile(u)));
        this._onDidChange.fire();
      })();
    }
    return this.scanning;
  }

  async get(): Promise<Facts> {
    await this.scan();
    const sets = { objectives: new Set<string>(), holders: new Set<string>(), storages: new Set<string>() };
    const paths = new Map<string, Set<string>>();
    for (const f of this.perFile.values()) {
      f.objectives.forEach((x) => sets.objectives.add(x));
      f.holders.forEach((x) => sets.holders.add(x));
      f.storages.forEach((x) => sets.storages.add(x));
      for (const [s, list] of Object.entries(f.storagePaths)) {
        let set = paths.get(s);
        if (!set) paths.set(s, (set = new Set()));
        list.forEach((p) => set!.add(p));
      }
    }
    const sorted = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
    return {
      objectives: sorted(sets.objectives),
      holders: sorted(sets.holders),
      storages: sorted(sets.storages),
      storagePaths: Object.fromEntries([...paths].map(([k, v]) => [k, sorted(v)])),
    };
  }

  dispose() { clearTimeout(this.timer); this.disposables.forEach((d) => d.dispose()); }
}
