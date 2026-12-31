import { App, Editor, FuzzySuggestModal, MarkdownFileInfo, MarkdownView, Menu, Modal, Notice, Plugin, PluginSettingTab, type SettingDefinitionItem, TAbstractFile, TFile, TFolder, Vault, normalizePath, parseLinktext, } from 'obsidian';
import { AutoShrinker, AutoShrinkPreset, AutoShrinkResult, SaveContext, createAutoShrinker, mountShrinker } from './bridge';
import { countMatchingLinks, findLinksInLine, nonNoteMentionsPath, resolveVaultLinkPath, rewriteNoteLinks, videoLinkAtOffset } from './links';
import { AUTO_FORMATS, AUTO_INPUT_FORMATS, AUTO_QUALITIES, AUTO_RESOLUTIONS, AutoQuality, DEFAULT_SETTINGS, FEEDBACK_WORDS, ShrinkJournalEntry, ShrinkerSettings, VIDEO_TYPES, feedbackUrl, formatBytes, freePath, importedVideoStem, isAutoFormatEnabled, isCutShort, isShrinkerOutputName, isVideo, mayReplaceVideo, normalizeSettings, pasteVideoExtension, planVideoBatch, sameBytes, savedLine, sha256Hex, } from './names';
declare const __VIDEO_HTML__: string;
const VIDEO_HTML = __VIDEO_HTML__;
function copyArrayBuffer(raw: ArrayBufferLike): ArrayBuffer {
    if (raw instanceof ArrayBuffer)
        return raw;
    const copy = new ArrayBuffer(raw.byteLength);
    new Uint8Array(copy).set(new Uint8Array(raw));
    return copy;
}
async function toHostBuffer(blob: Blob): Promise<ArrayBuffer> {
    return copyArrayBuffer(await blob.arrayBuffer());
}
const JPEG_XL = 'obsidian://show-plugin?id=jpeg-xl';
const SHRINKER_SITE = 'https://shrinker.video';
const VIDEO_SHRINKER_PLAY = 'https://play.google.com/store/apps/details?id=app.videoshrinker';
const VIDEO_SHRINKER_MS = 'https://apps.microsoft.com/detail/9MZ2ZJMNSP93';
interface BatchSummary {
    shrunk: number;
    kept: number;
    failed: number;
    savedBytes: number;
    beforeBytes: number;
    afterBytes: number;
}
interface SourceSnapshot {
    size: number;
    mtime: number;
    ctime: number;
    sha: string;
}
interface SyncFiles {
    newServerFiles?: {
        path: string;
    }[];
    serverFiles?: Record<string, {
        deleted?: boolean;
    }>;
}
export default class VideoShrinkerPlugin extends Plugin {
    settings: ShrinkerSettings = { ...DEFAULT_SETTINGS, formats: { ...DEFAULT_SETTINGS.formats }, lastRun: [] };
    private createdUntil = new Map<string, number>();
    private initialVaultPaths = new Set<string>();
    private layoutReady = false;
    private layoutReadyAt = 0;
    private unloaded = false;
    private queuedPaths = new Set<string>();
    private activeRunner: AutoShrinker | null = null;
    private queueChain: Promise<void> = Promise.resolve();
    private statusEl: HTMLElement | null = null;
    private cancelBatch = false;
    async onload(): Promise<void> {
        this.unloaded = false;
        this.settings = normalizeSettings(await this.loadData());
        this.snapshotExistingVaultFiles();
        this.statusEl = this.addStatusBarItem();
        this.registerEvent(this.app.workspace.on('editor-paste', (evt, editor, info) => {
            this.onEditorImport(evt, evt.clipboardData?.files, editor, info);
        }));
        this.registerEvent(this.app.workspace.on('editor-drop', (evt, editor, info) => {
            this.onEditorImport(evt, evt.dataTransfer?.files, editor, info);
        }));
        this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
            if (file instanceof TFile && isVideo(file.extension)) {
                menu.addItem(item => item.setTitle('Shrink video').setIcon('film').onClick(() => this.shrink(file)));
            }
            else if (file instanceof TFolder) {
                const all = this.videosInFolder(file);
                if (all.some(f => !isShrinkerOutputName(f.name))) {
                    menu.addItem(item => item.setTitle('Shrink videos in folder').setIcon('film').onClick(() => {
                        this.openBatchSummary(all, file.isRoot() ? 'vault' : file.name);
                    }));
                }
            }
        }));
        this.registerEvent(this.app.workspace.on('files-menu', (menu, files) => {
            const videos = this.videosFromSelection(files);
            if (videos.length > 1) {
                menu.addItem(item => item.setTitle(`Shrink ${videos.length} videos`).setIcon('film').onClick(() => {
                    this.openBatchSummary(videos, `${videos.length} videos`);
                }));
            }
        }));
        this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, info) => {
            const sourcePath = info.file?.path ?? '';
            const linked = this.videoAtEditorCursor(editor, sourcePath);
            if (linked) {
                menu.addItem(item => item.setTitle('Shrink video').setIcon('film').onClick(() => this.shrink(linked)));
            }
        }));
        const hostDoc = this.app.workspace.containerEl.doc;
        if (hostDoc && typeof hostDoc.addEventListener === 'function') {
            this.registerDomEvent(hostDoc, 'contextmenu', (evt: MouseEvent) => {
                const target = evt.target;
                if (!(target instanceof HTMLElement))
                    return;
                const videoEl = target.closest('video');
                if (!videoEl)
                    return;
                const embedEl = videoEl.closest('.internal-embed');
                const rawSrc = embedEl?.getAttribute('src') ?? embedEl?.getAttribute('data-src') ?? '';
                if (!rawSrc)
                    return;
                const sourcePath = this.app.workspace.getActiveFile()?.path ?? '';
                const linked = this.resolveTargetFile(parseLinktext(rawSrc).path, sourcePath);
                if (!(linked instanceof TFile) || !isVideo(linked.extension))
                    return;
                evt.preventDefault();
                const menu = Menu.forEvent(evt);
                menu.addItem(item => item.setTitle('Shrink video').setIcon('film').onClick(() => this.shrink(linked)));
                menu.showAtMouseEvent(evt);
            });
        }
        this.app.workspace.onLayoutReady(() => {
            if (this.unloaded)
                return;
            this.snapshotExistingVaultFiles();
            this.layoutReady = true;
            this.layoutReadyAt = Date.now();
            this.registerEvent(this.app.vault.on('create', file => {
                this.onVaultFileCreated(file);
            }));
        });
        this.addCommand({
            id: 'shrink-video',
            name: 'Shrink a video',
            callback: () => {
                const active = this.app.workspace.getActiveFile();
                if (active && isVideo(active.extension)) {
                    this.shrink(active);
                    return;
                }
                const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (mdView?.file) {
                    const cursorVideo = this.videoAtEditorCursor(mdView.editor, mdView.file.path);
                    if (cursorVideo) {
                        this.shrink(cursorVideo);
                        return;
                    }
                }
                new VideoSuggest(this.app, this).open();
            },
        });
        this.addCommand({
            id: 'shrink-vault-videos',
            name: 'Shrink all videos in vault',
            callback: () => {
                this.openBatchSummary(this.videosInFolder(this.app.vault.getRoot()), 'vault');
            },
        });
        this.addCommand({
            id: 'shrink-folder-videos',
            name: 'Shrink videos in folder',
            callback: () => {
                new FolderSuggest(this.app, this).open();
            },
        });
        this.addCommand({
            id: 'shrink-note-videos',
            name: 'Shrink videos in current note',
            checkCallback: checking => {
                const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
                const note = mdView?.file ?? this.app.workspace.getActiveFile();
                if (!note || note.extension !== 'md')
                    return false;
                const all = this.videosInNote(note, mdView?.editor);
                if (!all.some(f => !isShrinkerOutputName(f.name)))
                    return false;
                if (!checking)
                    this.openBatchSummary(all, note.basename);
                return true;
            },
        });
        this.addCommand({
            id: 'cancel-shrinking',
            name: 'Cancel video shrinking',
            checkCallback: checking => {
                if (!this.activeRunner && this.queuedPaths.size === 0)
                    return false;
                if (!checking)
                    this.cancelActiveBatch();
                return true;
            },
        });
        this.addCommand({
            id: 'undo-shrinking',
            name: 'Undo last video shrinking',
            checkCallback: checking => {
                if (this.settings.lastRun.length === 0 || this.activeRunner || this.queuedPaths.size > 0)
                    return false;
                if (!checking)
                    void this.undoLastRun();
                return true;
            },
        });
        this.addSettingTab(new ShrinkerSettingTab(this.app, this));
    }
    onunload(): void {
        this.unloaded = true;
        this.cancelActiveBatch();
    }
    openBatchSummary(allVideos: TFile[], scopeLabel: string): void {
        if (this.unloaded)
            return;
        if (this.activeRunner || this.queuedPaths.size > 0) {
            new Notice('Video shrinking is already running.');
            return;
        }
        const alreadyShrunk = allVideos.filter(f => isShrinkerOutputName(f.name)).length;
        const targets = allVideos.filter(f => !isShrinkerOutputName(f.name) && !this.queuedPaths.has(f.path));
        if (targets.length === 0) {
            new Notice(`No videos to shrink in ${scopeLabel}.`);
            return;
        }
        new BatchSummaryModal(this.app, this, targets, alreadyShrunk, scopeLabel).open();
    }
    private async toTrash(file: TFile): Promise<void> {
        const files = this.app.fileManager as App['fileManager'] & {
            getTrashOption?: () => unknown;
        };
        await this.app.vault.trash(file, files.getTrashOption?.() !== 'local');
    }
    private async outOfTrash(entry: ShrinkJournalEntry): Promise<TFile | null> {
        const { adapter } = this.app.vault, ending = entry.src.slice(entry.src.lastIndexOf('.'));
        const listed = await adapter.list('.trash').catch(() => null);
        for (const path of listed?.files ?? []) {
            if (!path.endsWith(ending))
                continue;
            const stat = await adapter.stat(path).catch(() => null);
            if (stat?.size !== entry.srcSize)
                continue;
            const bytes = await adapter.readBinary(path).catch(() => null);
            if (!bytes || await sha256Hex(new Uint8Array(bytes)) !== entry.srcSha)
                continue;
            this.markPluginCreated(entry.src);
            const back = await this.app.vault.createBinary(entry.src, bytes, { ctime: stat.ctime, mtime: stat.mtime }).catch(() => null);
            if (!back) {
                this.unmarkPluginCreated(entry.src);
                return null;
            }
            if (!(await this.verifyCreatedOutput(back, new Uint8Array(bytes))))
                return null;
            await adapter.remove(path).catch(() => undefined);
            return back;
        }
        return null;
    }
    private async verifyCreatedOutput(created: TFile, expected: Uint8Array): Promise<boolean> {
        try {
            const back = new Uint8Array(await this.app.vault.readBinary(created));
            if (sameBytes(back, expected))
                return true;
        }
        catch {
            return false;
        }
        try {
            await this.toTrash(created);
        }
        catch {
            void 0;
        }
        return false;
    }
    private async runWhole(runner: AutoShrinker, input: File, preset: AutoShrinkPreset | null, onProgress: (pct: number) => void): Promise<AutoShrinkResult> {
        const out = await runner.run(input, preset, onProgress);
        if (!out.keptOriginal && isCutShort(new Uint8Array(await toHostBuffer(out.file)), new Uint8Array(await input.arrayBuffer()))) {
            throw new Error('This video could not be converted completely. Your original is unchanged.');
        }
        return out;
    }
    private async sourceMayGo(source: TFile, snap: SourceSnapshot, made: TFile): Promise<boolean> {
        const live = this.app.vault.getFileByPath(source.path);
        if (!live)
            return false;
        if (live.stat.size !== snap.size || live.stat.mtime !== snap.mtime)
            return false;
        try {
            const bytes = new Uint8Array(await this.app.vault.readBinary(live));
            return bytes.byteLength === snap.size && await sha256Hex(bytes) === snap.sha
                && mayReplaceVideo(new Uint8Array(await this.app.vault.readBinary(made)), bytes);
        }
        catch {
            return false;
        }
    }
    private async replaceOriginalVerified(source: TFile, created: TFile, snap: SourceSnapshot): Promise<{
        notes: string[];
        removed: boolean;
    }> {
        const notes = await this.discoverReferencingNotes(source);
        const relinked = notes.length > 0
            ? await this.relinkNotesSafely(notes, source, created)
            : { ok: true, updatedNotes: 0, touched: [] as string[] };
        if (!relinked.ok)
            return { notes: relinked.touched, removed: false };
        const usedElsewhere = await this.hasOtherVaultReferences(source);
        if (usedElsewhere)
            return { notes: relinked.touched, removed: false };
        if (!(await this.sourceMayGo(source, snap, created)))
            return { notes: relinked.touched, removed: false };
        try {
            await this.toTrash(source);
            return { notes: relinked.touched, removed: true };
        }
        catch {
            return { notes: relinked.touched, removed: false };
        }
    }
    async undoLastRun(): Promise<void> {
        const journal = [...this.settings.lastRun];
        if (journal.length === 0)
            return;
        let undone = 0;
        const left: string[] = [];
        for (const entry of journal.reverse()) {
            const destFile = this.app.vault.getFileByPath(entry.dest);
            if (!destFile) {
                left.push('The shrunk video is gone.');
                continue;
            }
            const destBytes = await this.app.vault.readBinary(destFile).then(b => new Uint8Array(b)).catch(() => null);
            if (!destBytes || destBytes.byteLength !== entry.destSize || await sha256Hex(destBytes) !== entry.destSha) {
                left.push('The shrunk video was changed since it was made.');
                continue;
            }
            if (await this.hasOtherVaultReferences(destFile)) {
                left.push('The shrunk video is used in a canvas or base.');
                continue;
            }
            const srcFile = this.app.vault.getFileByPath(entry.src) ?? await this.outOfTrash(entry);
            if (!srcFile) {
                left.push('The original video is in the trash.');
                continue;
            }
            const srcBytes = await this.app.vault.readBinary(srcFile).then(b => new Uint8Array(b)).catch(() => null);
            if (!srcBytes || srcBytes.byteLength !== entry.srcSize || await sha256Hex(srcBytes) !== entry.srcSha) {
                left.push('The original video was changed since.');
                continue;
            }
            const noteMap = new Map<string, TFile>();
            for (const n of await this.discoverReferencingNotes(destFile))
                noteMap.set(n.path, n);
            for (const p of entry.notes) {
                const f = this.app.vault.getFileByPath(p);
                if (f && f.extension === 'md')
                    noteMap.set(f.path, f);
            }
            const notes = [...noteMap.values()];
            const relinked = notes.length > 0
                ? await this.relinkNotesSafely(notes, destFile, srcFile)
                : { ok: true, updatedNotes: 0, touched: [] as string[] };
            if (!relinked.ok) {
                left.push('A note link could not be restored.');
                continue;
            }
            try {
                await this.toTrash(destFile);
                undone++;
            }
            catch {
                left.push('The shrunk video could not be moved to the trash.');
            }
        }
        this.settings.lastRun = [];
        await this.saveSettings();
        if (this.unloaded)
            return;
        const label = `${undone} ${undone === 1 ? 'video' : 'videos'}`;
        if (left.length > 0) {
            new Notice(`Undid ${label}. ${left.length} left as they are: ${left[0]}`);
        }
        else {
            new Notice(`Undid ${label}.`);
        }
    }
    private onEditorImport(evt: ClipboardEvent | DragEvent, list: FileList | null | undefined, editor: Editor, info: MarkdownView | MarkdownFileInfo): void {
        if (this.unloaded || !this.settings.convertOnPaste || evt.defaultPrevented || !list?.length)
            return;
        const picked: Array<{
            file: File;
            ext: string;
        }> = [];
        for (const file of Array.from(list)) {
            const ext = pasteVideoExtension(file);
            if (!ext || !isAutoFormatEnabled(ext, this.settings.formats))
                return;
            picked.push({ file, ext });
        }
        if (picked.length === 0)
            return;
        evt.preventDefault();
        const at = editor.getCursor();
        const sourcePath = info.file?.path ?? '';
        const runImport = () => this.importVideos(picked, editor, at, sourcePath);
        const next = this.queueChain.then(runImport, runImport);
        this.queueChain = next.catch(() => { });
    }
    private async importVideos(items: Array<{
        file: File;
        ext: string;
    }>, editor: Editor, at: {
        line: number;
        ch: number;
    }, sourcePath: string): Promise<void> {
        if (this.unloaded)
            return;
        this.cancelBatch = false;
        const links: string[] = [];
        const notes: string[] = [];
        const working = new Notice(items.length > 1 ? `Shrinking ${items.length} videos…` : 'Shrinking video…');
        const runner = createAutoShrinker(this.app.workspace.containerEl.doc, VIDEO_HTML);
        this.activeRunner = runner;
        const preset = {
            resolution: this.settings.resolution,
            quality: this.settings.quality,
            format: this.settings.format,
        };
        try {
            for (let i = 0; i < items.length; i++) {
                if (this.unloaded || this.cancelBatch)
                    break;
                const { file, ext } = items[i];
                try {
                    const rawBuf = copyArrayBuffer(await file.arrayBuffer());
                    if (rawBuf.byteLength === 0)
                        continue;
                    const stem = importedVideoStem(file.name, sourcePath, this.settings.nameAfterNote);
                    const inputName = `${stem}.${ext}`;
                    const prefix = items.length > 1 ? `Shrinking (${i + 1}/${items.length}) ${inputName}` : `Shrinking ${inputName}`;
                    this.setStatusText(prefix);
                    working.setMessage(prefix);
                    const input = new File([rawBuf], inputName, { type: VIDEO_TYPES[ext] ?? 'video/mp4' });
                    const onProgress = (pct: number): void => {
                        const progressLine = `${prefix} · ${pct}%`;
                        this.setStatusText(progressLine);
                        working.setMessage(progressLine);
                    };
                    let out = await this.runWhole(runner, input, preset, onProgress);
                    const own = out.keptOriginal || !out.tells && out.file.size >= rawBuf.byteLength;
                    if (!own && out.file.size >= rawBuf.byteLength)
                        out = await this.runWhole(runner, input, null, onProgress);
                    const outBuf = own ? rawBuf : await toHostBuffer(out.file);
                    const outBytes = new Uint8Array(outBuf);
                    const outPath = await this.availableAttachmentPath(own ? inputName : out.name, sourcePath);
                    this.markPluginCreated(outPath);
                    let created: TFile;
                    try {
                        const opts = typeof file.lastModified === 'number' && file.lastModified > 0 ? { mtime: file.lastModified } : undefined;
                        created = opts
                            ? await this.app.vault.createBinary(outPath, outBuf, opts)
                            : await this.app.vault.createBinary(outPath, outBuf);
                    }
                    catch (e) {
                        this.unmarkPluginCreated(outPath);
                        throw e;
                    }
                    if (!(await this.verifyCreatedOutput(created, outBytes))) {
                        throw new Error('The saved video did not read back the same.');
                    }
                    let link = this.app.fileManager.generateMarkdownLink(created, sourcePath);
                    if (!link.startsWith('!'))
                        link = '!' + link;
                    links.push(link);
                    const saved = savedLine(rawBuf.byteLength, outBuf.byteLength);
                    notes.push(`Saved ${created.path}${saved ? ` · ${saved}` : ' (already compact)'}`);
                }
                catch (e) {
                    if (e instanceof Error && e.name === 'AbortError')
                        break;
                    new Notice(`Could not shrink ${file.name || 'video'}. ${e instanceof Error ? e.message : String(e)}`);
                }
            }
        }
        finally {
            runner.close();
            if (this.activeRunner === runner)
                this.activeRunner = null;
            this.setStatusText('');
            working.hide();
        }
        if (this.unloaded)
            return;
        if (links.length > 0)
            editor.replaceRange(links.join('\n'), at);
        if (notes.length > 0)
            new Notice(notes.join(' · '));
    }
    private async availableAttachmentPath(filename: string, sourcePath: string): Promise<string> {
        const fm = this.app.fileManager as unknown as {
            getAvailablePathForAttachment?: (name: string, src?: string) => Promise<string>;
        };
        if (typeof fm.getAvailablePathForAttachment === 'function') {
            return normalizePath(await fm.getAvailablePathForAttachment(filename, sourcePath));
        }
        const dir = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : '';
        return normalizePath(freePath(dir, filename, p => this.app.vault.getAbstractFileByPath(normalizePath(p)) !== null));
    }
    private snapshotExistingVaultFiles(): void {
        for (const f of this.app.vault.getFiles()) {
            this.initialVaultPaths.add(normalizePath(f.path));
        }
    }
    protected markPluginCreated(path: string): void {
        const now = Date.now();
        for (const [k, until] of this.createdUntil) {
            if (until < now)
                this.createdUntil.delete(k);
        }
        this.createdUntil.set(normalizePath(path), now + 30000);
    }
    protected unmarkPluginCreated(path: string): void {
        this.createdUntil.delete(normalizePath(path));
    }
    private wasPluginCreated(path: string): boolean {
        const norm = normalizePath(path);
        const until = this.createdUntil.get(norm);
        if (until === undefined)
            return false;
        if (Date.now() > until) {
            this.createdUntil.delete(norm);
            return false;
        }
        return true;
    }
    private cameFromSync(path: string): boolean {
        const internal = (this.app as unknown as {
            internalPlugins?: {
                getPluginById?: (id: string) => {
                    instance?: SyncFiles;
                } | undefined;
                plugins?: Record<string, {
                    instance?: SyncFiles;
                }>;
            };
        }).internalPlugins;
        const sync = internal?.getPluginById?.('sync')?.instance ?? internal?.plugins?.sync?.instance;
        const known = sync?.serverFiles && Object.hasOwn(sync.serverFiles, path) ? sync.serverFiles[path] : undefined;
        return !!sync?.newServerFiles?.some(file => file.path === path) || !!known && !known.deleted;
    }
    private async settled(file: TFile): Promise<void> {
        for (let seen = ''; !this.unloaded && !this.cancelBatch;) {
            const now = `${file.stat.size} ${file.stat.mtime}`;
            if (now === seen)
                return;
            seen = now;
            await sleep(1000);
        }
    }
    private isHiddenOrTempSyncPath(path: string): boolean {
        const segments = normalizePath(path).split('/');
        if (segments.some(s => s.startsWith('.') || s.startsWith('~')))
            return true;
        return /\.(?:tmp|part|icloud|partial)$/i.test(path);
    }
    private hasShrunkCompanion(file: TFile): boolean {
        const dir = file.parent?.path && file.parent.path !== '/' ? normalizePath(file.parent.path) : '';
        const prefix = file.basename.toLowerCase() + '-';
        const siblings = file.parent?.children ?? this.app.vault.getFiles();
        for (const item of siblings) {
            if (!(item instanceof TFile) || item.path === file.path)
                continue;
            const itemDir = item.parent?.path && item.parent.path !== '/' ? normalizePath(item.parent.path) : '';
            if (itemDir !== dir)
                continue;
            if (item.name.toLowerCase().startsWith(prefix) && isShrinkerOutputName(item.name))
                return true;
        }
        return false;
    }
    async saveSettings(): Promise<void> {
        await this.saveData(this.settings);
    }
    waitForIdle(): Promise<void> {
        return this.queueChain;
    }
    shrink(source: TFile): void {
        new ShrinkerModal(this.app, this, source).open();
    }
    async keep(source: TFile, file: Blob, name: string, context?: Partial<SaveContext>): Promise<string> {
        const vault = this.app.vault;
        const isInitial = context?.isInitialSource !== false;
        let srcSnap: SourceSnapshot | null = null;
        if (isInitial) {
            const live = vault.getFileByPath(source.path);
            if (live) {
                const srcBytes = await vault.readBinary(live).then(b => new Uint8Array(b)).catch(() => null);
                if (srcBytes) {
                    srcSnap = {
                        size: live.stat.size,
                        mtime: live.stat.mtime,
                        ctime: live.stat.ctime,
                        sha: await sha256Hex(srcBytes),
                    };
                }
            }
        }
        const outBuf = await toHostBuffer(file);
        const outBytes = new Uint8Array(outBuf);
        const rawPath = freePath(source.parent?.path ?? '', name, p => vault.getAbstractFileByPath(normalizePath(p)) !== null);
        const path = normalizePath(rawPath);
        this.markPluginCreated(path);
        let created: TFile;
        try {
            created = await vault.createBinary(path, outBuf);
        }
        catch (e) {
            this.unmarkPluginCreated(path);
            throw e;
        }
        if (!(await this.verifyCreatedOutput(created, outBytes))) {
            throw new Error('The saved video did not read back the same.');
        }
        const baseSize = typeof context?.openedSize === 'number' && context.openedSize > 0 ? context.openedSize : source.stat.size;
        const tell = (originalGone: boolean) => {
            const saved = savedLine(baseSize, outBytes.byteLength, originalGone);
            new Notice(saved ? `Saved ${path} · ${saved}` : `Saved ${path}`);
        };
        if (isInitial && created.path !== source.path) {
            const destSha = await sha256Hex(outBytes);
            if (this.settings.replaceOriginal && context?.whole && srcSnap && outBytes.byteLength < baseSize) {
                const replaced = await this.replaceOriginalVerified(source, created, srcSnap);
                tell(replaced.removed);
                this.settings.lastRun = [{
                        src: source.path,
                        dest: created.path,
                        notes: replaced.notes,
                        removed: replaced.removed,
                        srcSize: srcSnap.size,
                        srcSha: srcSnap.sha,
                        destSize: outBytes.byteLength,
                        destSha,
                    }];
                await this.saveSettings();
            }
            else {
                tell(false);
                if (srcSnap) {
                    this.settings.lastRun = [{
                            src: source.path,
                            dest: created.path,
                            notes: [],
                            removed: false,
                            srcSize: srcSnap.size,
                            srcSha: srcSnap.sha,
                            destSize: outBytes.byteLength,
                            destSha,
                        }];
                    await this.saveSettings();
                }
                const notes = await this.discoverReferencingNotes(source);
                if (notes.length > 0) {
                    new UpdateLinksModal(this.app, this, source, created, notes).open();
                }
            }
        }
        else
            tell(false);
        return path;
    }
    videosInFolder(folder: TFolder): TFile[] {
        const out: TFile[] = [];
        Vault.recurseChildren(folder, item => {
            if (item instanceof TFile && isVideo(item.extension))
                out.push(item);
        });
        return out;
    }
    private videosFromSelection(files: TAbstractFile[]): TFile[] {
        const seen = new Set<string>();
        const out: TFile[] = [];
        const add = (f: TFile) => {
            if (!isVideo(f.extension) || seen.has(f.path))
                return;
            seen.add(f.path);
            out.push(f);
        };
        for (const item of files) {
            if (item instanceof TFile)
                add(item);
            else if (item instanceof TFolder) {
                for (const child of this.videosInFolder(item))
                    add(child);
            }
        }
        return out;
    }
    private resolveTargetFile(linkpath: string, sourcePath: string): TFile | null {
        const clean = linkpath.split('#')[0].split('^')[0].trim();
        if (!clean)
            return null;
        if (!clean.startsWith('./') && !clean.startsWith('../')) {
            const dest = this.app.metadataCache.getFirstLinkpathDest(clean, sourcePath);
            if (dest instanceof TFile)
                return dest;
        }
        const allPaths = this.app.vault.getFiles().map(f => normalizePath(f.path));
        const resolved = resolveVaultLinkPath(allPaths, normalizePath(sourcePath), clean);
        return resolved ? this.app.vault.getFileByPath(resolved) : null;
    }
    private linkMatchesFile(linkpath: string, notePath: string, target: TFile): boolean {
        const dest = this.resolveTargetFile(linkpath, notePath);
        if (dest)
            return dest.path === target.path;
        const norm = normalizePath(linkpath);
        return norm === target.path;
    }
    private videoAtEditorCursor(editor: Editor, sourcePath: string): TFile | null {
        const cursor = editor.getCursor();
        const line = editor.getLine(cursor.line);
        const linkpath = videoLinkAtOffset(line, cursor.ch);
        if (!linkpath)
            return null;
        const dest = this.resolveTargetFile(linkpath, sourcePath);
        return dest && isVideo(dest.extension) ? dest : null;
    }
    private videosInNote(note: TFile, editor?: Editor): TFile[] {
        const seen = new Set<string>();
        const out: TFile[] = [];
        const addTarget = (linkpath: string) => {
            const dest = this.resolveTargetFile(linkpath, note.path);
            if (dest && isVideo(dest.extension) && !seen.has(dest.path)) {
                seen.add(dest.path);
                out.push(dest);
            }
        };
        const resolved = this.app.metadataCache.resolvedLinks[note.path];
        if (resolved) {
            for (const targetPath of Object.keys(resolved)) {
                const f = this.app.vault.getFileByPath(targetPath);
                if (f && isVideo(f.extension) && !seen.has(f.path)) {
                    seen.add(f.path);
                    out.push(f);
                }
            }
        }
        if (editor) {
            const text = editor.getValue();
            for (const line of text.split('\n')) {
                for (const link of findLinksInLine(line))
                    addTarget(link.linkpath);
            }
        }
        return out;
    }
    private async readCached(file: TFile): Promise<string> {
        return typeof this.app.vault.cachedRead === 'function' ? this.app.vault.cachedRead(file) : this.app.vault.read(file);
    }
    referencingNotes(source: TFile): TFile[] {
        const seen = new Set<string>();
        const notes: TFile[] = [];
        const addNote = (note: TFile) => {
            if (note.extension === 'md' && !seen.has(note.path)) {
                seen.add(note.path);
                notes.push(note);
            }
        };
        const resolved = this.app.metadataCache.resolvedLinks ?? {};
        for (const [notePath, targets] of Object.entries(resolved)) {
            if (targets && targets[source.path] > 0) {
                const note = this.app.vault.getFileByPath(notePath);
                if (note)
                    addNote(note);
            }
        }
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (activeView?.file && !seen.has(activeView.file.path)) {
            const matches = this.videosInNote(activeView.file, activeView.editor);
            if (matches.some(v => v.path === source.path))
                addNote(activeView.file);
        }
        const leavesFn = (this.app.workspace as unknown as {
            getLeavesOfType?: (type: string) => Array<{
                view?: unknown;
            }>;
        }).getLeavesOfType;
        if (typeof leavesFn === 'function') {
            for (const leaf of leavesFn.call(this.app.workspace, 'markdown') ?? []) {
                const view = leaf?.view;
                if (view instanceof MarkdownView && view.file && !seen.has(view.file.path)) {
                    const matches = this.videosInNote(view.file, view.editor);
                    if (matches.some(v => v.path === source.path))
                        addNote(view.file);
                }
            }
        }
        return notes;
    }
    private async saveOpen(): Promise<boolean> {
        const views: {
            file?: TFile | null;
            save?: () => Promise<void>;
        }[] = [];
        this.app.workspace.iterateAllLeaves(leaf => { views.push(leaf.view as object); });
        let saved = true;
        for (const view of views) {
            if (view?.file && typeof view.save === 'function')
                await view.save().catch(() => { saved = false; });
        }
        return saved;
    }
    private async discoverReferencingNotes(source: TFile): Promise<TFile[]> {
        await this.saveOpen();
        const notes = this.referencingNotes(source);
        const seen = new Set<string>(notes.map(n => n.path));
        const mdFiles = typeof this.app.vault.getMarkdownFiles === 'function'
            ? this.app.vault.getMarkdownFiles()
            : this.app.vault.getFiles().filter(f => f.extension === 'md');
        for (const note of mdFiles) {
            if (seen.has(note.path))
                continue;
            try {
                const content = await this.readCached(note);
                if (countMatchingLinks(content, lp => this.linkMatchesFile(lp, note.path, source)) > 0) {
                    seen.add(note.path);
                    notes.push(note);
                }
            }
            catch {
                seen.add(note.path);
                notes.push(note);
            }
        }
        return notes;
    }
    private async hasOtherVaultReferences(source: TFile): Promise<boolean> {
        if (!(await this.saveOpen()))
            return true;
        const resolved = this.app.metadataCache.resolvedLinks ?? {};
        for (const [refPath, targets] of Object.entries(resolved)) {
            if (!refPath.endsWith('.md') && targets && targets[source.path] > 0)
                return true;
        }
        for (const f of this.app.vault.getFiles()) {
            const ext = f.extension.toLowerCase();
            if (ext !== 'canvas' && ext !== 'base')
                continue;
            try {
                const text = await this.readCached(f);
                if (nonNoteMentionsPath(text, source.path))
                    return true;
            }
            catch {
                return true;
            }
        }
        return false;
    }
    async updateNotesPointingAt(notes: TFile[], oldFile: TFile, newFile: TFile): Promise<number> {
        const res = await this.relinkNotesSafely(notes, oldFile, newFile);
        if (res.touched.length > 0) {
            const entry = this.settings.lastRun.find(e => e.src === oldFile.path && e.dest === newFile.path);
            if (entry) {
                entry.notes = [...new Set([...entry.notes, ...res.touched])];
                await this.saveSettings();
            }
        }
        return res.updatedNotes;
    }
    private async relinkNotesSafely(notes: TFile[], oldFile: TFile, newFile: TFile): Promise<{
        ok: boolean;
        updatedNotes: number;
        touched: string[];
    }> {
        let updatedNotes = 0;
        let ok = true;
        const touched: string[] = [];
        for (const note of notes) {
            try {
                let changed = 0;
                await this.app.vault.process(note, content => {
                    const res = rewriteNoteLinks(content, linkpath => this.linkMatchesFile(linkpath, note.path, oldFile), ({ embed, subpath, alias }) => {
                        const generated = this.app.fileManager.generateMarkdownLink(newFile, note.path, subpath, alias ?? '');
                        if (embed)
                            return generated.startsWith('!') ? generated : `!${generated}`;
                        return generated.startsWith('!') ? generated.slice(1) : generated;
                    });
                    changed = res.count;
                    return res.text;
                });
                const after = await this.app.vault.read(note);
                if (countMatchingLinks(after, lp => this.linkMatchesFile(lp, note.path, oldFile)) > 0)
                    ok = false;
                if (changed > 0) {
                    const resolvedToNew = countMatchingLinks(after, lp => this.linkMatchesFile(lp, note.path, newFile));
                    if (resolvedToNew < changed)
                        ok = false;
                    updatedNotes++;
                    touched.push(note.path);
                }
            }
            catch {
                ok = false;
            }
        }
        return { ok, updatedNotes, touched };
    }
    private onVaultFileCreated(file: TAbstractFile): void {
        if (!this.layoutReady || this.unloaded || !this.settings.autoShrink)
            return;
        if (!(file instanceof TFile) || !isVideo(file.extension))
            return;
        if (!isAutoFormatEnabled(file.extension, this.settings.formats))
            return;
        const normPath = normalizePath(file.path);
        if (this.wasPluginCreated(normPath))
            return;
        if (this.initialVaultPaths.has(normPath))
            return;
        if (this.isHiddenOrTempSyncPath(normPath))
            return;
        if (isShrinkerOutputName(file.name))
            return;
        if (this.cameFromSync(normPath))
            return;
        if (file.stat && file.stat.ctime > 0 && file.stat.mtime > 0 && this.layoutReadyAt > 0
            && file.stat.ctime < this.layoutReadyAt - 5000 && file.stat.mtime < this.layoutReadyAt - 5000) {
            return;
        }
        if (this.hasShrunkCompanion(file))
            return;
        if (this.queuedPaths.has(normPath))
            return;
        this.enqueueFiles([file], null);
    }
    async shrinkBatch(files: TFile[], scopeLabel: string): Promise<void> {
        const targets = files.filter(f => !this.queuedPaths.has(f.path));
        if (targets.length === 0) {
            new Notice(`No videos to shrink in ${scopeLabel}.`);
            return;
        }
        this.enqueueFiles(targets, scopeLabel);
        await this.queueChain;
    }
    private cancelActiveBatch(): void {
        this.cancelBatch = true;
        this.queuedPaths.clear();
        this.activeRunner?.cancel();
        this.setStatusText('');
    }
    private setStatusText(text: string): void {
        if (this.statusEl)
            this.statusEl.textContent = text;
    }
    private enqueueFiles(files: TFile[], batchLabel: string | null): void {
        for (const f of files)
            this.queuedPaths.add(f.path);
        const runTask = async () => {
            this.cancelBatch = false;
            const isBatch = batchLabel !== null || files.length > 1;
            const notice = isBatch ? new Notice(`Shrinking videos (0/${files.length})`) : null;
            const replaceOriginal = this.settings.replaceOriginal;
            const runner = createAutoShrinker(this.app.workspace.containerEl.doc, VIDEO_HTML, replaceOriginal);
            this.activeRunner = runner;
            const summary: BatchSummary = { shrunk: 0, kept: 0, failed: 0, savedBytes: 0, beforeBytes: 0, afterBytes: 0 };
            const leftOut = new Set<string>();
            const leftOutLine = (what: string[]) => what.length ? `${what.length > 1 ? `${what.slice(0, -1).join(', ')} and ` : ''}${what.at(-1)} left out` : '';
            const journal: ShrinkJournalEntry[] = [];
            const preset = {
                resolution: this.settings.resolution,
                quality: this.settings.quality,
                format: this.settings.format,
            };
            try {
                for (let i = 0; i < files.length; i++) {
                    if (this.cancelBatch)
                        break;
                    const current = this.app.vault.getFileByPath(files[i].path);
                    this.queuedPaths.delete(files[i].path);
                    if (!current)
                        continue;
                    if (batchLabel === null)
                        await this.settled(current);
                    if (this.cancelBatch || this.unloaded)
                        break;
                    if (batchLabel === null && (this.wasPluginCreated(current.path) || this.hasShrunkCompanion(current)))
                        continue;
                    const prefix = `Shrinking (${i + 1}/${files.length}) ${current.name}`;
                    this.setStatusText(prefix);
                    notice?.setMessage(prefix);
                    try {
                        const beforeStat = {
                            size: current.stat.size,
                            mtime: current.stat.mtime,
                            ctime: current.stat.ctime,
                        };
                        const data = await this.app.vault.readBinary(current);
                        if (data.byteLength === 0)
                            continue;
                        const srcBytes = new Uint8Array(data);
                        const srcSha = await sha256Hex(srcBytes);
                        if (current.stat.size !== beforeStat.size || current.stat.mtime !== beforeStat.mtime) {
                            summary.failed++;
                            continue;
                        }
                        const srcSnap: SourceSnapshot = { ...beforeStat, sha: srcSha };
                        const input = new File([data], current.name, { type: VIDEO_TYPES[current.extension.toLowerCase()], lastModified: current.stat.mtime });
                        const out = await this.runWhole(runner, input, preset, pct => {
                            const progressLine = `${prefix} · ${pct}%`;
                            this.setStatusText(progressLine);
                            notice?.setMessage(progressLine);
                        });
                        if (out.keptOriginal || out.file.size >= data.byteLength) {
                            summary.kept++;
                            if (!isBatch)
                                new Notice(`Kept ${current.path} (already compact)`);
                            continue;
                        }
                        const outBuf = await toHostBuffer(out.file);
                        const outBytes = new Uint8Array(outBuf);
                        const rawPath = freePath(current.parent?.path ?? '', out.name, p => this.app.vault.getAbstractFileByPath(normalizePath(p)) !== null);
                        const outPath = normalizePath(rawPath);
                        this.markPluginCreated(outPath);
                        let created: TFile;
                        try {
                            created = await this.app.vault.createBinary(outPath, outBuf);
                        }
                        catch (e) {
                            this.unmarkPluginCreated(outPath);
                            throw e;
                        }
                        if (!(await this.verifyCreatedOutput(created, outBytes))) {
                            throw new Error('The saved video did not read back the same.');
                        }
                        const destSha = await sha256Hex(outBytes);
                        summary.shrunk++;
                        for (const what of out.leftOut ?? [])
                            leftOut.add(what);
                        summary.beforeBytes += data.byteLength;
                        summary.afterBytes += outBytes.byteLength;
                        let touchedNotes: string[] = [];
                        let removedOriginal = false;
                        if (replaceOriginal && out.whole) {
                            const replaced = await this.replaceOriginalVerified(current, created, srcSnap);
                            touchedNotes = replaced.notes;
                            removedOriginal = replaced.removed;
                        }
                        if (removedOriginal)
                            summary.savedBytes += data.byteLength - outBytes.byteLength;
                        journal.push({
                            src: current.path,
                            dest: created.path,
                            notes: touchedNotes,
                            removed: removedOriginal,
                            srcSize: srcSnap.size,
                            srcSha: srcSnap.sha,
                            destSize: outBytes.byteLength,
                            destSha,
                        });
                        if (!isBatch) {
                            const saved = savedLine(data.byteLength, outBytes.byteLength, removedOriginal);
                            new Notice([`Saved ${outPath}`, saved, leftOutLine(out.leftOut ?? [])].filter(Boolean).join(' · '));
                        }
                    }
                    catch (e) {
                        if (e instanceof Error && e.name === 'AbortError')
                            break;
                        summary.failed++;
                        if (!isBatch) {
                            new Notice(`Could not shrink ${current.name}. ${e instanceof Error ? e.message : String(e)}`);
                        }
                    }
                }
            }
            finally {
                for (const f of files)
                    this.queuedPaths.delete(f.path);
                runner.close();
                if (this.activeRunner === runner)
                    this.activeRunner = null;
                this.setStatusText('');
                notice?.hide();
            }
            if (journal.length > 0) {
                this.settings.lastRun = journal;
                await this.saveSettings();
            }
            if (this.cancelBatch) {
                new Notice('Video shrinking canceled.');
                return;
            }
            if (isBatch) {
                const parts: string[] = [];
                if (summary.shrunk > 0) {
                    parts.push(`Shrunk ${summary.shrunk} ${summary.shrunk === 1 ? 'video' : 'videos'}, ${formatBytes(summary.beforeBytes)} to ${formatBytes(summary.afterBytes)}${summary.savedBytes ? `, saved ${formatBytes(summary.savedBytes)}` : ''}`);
                }
                else {
                    parts.push('No videos needed shrinking');
                }
                if (summary.kept > 0)
                    parts.push(`${summary.kept} already compact`);
                if (summary.failed > 0)
                    parts.push(`${summary.failed} failed`);
                if (leftOut.size)
                    parts.push(leftOutLine([...leftOut]));
                new Notice(parts.join(' · '));
            }
        };
        const next = this.queueChain.then(runTask, runTask);
        this.queueChain = next.catch(() => { });
    }
}
class ShrinkerModal extends Modal {
    constructor(app: App, private plugin: VideoShrinkerPlugin, private source: TFile) { super(app); }
    onOpen(): void {
        this.modalEl.addClass('video-shrinker-modal', 'rapier-look');
        const shrinker = mountShrinker(this.contentEl, VIDEO_HTML, (file, name, context) => this.plugin.keep(this.source, file, name, context), {
            deferReveal: true,
            keepPlace: this.plugin.settings.replaceOriginal,
            onRequestClose: () => {
                if (this.containerEl?.nextElementSibling?.classList.contains('modal-container'))
                    return;
                this.close();
            },
        });
        const source = this.source;
        void (async () => {
            try {
                const data = await this.app.vault.readBinary(source);
                await shrinker.open(new File([data], source.name, { type: VIDEO_TYPES[source.extension.toLowerCase()], lastModified: source.stat.mtime }));
            }
            catch (e: unknown) {
                shrinker.reveal?.();
                new Notice(`Could not open ${source.name}. ${e instanceof Error ? e.message : String(e)}`);
            }
        })();
    }
    onClose(): void {
        this.contentEl.empty();
    }
}
class BatchSummaryModal extends Modal {
    private started = false;
    constructor(app: App, private plugin: VideoShrinkerPlugin, private targets: TFile[], private alreadyShrunk: number, private scopeLabel: string) {
        super(app);
    }
    onOpen(): void {
        this.modalEl.addClass('rapier-look');
        const preset = {
            resolution: this.plugin.settings.resolution,
            quality: this.plugin.settings.quality,
            format: this.plugin.settings.format,
        };
        const plan = planVideoBatch(this.targets.map(f => ({ path: f.path, name: f.name, size: f.stat.size })), preset, p => this.app.vault.getAbstractFileByPath(normalizePath(p)) !== null);
        const head = this.contentEl.createDiv({ cls: 'video-shrinker-summary' });
        if (plan.rows.length === 0) {
            head.createDiv({ cls: 'video-shrinker-summary-sizes', text: 'No videos to shrink' });
        }
        else {
            const sizes = head.createDiv({ cls: 'video-shrinker-summary-sizes' });
            sizes.createSpan({ text: formatBytes(plan.totalBefore) });
            sizes.createSpan({ cls: 'video-shrinker-summary-arrow', text: '→' });
            sizes.createSpan({ cls: 'video-shrinker-summary-after', text: `about ${formatBytes(plan.totalAfter)}` });
            const savedPct = plan.totalBefore > 0 && plan.totalAfter < plan.totalBefore
                ? Math.floor((1 - plan.totalAfter / plan.totalBefore) * 100)
                : 0;
            const countLabel = `${plan.rows.length} ${plan.rows.length === 1 ? 'video' : 'videos'}`;
            head.createDiv({
                cls: 'video-shrinker-summary-caption',
                text: [countLabel, savedPct > 0 ? `${savedPct}% smaller` : ''].filter(Boolean).join(' · '),
            });
        }
        if (this.alreadyShrunk > 0) {
            head.createDiv({
                cls: 'video-shrinker-summary-caption',
                text: `${this.alreadyShrunk} already shrunk`,
            });
        }
        if (plan.rows.length > 0) {
            const list = this.contentEl.createDiv({ cls: 'video-shrinker-list' });
            for (const r of plan.rows.slice(0, 200)) {
                const line = list.createDiv({ cls: 'video-shrinker-row' });
                const name = line.createDiv({ cls: 'video-shrinker-row-name' });
                const slash = r.dest.lastIndexOf('/');
                const dir = slash < 0 ? '' : r.dest.slice(0, slash);
                const base = r.dest.slice(slash + 1);
                name.createSpan({ text: base });
                if (dir)
                    name.createSpan({ cls: 'video-shrinker-row-folder', text: dir });
                line.createSpan({ cls: 'video-shrinker-row-size', text: formatBytes(r.before) });
            }
            if (plan.rows.length > 200) {
                list.createDiv({ cls: 'video-shrinker-row video-shrinker-row-more', text: `and ${plan.rows.length - 200} more` });
            }
        }
        const noteParts = [
            this.plugin.settings.replaceOriginal
                ? 'Originals go to the trash once the new videos are verified and their links are updated.'
                : 'Originals stay beside the smaller videos.',
            this.plugin.settings.format === 'jxl' ? 'Other devices need the JPEG XL plugin to show animated JPEG XL.' : '',
        ].filter(Boolean);
        this.contentEl.createEl('p', {
            cls: 'video-shrinker-prompt-note video-shrinker-note',
            text: noteParts.join(' '),
        });
        const actions = this.contentEl.createDiv({ cls: 'video-shrinker-prompt-actions' });
        const cancelBtn = actions.createEl('button', {
            text: 'Cancel',
            attr: { type: 'button' },
        });
        cancelBtn.addEventListener('click', () => this.close());
        const shrinkLabel = plan.rows.length > 1 ? `Shrink ${plan.rows.length} videos` : 'Shrink video';
        const shrinkBtn = actions.createEl('button', {
            cls: 'rapier-primary',
            text: shrinkLabel,
            attr: { type: 'button' },
        });
        if (plan.rows.length === 0)
            shrinkBtn.setAttribute('disabled', 'true');
        shrinkBtn.addEventListener('click', () => { void this.confirmShrink(); });
    }
    async confirmShrink(): Promise<void> {
        if (this.started || this.targets.length === 0)
            return;
        this.started = true;
        this.close();
        await this.plugin.shrinkBatch(this.targets, this.scopeLabel);
    }
    onClose(): void {
        this.contentEl.empty();
    }
}
class UpdateLinksModal extends Modal {
    constructor(app: App, private plugin: VideoShrinkerPlugin, private oldFile: TFile, private newFile: TFile, private notes: TFile[]) {
        super(app);
    }
    onOpen(): void {
        this.modalEl.addClass('rapier-look');
        const wrap = this.contentEl.createDiv({ cls: 'video-shrinker-prompt' });
        const targetLabel = this.notes.length === 1 ? `"${this.notes[0].basename}"` : `${this.notes.length} notes`;
        wrap.createEl('p', {
            cls: 'video-shrinker-prompt-title',
            text: `Point ${targetLabel} at ${this.newFile.name}?`,
        });
        wrap.createEl('p', {
            cls: 'video-shrinker-prompt-note',
            text: `The original video stays at ${this.oldFile.path}.`,
        });
        const actions = wrap.createDiv({ cls: 'video-shrinker-prompt-actions' });
        const confirmBtn = actions.createEl('button', {
            cls: 'rapier-primary',
            text: 'Update links',
            attr: { type: 'button' },
        });
        confirmBtn.addEventListener('click', () => { void this.confirmUpdate(); });
        const keepBtn = actions.createEl('button', {
            text: 'Keep current links',
            attr: { type: 'button' },
        });
        keepBtn.addEventListener('click', () => this.close());
    }
    async confirmUpdate(): Promise<void> {
        const count = await this.plugin.updateNotesPointingAt(this.notes, this.oldFile, this.newFile);
        this.close();
        if (count > 0) {
            new Notice(`Updated links in ${count} ${count === 1 ? 'note' : 'notes'}.`);
        }
    }
    onClose(): void {
        this.contentEl.empty();
    }
}
class VideoSuggest extends FuzzySuggestModal<TFile> {
    constructor(app: App, private plugin: VideoShrinkerPlugin) {
        super(app);
        this.setPlaceholder('Choose a video to shrink');
    }
    getItems(): TFile[] {
        return this.app.vault.getFiles().filter(f => isVideo(f.extension));
    }
    getItemText(file: TFile): string {
        return file.path;
    }
    onChooseItem(file: TFile): void {
        this.plugin.shrink(file);
    }
}
class FolderSuggest extends FuzzySuggestModal<TFolder> {
    constructor(app: App, private plugin: VideoShrinkerPlugin) {
        super(app);
        this.setPlaceholder('Choose a folder of videos to shrink');
    }
    getItems(): TFolder[] {
        const root = this.app.vault.getRoot();
        return [root, ...this.app.vault.getAllFolders(false)].filter(f => this.plugin.videosInFolder(f).some(v => !isShrinkerOutputName(v.name)));
    }
    getItemText(folder: TFolder): string {
        return folder.isRoot() ? '/' : folder.path;
    }
    onChooseItem(folder: TFolder): void {
        const videos = this.plugin.videosInFolder(folder).filter(f => !isShrinkerOutputName(f.name));
        void this.plugin.shrinkBatch(videos, folder.isRoot() ? 'vault' : folder.path);
    }
}
class ShrinkerSettingTab extends PluginSettingTab {
    private formatsRowEl: HTMLElement | null = null;
    private feedbackKind = 'bug';
    private feedbackText = '';
    constructor(app: App, private plugin: VideoShrinkerPlugin) {
        super(app, plugin);
    }
    private syncFormatsQuiet(): void {
        if (!this.formatsRowEl)
            return;
        const quiet = !this.plugin.settings.autoShrink && !this.plugin.settings.convertOnPaste;
        if (quiet)
            this.formatsRowEl.addClass('is-quiet');
        else
            this.formatsRowEl.removeClass('is-quiet');
    }
    getSettingDefinitions(): SettingDefinitionItem[] {
        const resolutions = Object.fromEntries(AUTO_RESOLUTIONS.map(r => [String(r), r === 0 ? 'Original' : `${r}p`]));
        const qualities: Record<AutoQuality, string> = { low: 'Small', medium: 'Balanced', high: 'High', 'very-high': 'Very high' };
        const formats = Object.fromEntries(Object.entries(AUTO_FORMATS).map(([id, spec]) => [id, spec.label]));
        return [
            { type: 'group', items: [
                    { name: 'Shrink new videos automatically', desc: 'Compress and convert new videos added to the vault using the options below.',
                        aliases: ['automatic', 'import'], control: { type: 'toggle', key: 'autoShrink' } },
                    { name: 'Convert pasted and dropped videos', desc: 'Compress and convert videos pasted or dropped into a note.',
                        aliases: ['paste', 'drop', 'import'], control: { type: 'toggle', key: 'convertOnPaste' } },
                    { name: 'Formats', aliases: ['mp4', 'mov', 'webm', 'mkv', 'format', 'types'],
                        render: setting => {
                            setting.setName('Formats');
                            setting.settingEl.addClass('video-shrinker-sub-setting', 'video-shrinker-formats');
                            this.formatsRowEl = setting.settingEl;
                            this.syncFormatsQuiet();
                            const host = setting.controlEl ?? setting.settingEl;
                            const row = host.createDiv({ cls: 'video-shrinker-badges' });
                            for (const spec of AUTO_INPUT_FORMATS) {
                                const on = this.plugin.settings.formats[spec.id] === true;
                                const btn = row.createEl('button', {
                                    cls: on ? 'video-shrinker-badge is-active' : 'video-shrinker-badge',
                                    text: spec.label,
                                    attr: { type: 'button', 'aria-pressed': String(on) },
                                });
                                btn.addEventListener('click', () => {
                                    const next = !this.plugin.settings.formats[spec.id];
                                    this.plugin.settings.formats[spec.id] = next;
                                    if (next)
                                        btn.addClass('is-active');
                                    else
                                        btn.removeClass('is-active');
                                    btn.setAttribute('aria-pressed', String(next));
                                    void this.plugin.saveSettings();
                                });
                            }
                        } },
                    { name: 'Name after the note', aliases: ['rename', 'name', 'paste'],
                        render: setting => {
                            setting.setName('Name after the note');
                            setting.settingEl.addClass('video-shrinker-sub-setting');
                            setting.addToggle(t => t.setValue(this.plugin.settings.nameAfterNote).onChange(async (v) => {
                                this.plugin.settings.nameAfterNote = v;
                                await this.plugin.saveSettings();
                            }));
                        } },
                    { name: 'Size', desc: 'Maximum short edge for automatic and batch shrinking. Smaller videos are never enlarged.',
                        aliases: ['resolution'], control: { type: 'dropdown', key: 'resolution', options: resolutions } },
                    { name: 'Quality', desc: 'Target visual quality for automatic and batch shrinking.', control: { type: 'dropdown', key: 'quality', options: qualities } },
                    { name: 'Format', desc: 'Output format for automatic and batch shrinking, including animated JPEG XL.',
                        aliases: ['codec', 'container'], control: { type: 'dropdown', key: 'format', options: formats } },
                    { name: 'Replace original video', desc: 'After conversion, verification and link updating, move original to trash. Off: originals kept.',
                        aliases: ['trash', 'delete'], control: { type: 'toggle', key: 'replaceOriginal' } },
                    { name: 'Shrink existing videos', desc: 'Shrink every video currently in the vault using the options above.',
                        render: setting => {
                            setting.setName('Shrink existing videos')
                                .setDesc('Shrink every video currently in the vault using the options above.')
                                .addButton(b => b.setButtonText('Shrink').onClick(() => {
                                this.plugin.openBatchSummary(this.plugin.videosInFolder(this.app.vault.getRoot()), 'vault');
                            }));
                        } },
                ] },
            { type: 'group', heading: 'Web', items: [
                    { name: 'Web app', desc: 'Compress and convert videos on the web at shrinker.video, free with no upload and no ads.', action: () => { window.open(SHRINKER_SITE); } },
                    { name: 'Video Shrinker for Android', desc: 'Get Video Shrinker on Google Play.', action: () => { window.open(VIDEO_SHRINKER_PLAY); } },
                    { name: 'Video Shrinker for Windows', desc: 'Get Video Shrinker on the Microsoft Store.', action: () => { window.open(VIDEO_SHRINKER_MS); } },
                ] },
            { type: 'group', heading: 'Pictures', items: [
                    { name: 'JPEG XL', desc: 'View JPEG XL pictures and convert PNG, JPEG, WebP and GIF files to smaller JPEG XL files.', action: () => { window.open(JPEG_XL); } },
                ] },
            { type: 'group', heading: FEEDBACK_WORDS.title, items: [
                    { name: FEEDBACK_WORDS.ask, control: { type: 'dropdown', key: 'feedbackKind', options: { bug: FEEDBACK_WORDS.bug, idea: FEEDBACK_WORDS.idea, other: FEEDBACK_WORDS.other } } },
                    { name: 'Message', render: setting => {
                            setting.setName('Message').addTextArea(t => {
                                t.inputEl.addClass('video-shrinker-feedback-text');
                                t.inputEl.rows = 4;
                                t.setPlaceholder(FEEDBACK_WORDS.hint).setValue(this.feedbackText).onChange(v => { void this.setControlValue('feedbackText', v); });
                            });
                        } },
                    { name: FEEDBACK_WORDS.report, desc: FEEDBACK_WORDS.help, render: setting => {
                            setting.setName(FEEDBACK_WORDS.report).setDesc(FEEDBACK_WORDS.help).addButton(b => b.setButtonText(FEEDBACK_WORDS.report).onClick(() => {
                                try {
                                    window.open(feedbackUrl(this.feedbackKind, this.feedbackText, this.plugin.manifest.version));
                                }
                                catch (e) {
                                    new Notice(e instanceof Error ? e.message : String(e));
                                }
                            }));
                        } },
                    { name: FEEDBACK_WORDS.note, render: setting => {
                            const [lead] = FEEDBACK_WORDS.note.split('github.com/jackskip22');
                            setting.settingEl.addClass('video-shrinker-sub-setting', 'video-shrinker-feedback-note');
                            setting.setName('');
                            setting.descEl.append(lead);
                            const link = setting.descEl.createEl('a', {
                                text: 'github.com/jackskip22',
                                href: 'https://github.com/jackskip22',
                                attr: { href: 'https://github.com/jackskip22', target: '_blank', rel: 'noopener noreferrer' },
                            });
                            link.addEventListener('click', event => {
                                event.preventDefault();
                                window.open('https://github.com/jackskip22');
                            });
                        } },
                ] },
        ];
    }
    getControlValue(key: string): unknown {
        if (key === 'feedbackKind')
            return this.feedbackKind;
        if (key === 'feedbackText')
            return this.feedbackText;
        const value = (this.plugin.settings as unknown as Record<string, unknown>)[key];
        return key === 'resolution' ? String(value) : value;
    }
    async setControlValue(key: string, value: unknown): Promise<void> {
        if (key === 'feedbackKind') {
            this.feedbackKind = String(value);
            return;
        }
        if (key === 'feedbackText') {
            this.feedbackText = String(value);
            return;
        }
        const next = key === 'resolution' ? Number(value) : value;
        if (key === 'resolution' && !(AUTO_RESOLUTIONS as readonly number[]).includes(next as number))
            return;
        if (key === 'quality' && !(AUTO_QUALITIES as readonly unknown[]).includes(next))
            return;
        if (key === 'format' && !Object.hasOwn(AUTO_FORMATS, String(next)))
            return;
        (this.plugin.settings as unknown as Record<string, unknown>)[key] = next;
        this.syncFormatsQuiet();
        await this.plugin.saveSettings();
    }
}
