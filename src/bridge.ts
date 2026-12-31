import { AUTO_FORMATS, AutoFormatId, AutoQuality, savedLine } from './names';
export interface SaveContext {
    isInitialSource: boolean;
    openedSize: number;
    whole: boolean;
}
export type Save = (file: Blob, name: string, context: SaveContext) => Promise<string>;
export interface MountOptions {
    deferReveal?: boolean;
    keepPlace?: boolean;
    onRequestClose?: () => void;
}
export interface Shrinker {
    frame: HTMLIFrameElement;
    open(file: File): Promise<void>;
    reveal(): void;
}
export interface AutoShrinkPreset {
    resolution: number;
    quality: AutoQuality;
    format: AutoFormatId;
}
export interface AutoShrinkResult {
    file: Blob;
    name: string;
    keptOriginal: boolean;
    tells: boolean;
    leftOut?: string[];
    whole: boolean;
}
export interface AutoShrinker {
    run(file: File, preset: AutoShrinkPreset | null, onProgress?: (pct: number) => void): Promise<AutoShrinkResult>;
    cancel(): void;
    close(): void;
}
type FrameWindow = typeof window & {
    showSaveFilePicker?: unknown;
    MediaPlace: {
        mayTellPlace(file: File, tags: null): Promise<boolean>;
    };
};
const PREF_KEYS = [
    'videoShrinker.container',
    'videoShrinker.videoCodec',
    'videoShrinker.quality',
    'videoShrinker.resolution',
    'videoShrinker.frameRate',
] as const;
async function verifyMediaHeader(blob: Blob): Promise<void> {
    if (blob.size < 8)
        throw new Error('The converted video is empty.');
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const isBmff = head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70;
    const isWide = head[4] === 0x77 && head[5] === 0x69 && head[6] === 0x64 && head[7] === 0x65;
    const isMoov = head[4] === 0x6d && head[5] === 0x6f && head[6] === 0x6f && head[7] === 0x76;
    const isFree = head[4] === 0x66 && head[5] === 0x72 && head[6] === 0x65 && head[7] === 0x65;
    const isEbml = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    const isTs = head[0] === 0x47;
    const isOgg = head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53;
    const isJxlCode = head[0] === 0xff && head[1] === 0x0a;
    const isJxlBox = head[4] === 0x4a && head[5] === 0x58 && head[6] === 0x4c && head[7] === 0x20;
    if (!isBmff && !isWide && !isMoov && !isFree && !isEbml && !isTs && !isOgg && !isJxlCode && !isJxlBox) {
        throw new Error('The converted file does not have a valid media header.');
    }
}
const nothingLost = (doc: Document | null | undefined): boolean => doc?.getElementById('output-meta')?.dataset.lost === '';
const keepingPlace = (page: string, keep = false): string => keep ? page.replace(/<html\b/, '<html data-keep-location="true"') : page;
function embedFreeHtml(html: string): string {
    const page = html.replace(/<html\b/, '<html data-pro="free"');
    if (page === html)
        throw new Error('shrinker.html has no <html> tag');
    return page;
}
function hostTheme(doc: Document | null | undefined): 'dark' | 'light' | null {
    const body = doc?.body?.classList;
    const root = doc?.documentElement?.classList;
    if (body?.contains('theme-dark') || root?.contains('theme-dark'))
        return 'dark';
    if (body?.contains('theme-light') || root?.contains('theme-light'))
        return 'light';
    return null;
}
function applyThemeToDoc(doc: Document | null | undefined, theme: 'dark' | 'light' | null): void {
    const root = doc?.documentElement;
    if (!root)
        return;
    if (theme)
        root.setAttribute('data-theme', theme);
    else
        root.removeAttribute('data-theme');
}
function disableNativePicker(win: FrameWindow | null): void {
    if (!win || !('showSaveFilePicker' in win))
        return;
    try {
        Object.defineProperty(win, 'showSaveFilePicker', { value: undefined, configurable: true, writable: true });
    }
    catch (err) {
        void err;
    }
}
function sendFileToInput(doc: Document, win: FrameWindow, file: File): void {
    const input = doc.getElementById('file-input');
    if (!(input instanceof win.HTMLInputElement) || input.disabled
        || ['inspecting', 'converting'].includes(doc.body.dataset.phase ?? '')) {
        throw new Error('Video Shrinker is busy. Close it and try again.');
    }
    const transfer = new win.DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
}
export function mountShrinker(parent: HTMLElement, html: string, save: Save, options?: MountOptions): Shrinker {
    const cls = options?.deferReveal ? 'video-shrinker-frame video-shrinker-opening' : 'video-shrinker-frame';
    const frame = createEl('iframe', { cls, attr: { title: 'Video Shrinker', allow: 'web-share' } });
    const ownerDoc = parent.ownerDocument;
    const OwnerObserver = ownerDoc?.defaultView?.MutationObserver ?? (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    let themeObserver: MutationObserver | null = null;
    let openedSize = 0;
    let isInitialSource = false;
    let openingInitial = false;
    let saving = false;
    function reveal(): void {
        frame.classList.remove('video-shrinker-opening');
    }
    const syncTheme = (): void => {
        if (themeObserver && !frame.isConnected) {
            themeObserver.disconnect();
            themeObserver = null;
            return;
        }
        applyThemeToDoc(frame.contentDocument, hostTheme(ownerDoc));
    };
    if (OwnerObserver && ownerDoc) {
        themeObserver = new OwnerObserver(syncTheme);
        if (ownerDoc.documentElement)
            themeObserver.observe(ownerDoc.documentElement, { attributes: true, attributeFilter: ['class'] });
        if (ownerDoc.body)
            themeObserver.observe(ownerDoc.body, { attributes: true, attributeFilter: ['class'] });
    }
    const ready = new Promise<Document>((resolve, reject) => {
        frame.addEventListener('load', () => {
            const doc = frame.contentDocument;
            const win = frame.contentWindow as FrameWindow | null;
            disableNativePicker(win);
            if (!doc?.body || !win) {
                reject(new Error('Video Shrinker did not open.'));
                return;
            }
            applyThemeToDoc(doc, hostTheme(ownerDoc));
            doc.addEventListener('click', keep, true);
            const finishReady = (): void => {
                const syncOverlay = (): void => {
                    frame.classList.toggle('has-inner-overlay', Boolean(doc.querySelector('.overlay.open')));
                };
                const overlayObserver = new win.MutationObserver(syncOverlay);
                overlayObserver.observe(doc.body, { attributes: true, subtree: true, attributeFilter: ['class'] });
                syncOverlay();
                const input = doc.getElementById('file-input');
                if (input instanceof win.HTMLInputElement) {
                    input.addEventListener('change', () => {
                        const picked = input.files?.[0];
                        if (!picked || picked.size === 0)
                            return;
                        openedSize = picked.size;
                        isInitialSource = openingInitial;
                    }, true);
                }
                doc.addEventListener('drop', (event: DragEvent) => {
                    if (doc.body.dataset.phase === 'converting')
                        return;
                    const dropped = event.dataTransfer?.files?.[0];
                    if (!dropped || dropped.size === 0)
                        return;
                    openedSize = dropped.size;
                    isInitialSource = false;
                }, true);
                doc.addEventListener('keydown', (event: KeyboardEvent) => {
                    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !options?.onRequestClose)
                        return;
                    event.preventDefault();
                    options.onRequestClose();
                });
                resolve(doc);
            };
            if (doc.body.dataset.startupReady === 'true')
                finishReady();
            else
                doc.addEventListener('video-startup-ready', finishReady, { once: true });
        }, { once: true });
    });
    function keep(event: Event): void {
        const link = (event.target as Element | null)?.closest?.('a[download]');
        const win = frame.contentWindow as FrameWindow | null;
        if (!win || !(link instanceof win.HTMLAnchorElement) || !link.href.startsWith('blob:'))
            return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (saving)
            return;
        saving = true;
        const doc = frame.contentDocument;
        const status = doc?.getElementById('save-status');
        const saveBtn = doc?.getElementById('save-button') as HTMLButtonElement | null;
        if (saveBtn)
            saveBtn.disabled = true;
        if (status)
            status.textContent = 'Saving…';
        win.queueMicrotask(() => {
            if (saving && status)
                status.textContent = 'Saving…';
        });
        const sizeAtSave = openedSize;
        const initialAtSave = isInitialSource, whole = nothingLost(doc);
        void (async () => {
            await Promise.resolve();
            await Promise.resolve();
            if (saving && status)
                status.textContent = 'Saving…';
            try {
                const file = await (await win.fetch(link.href)).blob();
                const where = await save(file, link.download, { isInitialSource: initialAtSave, openedSize: sizeAtSave, whole });
                const saved = savedLine(sizeAtSave, file.size);
                if (status)
                    status.textContent = saved ? `Saved to ${where} · ${saved}` : `Saved to ${where}`;
            }
            catch (e) {
                if (status)
                    status.textContent = `Not saved. ${e instanceof Error ? e.message : String(e)}`;
            }
            finally {
                saving = false;
                if (saveBtn)
                    saveBtn.disabled = false;
            }
        })();
    }
    async function open(file: File): Promise<void> {
        try {
            const doc = await ready;
            const win = frame.contentWindow as FrameWindow;
            openedSize = file.size;
            isInitialSource = true;
            openingInitial = true;
            try {
                sendFileToInput(doc, win, file);
            }
            finally {
                openingInitial = false;
            }
        }
        finally {
            reveal();
        }
    }
    const initialTheme = hostTheme(ownerDoc);
    const freePage = keepingPlace(embedFreeHtml(html), options?.keepPlace);
    const modalPage = freePage.replace('</style>', '@media(max-width:680px){.app{padding-top:max(48px,env(safe-area-inset-top))}}</style>');
    frame.srcdoc = initialTheme ? modalPage.replace(/<html\b/, `<html data-theme="${initialTheme}"`) : modalPage;
    parent.appendChild(frame);
    return { frame, open, reveal };
}
function waitForCondition(win: FrameWindow, doc: Document, check: () => boolean, timeoutMs: number, onAbort: (fn: () => void) => () => void): Promise<void> {
    if (check())
        return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error) => {
            if (settled)
                return;
            settled = true;
            observer.disconnect();
            win.clearTimeout(timer);
            offAbort();
            if (err)
                reject(err);
            else
                resolve();
        };
        const observer = new win.MutationObserver(() => {
            if (check())
                finish();
        });
        observer.observe(doc.body, { attributes: true, subtree: true, childList: true });
        const timer = win.setTimeout(() => finish(new Error('Video Shrinker timed out.')), timeoutMs);
        const offAbort = onAbort(() => finish(Object.assign(new Error('Shrinking canceled.'), { name: 'AbortError' })));
    });
}
export function createAutoShrinker(ownerDoc: Document, html: string, keepPlace = false): AutoShrinker {
    const frame = createEl('iframe', { cls: 'video-shrinker-worker-frame', attr: { title: 'Video Shrinker worker', 'aria-hidden': 'true', tabindex: '-1' } });
    let closed = false;
    const abortListeners = new Set<() => void>();
    let pendingCapture: ((out: {
        blob: Blob;
        name: string;
    }) => void) | null = null;
    let rejectCapture: ((err: Error) => void) | null = null;
    const onAbort = (fn: () => void): (() => void) => {
        abortListeners.add(fn);
        return () => abortListeners.delete(fn);
    };
    const ready = new Promise<Document>((resolve, reject) => {
        frame.addEventListener('load', () => {
            const doc = frame.contentDocument;
            disableNativePicker(frame.contentWindow as FrameWindow | null);
            if (!doc?.body) {
                reject(new Error('Video Shrinker did not open.'));
                return;
            }
            doc.addEventListener('click', (event: Event) => {
                const link = (event.target as Element | null)?.closest?.('a[download]');
                const win = frame.contentWindow as FrameWindow | null;
                if (!win || !(link instanceof win.HTMLAnchorElement) || !link.href.startsWith('blob:'))
                    return;
                event.preventDefault();
                event.stopImmediatePropagation();
                const take = pendingCapture;
                const fail = rejectCapture;
                pendingCapture = null;
                rejectCapture = null;
                if (!take)
                    return;
                void win.fetch(link.href).then(r => r.blob()).then(blob => take({ blob, name: link.download }), e => {
                    fail?.(e instanceof Error ? e : new Error(String(e)));
                });
            }, true);
            if (doc.body.dataset.startupReady === 'true')
                resolve(doc);
            else
                doc.addEventListener('video-startup-ready', () => resolve(doc), { once: true });
        }, { once: true });
    });
    frame.srcdoc = keepingPlace(embedFreeHtml(html), keepPlace);
    ownerDoc.body.appendChild(frame);
    function savePrefsSnapshot(win: FrameWindow): Array<[
        string,
        string | null
    ]> {
        try {
            return PREF_KEYS.map(k => [k, win.localStorage.getItem(k)]);
        }
        catch {
            return [];
        }
    }
    function restorePrefsSnapshot(win: FrameWindow, snap: Array<[
        string,
        string | null
    ]>): void {
        try {
            for (const [k, v] of snap) {
                if (v === null)
                    win.localStorage.removeItem(k);
                else
                    win.localStorage.setItem(k, v);
            }
        }
        catch (err) {
            void err;
        }
    }
    async function resetToEmpty(doc: Document, win: FrameWindow): Promise<void> {
        const phase = doc.body.dataset.phase ?? '';
        if (phase === 'empty')
            return;
        if (phase === 'done') {
            (doc.getElementById('done-reset'))?.click();
            if (doc.getElementById('unsaved-overlay')?.classList.contains('open'))
                doc.getElementById('unsaved-discard')?.click();
        }
        else
            (doc.getElementById('reset-button'))?.click();
        await waitForCondition(win, doc, () => doc.body.dataset.phase === 'empty', 10000, onAbort);
    }
    async function run(file: File, preset: AutoShrinkPreset | null, onProgress?: (pct: number) => void): Promise<AutoShrinkResult> {
        if (closed)
            throw Object.assign(new Error('Shrinking canceled.'), { name: 'AbortError' });
        const doc = await ready;
        const win = frame.contentWindow as FrameWindow | null;
        if (closed || !win)
            throw Object.assign(new Error('Shrinking canceled.'), { name: 'AbortError' });
        const snap = savePrefsSnapshot(win);
        let progressObserver: MutationObserver | null = null;
        try {
            await resetToEmpty(doc, win);
            sendFileToInput(doc, win, file);
            await waitForCondition(win, doc, () => doc.body.dataset.phase === 'ready' || doc.body.dataset.phase === 'error', 60000, onAbort);
            if (doc.body.dataset.phase === 'error') {
                const msg = doc.getElementById('status')?.textContent || doc.getElementById('startup-status')?.textContent || 'Could not read video.';
                throw new Error(msg);
            }
            const compressBtn = doc.getElementById('compress-toggle') as HTMLButtonElement | null;
            if (compressBtn?.getAttribute('aria-checked') !== String(preset !== null))
                compressBtn?.click();
            if (preset) {
                const resBtn = doc.querySelector<HTMLButtonElement>(`#resolution-bar [data-resolution="${preset.resolution}"]`);
                const origBtn = doc.querySelector<HTMLButtonElement>('#resolution-bar [data-resolution="0"]');
                if (resBtn && !resBtn.disabled)
                    resBtn.click();
                else if (origBtn && !origBtn.disabled)
                    origBtn.click();
                await new Promise<void>(r => win.setTimeout(r, 40));
                doc.querySelector<HTMLButtonElement>(`#quality-segment [data-quality="${preset.quality}"]`)?.click();
                const rateSel = doc.getElementById('frame-rate-select') as HTMLSelectElement | null;
                if (rateSel) {
                    rateSel.value = '0';
                    rateSel.dispatchEvent(new win.Event('change', { bubbles: true }));
                }
                const fmt = AUTO_FORMATS[preset.format] ?? AUTO_FORMATS['mp4-avc'];
                if (fmt.mode === 'jxl') {
                    doc.querySelector<HTMLButtonElement>('#mode-jxl')?.click();
                }
                else {
                    doc.querySelector<HTMLButtonElement>('#mode-video')?.click();
                    const containerSel = doc.getElementById('container-select') as HTMLSelectElement | null;
                    if (containerSel) {
                        containerSel.value = fmt.container;
                        containerSel.dispatchEvent(new win.Event('change', { bubbles: true }));
                    }
                    const codecSel = doc.getElementById('codec-select') as HTMLSelectElement | null;
                    if (codecSel) {
                        const supported = Array.from(codecSel.options).some(o => o.value === fmt.codec);
                        if (!supported) {
                            throw new Error(`${fmt.label} encoding is unavailable on your device. Choose another format in settings.`);
                        }
                        codecSel.value = fmt.codec;
                        codecSel.dispatchEvent(new win.Event('change', { bubbles: true }));
                    }
                }
            }
            const convertBtn = doc.getElementById('convert-button') as HTMLButtonElement | null;
            const formatStatus = doc.getElementById('format-status');
            await waitForCondition(win, doc, () => Boolean((convertBtn && !convertBtn.disabled) || (formatStatus && !formatStatus.hidden && formatStatus.textContent)), 10000, onAbort);
            if (formatStatus && !formatStatus.hidden && formatStatus.textContent) {
                throw new Error(formatStatus.textContent);
            }
            if (!convertBtn || convertBtn.disabled) {
                throw new Error('Video cannot be converted with these settings.');
            }
            const notKept = (/([^.]+) left out\./.exec(doc.getElementById('status')?.textContent ?? '')?.[1] ?? '').trim().split(/, | and /)
                .filter(Boolean).map(what => what.charAt(0).toLowerCase() + what.slice(1));
            const pctEl = doc.getElementById('progress-pct');
            if (pctEl && onProgress) {
                progressObserver = new win.MutationObserver(() => {
                    const raw = Number(pctEl.getAttribute('aria-valuenow'));
                    if (Number.isFinite(raw))
                        onProgress(raw);
                });
                progressObserver.observe(pctEl, { attributes: true, attributeFilter: ['aria-valuenow'] });
            }
            let sawConverting = false;
            const phaseObserver = new win.MutationObserver(() => {
                if (doc.body.dataset.phase === 'converting')
                    sawConverting = true;
            });
            phaseObserver.observe(doc.body, { attributes: true, attributeFilter: ['data-phase'] });
            convertBtn.click();
            if (doc.body.dataset.phase === 'converting')
                sawConverting = true;
            try {
                await waitForCondition(win, doc, () => {
                    const p = doc.body.dataset.phase ?? '';
                    const statusEl = doc.getElementById('status');
                    if (p === 'done' || p === 'error')
                        return true;
                    if (statusEl?.dataset.kind === 'error' && statusEl.textContent)
                        return true;
                    return sawConverting && p === 'ready';
                }, 600000, onAbort);
            }
            finally {
                phaseObserver.disconnect();
            }
            if (doc.body.dataset.phase !== 'done') {
                const msg = doc.getElementById('status')?.textContent || 'Conversion failed.';
                throw new Error(msg);
            }
            const captured = new Promise<{
                blob: Blob;
                name: string;
            }>((resolve, reject) => {
                pendingCapture = resolve;
                rejectCapture = reject;
            });
            const offSaveAbort = onAbort(() => {
                const fail = rejectCapture;
                pendingCapture = null;
                rejectCapture = null;
                fail?.(Object.assign(new Error('Shrinking canceled.'), { name: 'AbortError' }));
            });
            let out: {
                blob: Blob;
                name: string;
            };
            try {
                (doc.getElementById('save-button'))?.click();
                out = await captured;
            }
            finally {
                offSaveAbort();
            }
            const keptOriginal = out.name === file.name && out.blob.size === file.size;
            if (!keptOriginal)
                await verifyMediaHeader(out.blob);
            const tells = !keptOriginal && await win.MediaPlace.mayTellPlace(file, null);
            const lost = (doc.getElementById('output-meta')?.textContent ?? '').split(' · ')
                .filter(part => part.endsWith(' left out')).map(part => part.slice(0, -' left out'.length));
            const whole = nothingLost(doc), leftOut = keptOriginal ? [] : [...new Set([...lost, ...notKept].map(what => /^(?:Surround sound|Subtitles|Chapters)$/.test(what) ? what.toLowerCase() : what))];
            await resetToEmpty(doc, win).catch(() => { });
            return { file: out.blob, name: out.name, keptOriginal, tells, leftOut, whole };
        }
        finally {
            progressObserver?.disconnect();
            restorePrefsSnapshot(win, snap);
        }
    }
    function cancel(): void {
        try {
            (frame.contentDocument?.getElementById('cancel-button') as HTMLElement | null)?.click();
        }
        catch (err) {
            void err;
        }
        for (const fn of [...abortListeners])
            fn();
    }
    function close(): void {
        if (closed)
            return;
        closed = true;
        cancel();
        frame.remove();
    }
    return { run, cancel, close };
}
