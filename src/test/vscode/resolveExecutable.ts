// @vscode/test-electron 2.5.2 returns .../Contents/MacOS/Electron on darwin.
// VS Code 1.110 renamed that binary to Code; the Electron symlink was later
// removed. Prefer the downloaded path when it exists, then CFBundleExecutable,
// then Code, then the sole file in Contents/MacOS.

import * as fs from 'fs';
import * as path from 'path';

export function resolveVscodeExecutablePath(
  downloadedPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== 'darwin') return downloadedPath;
  if (downloadedPath && fs.existsSync(downloadedPath)) return downloadedPath;

  const macosDir = path.dirname(downloadedPath);
  if (path.basename(macosDir) !== 'MacOS') return downloadedPath;

  const fromPlist = executableFromInfoPlist(path.resolve(macosDir, '..', 'Info.plist'), macosDir);
  if (fromPlist) return fromPlist;

  const codePath = path.join(macosDir, 'Code');
  if (fs.existsSync(codePath)) return codePath;

  try {
    const files = fs.readdirSync(macosDir, { withFileTypes: true }).filter(entry => entry.isFile());
    if (files.length === 1) return path.join(macosDir, files[0].name);
  } catch { /* keep the downloaded path */ }

  return downloadedPath;
}

function executableFromInfoPlist(infoPlistPath: string, macosDir: string): string | undefined {
  try {
    const plist = fs.readFileSync(infoPlistPath, 'utf8');
    const match = plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/);
    if (!match) return undefined;
    const candidate = path.resolve(macosDir, match[1].trim());
    if (candidate.startsWith(macosDir + path.sep) && fs.existsSync(candidate)) {
      return candidate;
    }
  } catch { /* fall through */ }
  return undefined;
}
