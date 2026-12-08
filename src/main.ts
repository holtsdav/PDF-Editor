import { FuzzySuggestModal, Modal, Notice, Plugin, TFile, View } from 'obsidian';
import type { Events } from 'obsidian';
import { PdfInspectionModal } from './ui/pdf-inspection-modal';
import { findNativePdfs, watchNativePdfs } from './compat/native-pdf';
import { PdfSurface } from './ui/pdf-surface';
import { EXIT_EDITING_EVENT } from './ui/text-editor';
import { VaultSessions } from './pdf/vault-sessions';
import { isRecoveryPath, loadBackups } from './pdf/recovery';
import { loadSavedPreferences, loadToolPreferences } from './pdf/tool-preferences';
import { PdfSettingsTab } from './ui/plugin-settings';
import { watchPdfImportCleanup } from './compat/pdf-import';
import {
  ANNOTATION_VIEW,
  AnnotationView,
  exportMarks,
  releasePageText,
} from './ui/annotation-view';
import type { BackupRecord } from './pdf/recovery';
import fontBytes from '../assets/fonts/NotoSans-Regular.ttf';
import serifBytes from '../assets/fonts/NotoSerif-Regular.ttf';
import monoBytes from '../assets/fonts/NotoSansMono-Regular.ttf';

class PdfPicker extends FuzzySuggestModal<TFile> {
  private choose: (file: TFile) => void;

  constructor(
    plugin: Plugin,
    choose: (file: TFile) => void,
    placeholder = 'Choose a PDF to inspect',
  ) {
    super(plugin.app);
    this.choose = choose;
    this.setPlaceholder(placeholder);
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles().filter((file) => file.extension.toLowerCase() === 'pdf');
  }
  getItemText(file: TFile): string {
    return file.path;
  }
  onChooseItem(file: TFile): void {
    this.choose(file);
  }
}

export default class PdfEditor extends Plugin {
  private modals = new Set<Modal>();
  private editors = new Map<object, PdfSurface>();
  private recentEditors = new Map<
    object,
    { file: TFile; state: ReturnType<PdfSurface['captureState']>; until: number }
  >();
  private sessions!: VaultSessions;
  private backups: Record<string, BackupRecord> = {};
  private preferences = loadToolPreferences(null);
  private persistence: Promise<void> = Promise.resolve();
  /**
   * Per-PDF choice made in this session; falls back to the openInEditor preference.
   * Keyed by file identity, so renaming the PDF or a parent folder keeps the choice.
   */
  private editingOverrides = new WeakMap<TFile, boolean>();
  private headerActions = new WeakMap<View, HTMLElement>();

  private wantsEditor(file: TFile): boolean {
    return this.editingOverrides.get(file) ?? this.sessions.preferences.openInEditor;
  }

  private async toggleEditing(file: TFile): Promise<void> {
    const next = !this.wantsEditor(file);
    if (!next) {
      // Leave the editor only once its edits are safely saved.
      const session = await this.sessions.peek(file)?.catch(() => undefined);
      if (session?.dirty || (session && session.status !== 'saved')) {
        try {
          await session.checkpoint();
          await session.save();
        } catch (error) {
          new Notice(`${file.name} stays in PDF Editor: ${String(error)}`);
          return;
        }
        if (session.dirty || session.status !== 'saved') {
          new Notice(`${file.name} stays in PDF Editor until its edits are saved.`);
          return;
        }
      }
    }
    this.editingOverrides.set(file, next);
    this.scanEditors();
    new Notice(
      next
        ? `Editing ${file.name}. Switch back to use Obsidian's viewer and PDF++.`
        : `${file.name} is back in Obsidian's PDF viewer.`,
    );
  }

  /** Pencil button in every PDF tab header that switches between the native viewer and the editor. */
  /** The editor in the active tab (or an embed in the active note), preferring the focused one. */
  private activeSurface(): PdfSurface | undefined {
    const container = this.app.workspace.getActiveViewOfType(View)?.containerEl;
    const surfaces = [...this.editors.values()].filter(
      (surface) => !!container && surface.isWithin(container),
    );
    return surfaces.find((surface) => surface.hasFocus()) ?? surfaces[0];
  }

