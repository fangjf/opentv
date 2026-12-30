import path from 'node:path';
import type { BrowserWindow, dialog, MessageBoxOptions, SaveDialogOptions } from 'electron';
import { writeFile } from 'node:fs/promises';
import { BRAND } from '../../shared/brand.ts';
import type { ArchiveOptions } from './diagnostic-archive.ts';
import { dumps } from './diagnostics.ts';
import type { NativeLocale } from './i18n.ts';
import exportText from './i18n/diagnostic-export.json' with { type: 'json' };

export async function saveDiagnostics(
  options: Omit<ArchiveOptions, 'includeMemory' | 'sidecar'>,
  ui: {
    home: () => string; locale: NativeLocale; cancel: string;
    parent?: BrowserWindow;
    window: () => BrowserWindow | null;
    dialog: typeof dialog;
    confirm: (options: MessageBoxOptions, parent?: BrowserWindow) => Promise<{ response: number }>;
    archive: () => Promise<Buffer | undefined>;
  },
) {
  if (ui.parent?.isDestroyed()) return;
  let includeMemory = false;
  if (dumps(options.crashDumps).length) {
    const t = exportText[ui.locale];
    const choice = await ui.confirm({
      type: 'info', message: t.includeDumps, detail: t.dumpWarning,
      buttons: [t.redactedOnly, t.withDumps, ui.cancel], defaultId: 0, cancelId: 2,
    }, ui.parent);
    if (ui.parent?.isDestroyed() || choice.response === 2) return;
    includeMemory = choice.response === 1;
  }
  const win = ui.parent ?? ui.window();
  const save: SaveDialogOptions = {
    defaultPath: BRAND.artifactPrefix + '-' + options.incidentId + (includeMemory ? '-private' : '') + '.zip',
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
  };
  const result = await (win && !win.isDestroyed() && win.isVisible()
    ? ui.dialog.showSaveDialog(win, save) : ui.dialog.showSaveDialog(save));
  if (result.canceled || !result.filePath) return;
  const { createDesktopArchive } = await import('./diagnostic-archive.ts');
  // fail-open: keep the local ZIP usable offline. Its manifest records sidecar_unavailable.
  const sidecar = await ui.archive().catch(() => undefined);
  const shipIt = process.platform === 'darwin' ? path.join(ui.home(), 'Library', 'Caches',
    options.channel === 'stable' ? 'io.opentv.desktop.ShipIt' : 'io.opentv.desktop.candidate.ShipIt', 'ShipIt_stderr.log') : undefined;
  const data = await createDesktopArchive({ ...options, shipIt, includeMemory, sidecar });
  await writeFile(result.filePath, data, { mode: 0o600 });
}
