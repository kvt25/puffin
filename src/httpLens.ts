// CodeLens above each request in a .http or .rest file.

import * as vscode from 'vscode';
import { parseHttp } from './httpFile';

export class HttpCodeLensProvider implements vscode.CodeLensProvider {
  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (document.languageId !== 'http' && !/\.(http|rest)$/i.test(document.fileName)) return [];
    const blocks = parseHttp(document.getText());
    return blocks.map(block => {
      const line = Math.min(block.startLine, document.lineCount - 1);
      const range = new vscode.Range(line, 0, line, 0);
      const slice = document.getText(new vscode.Range(block.startLine, 0, Math.min(block.endLine + 1, document.lineCount), 0));
      return new vscode.CodeLens(range, {
        title: 'Send in Puffin',
        command: 'puffin.sendHttpRequest',
        arguments: [{ text: slice, name: block.name }]
      });
    });
  }
}
