export const VIDEO_TYPES: Readonly<Record<string, string>> = Object.freeze({
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp',
    webm: 'video/webm', mkv: 'video/x-matroska', ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t', ogv: 'video/ogg',
});
export const isVideo = (extension: string): boolean => Object.hasOwn(VIDEO_TYPES, extension.toLowerCase());
export const AUTO_INPUT_FORMATS = Object.freeze([
    Object.freeze({ id: 'mp4', label: 'MP4', extensions: Object.freeze(['mp4', 'm4v', '3gp']) }),
    Object.freeze({ id: 'mov', label: 'MOV', extensions: Object.freeze(['mov']) }),
    Object.freeze({ id: 'webm', label: 'WebM', extensions: Object.freeze(['webm']) }),
    Object.freeze({ id: 'mkv', label: 'MKV', extensions: Object.freeze(['mkv']) }),
] as const);
export type AutoInputFormatId = (typeof AUTO_INPUT_FORMATS)[number]['id'];
export type AutoInputFormats = Record<AutoInputFormatId, boolean>;
export const DEFAULT_INPUT_FORMATS: Readonly<AutoInputFormats> = Object.freeze({
    mp4: true,
    mov: true,
    webm: true,
    mkv: true,
});
export function inputFormatForExtension(extension: string): AutoInputFormatId | null {
    const lower = extension.toLowerCase().replace(/^\.+/, '');
    for (const spec of AUTO_INPUT_FORMATS) {
        if (spec.extensions.includes(lower))
            return spec.id;
    }
    return null;
}
export function isAutoFormatEnabled(extension: string, formats: Readonly<AutoInputFormats>): boolean {
    const id = inputFormatForExtension(extension);
    return id !== null && formats[id] === true;
}
const MIME_TO_EXT: Readonly<Record<string, string>> = Object.freeze({
    'video/mp4': 'mp4',
    'video/x-m4v': 'm4v',
    'video/3gpp': '3gp',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
});
export function pasteVideoExtension(file: {
    name?: string;
    type?: string;
}): string | null {
    const name = typeof file.name === 'string' ? file.name.trim() : '';
    const dot = name.lastIndexOf('.');
    if (dot > 0) {
        const ext = name.slice(dot + 1).toLowerCase();
        if (inputFormatForExtension(ext) !== null)
            return ext;
    }
    const mime = typeof file.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : '';
    return MIME_TO_EXT[mime] ?? null;
}
function sanitizeStem(raw: string): string {
    return raw
        .replace(/[\p{Cc}\\/:*?"<>|#[\]^]/gu, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[. ]+$/, '');
}
export function importedVideoStem(fileName: string, notePath: string, nameAfterNote: boolean, now: Date = new Date()): string {
    const trimmed = String(fileName || '').trim();
    const isGeneric = !trimmed || /^(?:video|clip|media|blob|image)(?:\.[a-z0-9]+)?$/i.test(trimmed);
    if (!isGeneric) {
        const dot = trimmed.lastIndexOf('.');
        const rawOwn = dot > 0 ? trimmed.slice(0, dot) : trimmed;
        const own = sanitizeStem(rawOwn);
        if (own)
            return own;
    }
    if (nameAfterNote && notePath) {
        const leaf = notePath.split('/').pop() ?? '';
        const dot = leaf.lastIndexOf('.');
        const rawNote = dot > 0 ? leaf.slice(0, dot) : leaf;
        const noteStem = sanitizeStem(rawNote);
        if (noteStem)
            return noteStem;
    }
    const p2 = (n: number) => String(n).padStart(2, '0');
    return `Pasted video ${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
}
export function freePath(folder: string, name: string, taken: (path: string) => boolean): string {
    const clean = name.replace(/[\\/:*?"<>|#^[\]]/g, '_').trim() || 'video';
    const dot = clean.lastIndexOf('.');
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const ext = dot > 0 ? clean.slice(dot) : '';
    const base = folder && folder !== '/' ? folder.replace(/\/+$/, '') + '/' : '';
    for (let n = 1;; n++) {
        const path = base + (n === 1 ? clean : `${stem} ${n}${ext}`);
        if (!taken(path))
            return path;
    }
}
export function formatBytes(bytes: number): string {
    if (!(bytes >= 0) || !Number.isFinite(bytes))
        return '0 B';
    if (bytes < 1024)
        return `${Math.round(bytes)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = units[0];
    for (let i = 1; i < units.length && value >= 1024; i++) {
        value /= 1024;
        unit = units[i];
    }
    return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}
export function savedLine(beforeBytes: number, afterBytes: number): string {
    if (!(beforeBytes > 0) || !(afterBytes > 0) || afterBytes >= beforeBytes)
        return '';
    const diff = beforeBytes - afterBytes;
    const pct = Math.max(1, Math.round((diff / beforeBytes) * 100));
    return `saved ${formatBytes(diff)} (${pct}% smaller)`;
}
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.byteLength !== b.byteLength)
        return false;
    for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
const OUTPUT_NAME_RE = /-(?:(?:\d+p-(?:h264|h265|vp9|av1|vp8|prores))|trimmed|copy)(?: \d+| \(\d+\))*\.(?:mp4|mov|webm|mkv|ts)$|-\d+p(?: \d+| \(\d+\))*\.jxl$/i;
export function isShrinkerOutputName(name: string): boolean {
    return OUTPUT_NAME_RE.test(name.trim());
}
export const AUTO_RESOLUTIONS = [360, 480, 720, 1080, 0] as const;
export type AutoResolution = (typeof AUTO_RESOLUTIONS)[number];
export const AUTO_QUALITIES = ['low', 'medium', 'high', 'very-high'] as const;
export type AutoQuality = (typeof AUTO_QUALITIES)[number];
export const AUTO_FORMATS = Object.freeze({
    'mp4-avc': Object.freeze({ label: 'MP4 (H.264)', mode: 'video', container: 'mp4', codec: 'avc', ext: 'mp4' }),
    'mp4-hevc': Object.freeze({ label: 'MP4 (H.265)', mode: 'video', container: 'mp4', codec: 'hevc', ext: 'mp4' }),
    'mp4-av1': Object.freeze({ label: 'MP4 (AV1)', mode: 'video', container: 'mp4', codec: 'av1', ext: 'mp4' }),
    'webm-vp9': Object.freeze({ label: 'WebM (VP9)', mode: 'video', container: 'webm', codec: 'vp9', ext: 'webm' }),
    'jxl': Object.freeze({ label: 'Animated JPEG XL', mode: 'jxl', container: 'jxl', codec: 'jxl', ext: 'jxl' }),
} as const);
export type AutoFormatId = keyof typeof AUTO_FORMATS;
export interface BatchPreset {
    resolution: AutoResolution;
    quality: AutoQuality;
    format: AutoFormatId;
}
const CODEC_SCALE: Readonly<Record<string, number>> = Object.freeze({
    avc: 1,
    vp9: 0.76,
    hevc: 0.68,
    av1: 0.56,
    jxl: 0.55,
});
const QUALITY_SCALE: Readonly<Record<AutoQuality, number>> = Object.freeze({
    low: 0.55,
    medium: 0.76,
    high: 1,
    'very-high': 1.45,
});
const RESOLUTION_SCALE: Readonly<Record<AutoResolution, number>> = Object.freeze({
    360: 0.28,
    480: 0.42,
    720: 0.62,
    1080: 0.85,
    0: 0.85,
});
const CODEC_SLUG: Readonly<Record<string, string>> = Object.freeze({
    avc: 'h264',
    hevc: 'h265',
    vp9: 'vp9',
    av1: 'av1',
});
export function estimateShrunkBytes(bytes: number, preset: BatchPreset): number {
    if (!(bytes > 0) || !Number.isFinite(bytes))
        return 0;
    const spec = AUTO_FORMATS[preset.format] ?? AUTO_FORMATS['mp4-avc'];
    const cScale = CODEC_SCALE[spec.codec] ?? 1;
    const qScale = QUALITY_SCALE[preset.quality] ?? 1;
    const rScale = RESOLUTION_SCALE[preset.resolution] ?? 0.62;
    const ratio = Math.min(0.95, Math.max(0.08, rScale * cScale * qScale));
    return Math.max(1, Math.round(bytes * ratio));
}
export function plannedOutputName(fileName: string, preset: BatchPreset): string {
    const dot = fileName.lastIndexOf('.');
    const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
    const spec = AUTO_FORMATS[preset.format] ?? AUTO_FORMATS['mp4-avc'];
    const shortLabel = `${preset.resolution > 0 ? preset.resolution : 1080}p`;
    if (spec.mode === 'jxl')
        return `${stem}-${shortLabel}.jxl`;
    const slug = CODEC_SLUG[spec.codec] ?? spec.codec;
    return `${stem}-${shortLabel}-${slug}.${spec.ext}`;
}
export interface PlannedVideoRow {
    src: string;
    dest: string;
    before: number;
    after: number;
}
export interface PlannedVideoBatch {
    rows: PlannedVideoRow[];
    totalBefore: number;
    totalAfter: number;
}
export function planVideoBatch(files: ReadonlyArray<{
    path: string;
    name: string;
    size: number;
}>, preset: BatchPreset, taken: (path: string) => boolean): PlannedVideoBatch {
    const reserved = new Set<string>();
    const rows: PlannedVideoRow[] = [];
    let totalBefore = 0;
    let totalAfter = 0;
    for (const f of files) {
        const slash = f.path.lastIndexOf('/');
        const dir = slash < 0 ? '' : f.path.slice(0, slash);
        const outName = plannedOutputName(f.name, preset);
        const dest = freePath(dir, outName, p => taken(p) || reserved.has(p));
        reserved.add(dest);
        const before = Math.max(0, Number(f.size) || 0);
        const after = estimateShrunkBytes(before, preset);
        totalBefore += before;
        totalAfter += after;
        rows.push({ src: f.path, dest, before, after });
    }
    return { rows, totalBefore, totalAfter };
}
export const FEEDBACK_PAGE = 'https://rapier.website/feedback';
export const FEEDBACK_SOURCE = 'video-shrinker-obsidian';
export const FEEDBACK_KINDS = Object.freeze(['bug', 'idea', 'other'] as const);
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_WORDS = Object.freeze({
    title: 'Feedback',
    report: 'Report',
    bug: 'Bug',
    idea: 'Idea',
    other: 'Other',
    ask: 'Report a bug or request a feature',
    hint: '',
    help: 'Report opens your browser. Please avoid sensitive information.',
    empty: 'Write a few words first.',
    long: 'This report is too long. Please shorten it.',
    note: 'All feedback is received and actioned, but I cannot reply to these anonymous reports. If you would like a response, or if you have a more serious bug or feature request, please open an issue or discussion on GitHub instead: github.com/jackskip22',
});
const FEEDBACK_MAX_CHARS = 1600;
const FEEDBACK_MAX_BYTES = 3000;
const FEEDBACK_MAX_FRAGMENT = 3800;
function base64url(utf8: Uint8Array): string {
    let bin = '';
    for (const b of utf8)
        bin += String.fromCharCode(b);
    return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function feedbackProblem(message: string): string {
    const text = String(message ?? '').trim();
    if (!text)
        return FEEDBACK_WORDS.empty;
    if (text.length > FEEDBACK_MAX_CHARS || new TextEncoder().encode(text).length > FEEDBACK_MAX_BYTES) {
        return FEEDBACK_WORDS.long;
    }
    return '';
}
export function feedbackUrl(kind: string, message: string, version: string, source: string = FEEDBACK_SOURCE, id: string = crypto.randomUUID()): string {
    if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) {
        throw new Error('Feedback kind must be bug, idea or other.');
    }
    if (!/^[a-zA-Z0-9-]{1,32}$/.test(String(source))) {
        throw new Error('Feedback source must be 1 to 32 letters, digits or hyphens.');
    }
    const problem = feedbackProblem(message);
    if (problem)
        throw new Error(problem);
    const safeVersion = /^[a-zA-Z0-9.-]{1,40}$/.test(String(version)) ? String(version) : '0.0.0';
    const utf8 = new TextEncoder().encode(JSON.stringify({ kind, message: String(message).trim(), id, version: safeVersion, source }));
    if (utf8.length > FEEDBACK_MAX_FRAGMENT) {
        throw new Error('The report exceeds the browser handoff limit.');
    }
    return `${FEEDBACK_PAGE}#r=${base64url(utf8)}`;
}
export interface ShrinkJournalEntry {
    src: string;
    dest: string;
    notes: string[];
    removed: boolean;
    srcSize: number;
    srcSha: string;
    destSize: number;
    destSha: string;
}
export interface ShrinkerSettings {
    autoShrink: boolean;
    convertOnPaste: boolean;
    nameAfterNote: boolean;
    formats: AutoInputFormats;
    resolution: AutoResolution;
    quality: AutoQuality;
    format: AutoFormatId;
    replaceOriginal: boolean;
    lastRun: ShrinkJournalEntry[];
}
export const DEFAULT_SETTINGS: Readonly<ShrinkerSettings> = Object.freeze({
    autoShrink: false,
    convertOnPaste: false,
    nameAfterNote: false,
    formats: DEFAULT_INPUT_FORMATS,
    resolution: 720,
    quality: 'high',
    format: 'mp4-avc',
    replaceOriginal: false,
    lastRun: [] as ShrinkJournalEntry[],
});
export function normalizeInputFormats(raw: unknown): AutoInputFormats {
    const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
        mp4: typeof input.mp4 === 'boolean' ? input.mp4 : true,
        mov: typeof input.mov === 'boolean' ? input.mov : true,
        webm: typeof input.webm === 'boolean' ? input.webm : true,
        mkv: typeof input.mkv === 'boolean' ? input.mkv : true,
    };
}
function normalizeJournal(raw: unknown): ShrinkJournalEntry[] {
    if (!Array.isArray(raw))
        return [];
    const out: ShrinkJournalEntry[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object')
            continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.src !== 'string' || typeof rec.dest !== 'string')
            continue;
        if (typeof rec.srcSha !== 'string' || typeof rec.destSha !== 'string')
            continue;
        if (typeof rec.srcSize !== 'number' || typeof rec.destSize !== 'number')
            continue;
        out.push({
            src: rec.src,
            dest: rec.dest,
            notes: Array.isArray(rec.notes) ? rec.notes.filter((n): n is string => typeof n === 'string') : [],
            removed: rec.removed === true,
            srcSize: rec.srcSize,
            srcSha: rec.srcSha,
            destSize: rec.destSize,
            destSha: rec.destSha,
        });
    }
    return out;
}
export function normalizeSettings(raw: unknown): ShrinkerSettings {
    const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const resNum = typeof input.resolution === 'number' || typeof input.resolution === 'string'
        ? Number(input.resolution)
        : NaN;
    const resolution = (AUTO_RESOLUTIONS as readonly number[]).includes(resNum)
        ? (resNum as AutoResolution)
        : DEFAULT_SETTINGS.resolution;
    const quality = typeof input.quality === 'string' && (AUTO_QUALITIES as readonly string[]).includes(input.quality)
        ? (input.quality as AutoQuality)
        : DEFAULT_SETTINGS.quality;
    const format = typeof input.format === 'string' && Object.hasOwn(AUTO_FORMATS, input.format)
        ? (input.format as AutoFormatId)
        : DEFAULT_SETTINGS.format;
    return {
        autoShrink: input.autoShrink === true,
        convertOnPaste: input.convertOnPaste === true,
        nameAfterNote: input.nameAfterNote === true,
        formats: normalizeInputFormats(input.formats),
        resolution,
        quality,
        format,
        replaceOriginal: input.replaceOriginal === true,
        lastRun: normalizeJournal(input.lastRun),
    };
}
