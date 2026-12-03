import * as vscode from 'vscode';
import * as path from 'path';

// The same text table as the webview (media/i18n.js), so both always agree.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let I18n: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let Core: any;

/**
 * Read `datapackComputer.language` (auto | en | ko) and apply it.
 * auto → Korean when VS Code's display language is Korean, English otherwise.
 */
export function applyLanguage(extensionPath: string): string {
  I18n ??= require(path.join(extensionPath, 'media', 'i18n.js'));
  Core ??= require(path.join(extensionPath, 'media', 'core.js'));
  const setting = vscode.workspace.getConfiguration('datapackComputer').get<string>('language', 'auto');
  const lang = I18n.resolve(setting, vscode.env.language);
  I18n.setLang(lang);
  Core.applyLang();
  return lang;
}

export function currentLanguage(): string { return I18n ? I18n.getLang() : 'en'; }

export function tr(key: string, ...args: unknown[]): string { return I18n ? I18n.t(key, ...args) : key; }