  private syncHeaderActions(): void {
    for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
      const view = leaf.view as View & { file?: TFile | null };
      let action = this.headerActions.get(view);
      if (!action && typeof (view as { addAction?: unknown }).addAction === 'function') {
        action = (
          view as View & {
            addAction(icon: string, title: string, callback: () => void): HTMLElement;
          }
        ).addAction('pencil', 'Edit in PDF Editor', () => {
          if (view.file) {
            void this.toggleEditing(view.file);
          }
        });
        this.headerActions.set(view, action);
        this.register(() => action?.remove());
      }
      if (action && view.file) {
        const on = this.wantsEditor(view.file);
        action.toggleClass('is-active', on);
        action.setAttribute(
          'aria-label',
          on ? "Open in Obsidian's PDF viewer" : 'Edit in PDF Editor',
        );
      }
    }
  }

  async onload(): Promise<void> {
    const saved: unknown = await this.loadData();
    if (
      saved &&
      typeof saved === 'object' &&
      'backups' in saved &&
      saved.backups &&
      typeof saved.backups === 'object'
    ) {
      this.backups = loadBackups(
        saved.backups,
        `${this.app.vault.configDir}/plugins/pdf-editor/recovery`,
      );
    }
    this.preferences = loadSavedPreferences(saved);
    this.sessions = new VaultSessions(
      this.app,
      { sans: fontBytes, serif: serifBytes, mono: monoBytes },
      this.backups,
      () => {
        const snapshot = {
          preferences: structuredClone(this.preferences),
          backups: Object.fromEntries(
            Object.entries(this.backups).map(([source, record]) => [source, { ...record }]),
          ),
        };
        this.persistence = this.persistence.catch(() => {}).then(() => this.saveData(snapshot));
        return this.persistence;
      },
      this.preferences,
    );
    await this.sessions.initialize();
    this.addSettingTab(new PdfSettingsTab(this.app, this, this.sessions));
    this.register(
      watchPdfImportCleanup(
        this.app,
        () => this.sessions.preferences.trashImportedOriginals,
        this.sessions.root,
      ),
    );
    this.registerView(
      ANNOTATION_VIEW,
      (leaf) =>
        new AnnotationView(leaf, {
          sessions: this.sessions,
          reveal: (file, page) => void this.revealPage(file, page),
        }),
    );
    this.addRibbonIcon(
      'highlighter',
      'PDF highlights and comments',
      () => void this.showAnnotations(),
    );
    this.addCommand({
      id: 'show-pdf-highlights',
      name: 'Show highlights and comments',
      callback: () => void this.showAnnotations(),
    });
    this.addCommand({
      id: 'export-pdf-highlights',
      name: 'Export highlights and comments to a note',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file?.extension.toLowerCase() !== 'pdf') {
          return false;
        }
        if (!checking) {
          void exportMarks(this.app, this.sessions, file);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'toggle-pdf-editing',
      name: 'Toggle editing of this PDF',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file?.extension.toLowerCase() !== 'pdf') {
          return false;
        }
        if (!checking) {
          void this.toggleEditing(file);
        }
        return true;
      },
    });
    // Editing actions for the PDF in the active tab or note, so they can get hotkeys.
    for (const [action, name] of [
      ['select', 'Select tool'],
      ['text', 'Text box tool'],
      ['marker', 'Highlighter tool'],
      ['scribble', 'Pen tool'],
      ['eraser', 'Eraser tool'],
      ['note', 'Note tool'],
      ['shape', 'Shape tool'],
      ['highlight', 'Highlight selected text'],
      ['underline', 'Underline selected text'],
      ['strikeout', 'Strike through selected text'],
      ['insert-image', 'Insert image…'],
    ] as const) {
      this.addCommand({
        id: `action-${action}`,
        name,
        checkCallback: (checking) => this.activeSurface()?.runAction(action, checking) ?? false,
      });
    }
    this.addCommand({
      id: 'inspect-pdf-form-fields',
      name: 'Inspect form fields',
      callback: () => {
        const active = this.app.workspace.getActiveFile();
        if (active?.extension.toLowerCase() === 'pdf') {
          this.inspect(active);
        } else {
          this.openModal(new PdfPicker(this, (file) => this.inspect(file)));
        }
      },
    });
    this.addCommand({
      id: 'export-pending-pdf-recovery',
      name: 'Export unsaved recovery draft',
      callback: () => {
        const active = this.app.workspace.getActiveFile();
        if (active?.extension.toLowerCase() === 'pdf') {
          void this.exportPendingDraft(active);
        } else {
          this.openModal(
            new PdfPicker(
              this,
              (file) => {
                void this.exportPendingDraft(file);
              },
              'Choose a PDF with a pending recovery draft',
            ),
          );
        }
      },
    });
    const scan = () => this.scanEditors();
    this.register(watchNativePdfs(this.app, scan));
    this.app.workspace.onLayoutReady(scan);
    this.registerInterval(window.setInterval(scan, 500));
    this.registerEvent(this.app.workspace.on('layout-change', scan));
    this.registerEvent(this.app.workspace.on('file-open', scan));
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (file instanceof TFile && file.extension.toLowerCase() === 'pdf') {
          void this.sessions.modified(file).catch((error) => new Notice(String(error)));
        }
      }),
    );
    // The editor's own "Open in Obsidian's PDF viewer" (also inside notes).
    this.registerEvent(
      (this.app.workspace as Events).on(EXIT_EDITING_EVENT, (file: unknown) => {
        if (file instanceof TFile) {
          void this.toggleEditing(file);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        void this.sessions.renamed(file, oldPath).catch((error) => new Notice(String(error)));
      }),
    );
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'pdf') {
          return;
        }
        menu.addItem((item) =>
          item
            .setTitle(
              this.wantsEditor(file) ? "Open in Obsidian's PDF viewer" : 'Edit in PDF Editor',
            )
            .setIcon('pencil')
            .setSection('pdf-editor')
            .onClick(() => void this.toggleEditing(file)),
        );
        menu.addItem((item) =>
          item
            .setTitle('Export highlights and comments to a note')
            .setIcon('file-output')
            .setSection('pdf-editor')
            .onClick(() => void exportMarks(this.app, this.sessions, file)),
        );
        menu.addItem((item) =>
          item
            .setTitle('Inspect form fields')
            .setIcon('file-search')
            .setSection('pdf-editor')
            .onClick(() => this.inspect(file)),
        );
      }),
    );
  }

  private scanEditors(): void {
    this.syncHeaderActions();
    const viewers = findNativePdfs(this.app).filter(
      (viewer) =>
        !isRecoveryPath(viewer.file.path, this.sessions.root) && this.wantsEditor(viewer.file),
    );
    const alive = new Set(viewers.map((viewer) => viewer.identity));
    for (const [identity, recent] of this.recentEditors) {
      if (recent.until < Date.now()) {
        this.recentEditors.delete(identity);
      }
    }
    for (const [identity, editor] of this.editors) {
      if (!alive.has(identity)) {
        this.recentEditors.set(identity, {
          file: editor.file,
          state: editor.captureState(),
          until: Date.now() + 5000,
        });
        this.removeChild(editor);
        this.editors.delete(identity);
      }
    }
    for (const viewer of viewers) {
      let editor = this.editors.get(viewer.identity);
      let state;
      let replacingSameFile = false;
      const recent = this.recentEditors.get(viewer.identity);
      if (recent?.file === viewer.file) {
        state = recent.state;
        replacingSameFile = true;
      }
      this.recentEditors.delete(viewer.identity);
      if (editor && !editor.matches(viewer)) {
        replacingSameFile = editor.file === viewer.file;
        state = editor.captureState(viewer);
        this.removeChild(editor);
        editor = undefined;
      }
      if (!editor) {
        // A native host may be rebuilt after a save. Its replacement is still
        // the same PDF opening, so do not launch another automatic scan.
        editor = this.addChild(
          new PdfSurface(this.app, viewer, this.sessions, state, !replacingSameFile),
        );
        this.editors.set(viewer.identity, editor);
      }
      editor.refresh();
    }
  }

  private async showAnnotations(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(ANNOTATION_VIEW)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      return;
    }
    if (!existing) {
      await leaf.setViewState({ type: ANNOTATION_VIEW, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Jump to a page: in the open editor if there is one, otherwise via Obsidian's viewer. */
  private async revealPage(file: TFile, page: number): Promise<void> {
    const leaf = this.app.workspace
      .getLeavesOfType('pdf')
      .find((item) => (item.view as { file?: TFile | null }).file === file);
    const surfaces = [...this.editors.values()].filter((editor) => editor.file === file);
    if (leaf) {
      this.app.workspace.setActiveLeaf(leaf, { focus: true });
    }
    if (surfaces.length) {
      for (const surface of surfaces) {
        surface.goToPage(page);
      }
      return;
    }
    if (leaf) {
      await leaf.openFile(file, { eState: { subpath: `#page=${page}` } });
    } else {
      await this.app.workspace.openLinkText(`${file.path}#page=${page}`, '', 'tab');
    }
  }

  private inspect(file: TFile): void {
    this.openModal(new PdfInspectionModal(this.app, file));
  }

  private async exportPendingDraft(file: TFile): Promise<void> {
    try {
      const exported = await this.sessions.exportPendingDraft(file);
      new Notice(`Recovered PDF exported as ${exported.path}. The source PDF was not replaced.`);
    } catch (error) {
      new Notice(`Could not export recovery draft: ${String(error)}`);
    }
  }

  private openModal(modal: Modal): void {
    this.modals.add(modal);
    const originalClose = modal.onClose.bind(modal);
    modal.onClose = () => {
      this.modals.delete(modal);
      originalClose();
    };
    modal.open();
  }

  onunload(): void {
    for (const modal of [...this.modals]) {
      modal.close();
    }
    this.modals.clear();
    void this.sessions?.flush();
    this.editors.clear();
    this.recentEditors.clear();
    releasePageText();
  }
}
