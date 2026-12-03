// Pure scanning helpers (no vscode dependency, so they can be unit-tested).

/** Names used in the datapack, for autocompletion in the Score / Storage dialogs. */
export interface Facts {
  objectives: string[];
  holders: string[];
  storages: string[];
  storagePaths: Record<string, string[]>;
}

export interface FileFacts {
  objectives: string[];
  holders: string[];
  storages: string[];
  storagePaths: Record<string, string[]>;
}

const ID = '[a-z0-9_.-]+:[a-z0-9_./-]*';
const isSelector = (s: string) => s.startsWith('@') || s === '*' || s.includes('$(');

/** Same idea as Spyglass / Datapack TextER: read names out of commands. */
export function factsOfFunction(source: string): FileFacts {
  const f: FileFacts = { objectives: [], holders: [], storages: [], storagePaths: {} };
  const text = source.replace(/\\\s*\r?\n\s*/g, '');
  const all = (pattern: string, each: (m: RegExpMatchArray) => void) => {
    for (const m of text.matchAll(new RegExp(pattern, 'gm'))) each(m);
  };
  const holder = (n?: string) => { if (n && !isSelector(n)) f.holders.push(n); };
  const objective = (n?: string) => { if (n && !n.includes('$(')) f.objectives.push(n); };
  all('scoreboard objectives add (\\S+)', (m) => objective(m[1]));
  all('scoreboard players (?:set|add|remove|get|enable|reset|display (?:name|numberformat)) (\\S+)(?: (\\S+))?', (m) => {
    holder(m[1]);
    if (m[2] && !/^-?\d/.test(m[2])) objective(m[2]);
  });
  all('scoreboard players operation (\\S+) (\\S+) \\S+ (\\S+) (\\S+)', (m) => { holder(m[1]); objective(m[2]); holder(m[3]); objective(m[4]); });
  all('(?:if|unless) score (\\S+) (\\S+)', (m) => { holder(m[1]); objective(m[2]); });
  all('(?:result|success) score (\\S+) (\\S+)', (m) => { holder(m[1]); objective(m[2]); });
  all('(?:if|unless) score \\S+ \\S+ (?:[<>=]+) (\\S+) (\\S+)', (m) => { holder(m[1]); objective(m[2]); });
  all(`\\bstorage (${ID})(?: ([^\\s]+))?`, (m) => {
    f.storages.push(m[1]);
    const p = m[2];
    if (p && /^[^\s{[]/.test(p) && !/^(set|merge|append|prepend|insert|remove|value|from|string)$/.test(p)) (f.storagePaths[m[1]] ??= []).push(p);
  });
  return f;
}

/** score / storage providers already written in JSON files. */
export function factsOfJson(json: unknown): FileFacts {
  const f: FileFacts = { objectives: [], holders: [], storages: [], storagePaths: {} };
  const visit = (v: unknown) => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    const t = typeof o.type === 'string' ? o.type.replace(/^minecraft:/, '') : '';
    if (t === 'score' && typeof o.score === 'string') {
      f.objectives.push(o.score);
      const tg = o.target as Record<string, unknown> | string;
      if (tg && typeof tg === 'object' && typeof tg.name === 'string') f.holders.push(tg.name);
    }
    if (t === 'storage' && typeof o.storage === 'string') {
      f.storages.push(o.storage);
      if (typeof o.path === 'string') (f.storagePaths[o.storage] ??= []).push(o.path);
    }
    Object.values(o).forEach(visit);
  };
  visit(json);
  return f;
}
