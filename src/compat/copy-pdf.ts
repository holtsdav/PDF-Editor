import { clipboard } from 'electron';
import { FileSystemAdapter, Platform } from 'obsidian';
import type { App, TFile } from 'obsidian';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function currentPlatform(): 'darwin' | 'win32' | 'linux' {
  if (Platform.isMacOS) {
    return 'darwin';
  }
  if (Platform.isWin) {
    return 'win32';
  }
  return 'linux';
}

/** Build the platform clipboard format and payload for copying one local file path. */
export function fileClipboardPayload(
  fullPath: string,
  platform: 'darwin' | 'win32' | 'linux' = currentPlatform(),
): { format: string; buffer: Buffer } {
  if (platform === 'darwin') {
    const plist =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      `<plist version="1.0"><array><string>${escapeXml(fullPath)}</string></array></plist>`;
    return { format: 'NSFilenamesPboardType', buffer: Buffer.from(plist, 'utf8') };
  }
  if (platform === 'win32') {
    return { format: 'FileNameW', buffer: Buffer.from(`${fullPath}\0`, 'utf16le') };
  }
  const normalized = fullPath.replaceAll('\\', '/');
  const encoded = encodeURI(normalized).replaceAll('#', '%23').replaceAll('?', '%3F');
  const uri = encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
  return { format: 'text/uri-list', buffer: Buffer.from(`${uri}\r\n`, 'utf8') };
}

/** Copy a vault PDF file to the system clipboard so it can be pasted into other desktop apps. */
export function copyPdfFileToClipboard(app: App, file: TFile): void {
  const adapter = app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter) || typeof clipboard?.writeBuffer !== 'function') {
    throw new Error('Copying a PDF file to the clipboard is only supported on desktop.');
  }
  const fullPath = adapter.getFullPath(file.path);
  const { format, buffer } = fileClipboardPayload(fullPath);
  clipboard.writeBuffer(format, buffer);
}
