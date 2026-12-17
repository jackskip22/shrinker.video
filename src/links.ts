export interface LinkRewriteSpec {
    embed: boolean;
    subpath: string;
    alias: string | null;
}
interface LineLinkMatch {
    start: number;
    end: number;
    embed: boolean;
    linkpath: string;
    subpath: string;
    alias: string | null;
}
function splitTargetAndSubpath(raw: string): {
    linkpath: string;
    subpath: string;
} {
    const hash = raw.indexOf('#');
    if (hash < 0)
        return { linkpath: raw.trim(), subpath: '' };
    return { linkpath: raw.slice(0, hash).trim(), subpath: raw.slice(hash) };
}
function decodeMarkdownTarget(raw: string): {
    linkpath: string;
    subpath: string;
} {
    const trimmed = raw.trim();
    const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1) : trimmed;
    if (/^[a-z][a-z0-9+.-]*:/i.test(unwrapped))
        return { linkpath: '', subpath: '' };
    const { linkpath, subpath } = splitTargetAndSubpath(unwrapped);
    try {
        return { linkpath: decodeURIComponent(linkpath), subpath };
    }
    catch {
        return { linkpath, subpath };
    }
}
function normalizeRelative(baseDir: string, rel: string): string | null {
    const parts = (baseDir ? baseDir.split('/') : []).filter(Boolean);
    for (const seg of rel.split('/')) {
        if (!seg || seg === '.')
            continue;
        if (seg === '..') {
            if (parts.length === 0)
                return null;
            parts.pop();
        }
        else {
            parts.push(seg);
        }
    }
    return parts.join('/');
}
export function resolveVaultLinkPath(files: readonly string[], notePath: string, rawTarget: string): string | null {
    const clean = rawTarget.replace(/\\/g, '/').split('#')[0].split('^')[0].trim();
    if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean))
        return null;
    const slash = notePath.lastIndexOf('/');
    const noteDir = slash < 0 ? '' : notePath.slice(0, slash);
    const exact = new Set<string>(files);
    const lower = new Map<string, string>();
    for (const f of files) {
        if (!lower.has(f.toLowerCase()))
            lower.set(f.toLowerCase(), f);
    }
    const pick = (candidate: string | null): string | null => {
        if (!candidate)
            return null;
        if (exact.has(candidate))
            return candidate;
        return lower.get(candidate.toLowerCase()) ?? null;
    };
    if (clean.startsWith('./') || clean.startsWith('../'))
        return pick(normalizeRelative(noteDir, clean));
    if (clean.startsWith('/'))
        return pick(clean.replace(/^\/+/, ''));
    if (noteDir) {
        const sibling = pick(`${noteDir}/${clean}`);
        if (sibling)
            return sibling;
    }
    const direct = pick(clean);
    if (direct)
        return direct;
    const suffix = '/' + clean.toLowerCase();
    const hits = files.filter(f => f.toLowerCase() === clean.toLowerCase() || f.toLowerCase().endsWith(suffix));
    if (hits.length === 0)
        return null;
    hits.sort((a, b) => a.length - b.length || a.localeCompare(b));
    return hits[0];
}
export function nonNoteMentionsPath(content: string, filePath: string): boolean {
    try {
        const parsed = JSON.parse(content) as {
            nodes?: Array<{
                file?: string;
            }>;
        };
        if (Array.isArray(parsed?.nodes)) {
            return parsed.nodes.some(n => typeof n?.file === 'string' && n.file.replace(/^\/+/, '') === filePath);
        }
    }
    catch {
        void 0;
    }
    return content.includes(filePath);
}
function codeSpansInLine(line: string): Array<[
    number,
    number
]> {
    const spans: Array<[
        number,
        number
    ]> = [];
    let i = 0;
    while (i < line.length) {
        if (line[i] !== '`') {
            i++;
            continue;
        }
        let ticks = 1;
        while (i + ticks < line.length && line[i + ticks] === '`')
            ticks++;
        const fence = '`'.repeat(ticks);
        const close = line.indexOf(fence, i + ticks);
        if (close < 0)
            break;
        spans.push([i, close + ticks]);
        i = close + ticks;
    }
    return spans;
}
function insideSpans(pos: number, end: number, spans: Array<[
    number,
    number
]>): boolean {
    return spans.some(([s, e]) => pos < e && end > s);
}
const TOKEN_RE = /(!?)\[\[([^\][\n]+)\]\]|(!?)\[([^\][\n]*)\]\((<[^>\n]+>|(?:[^()\s\n]+|\([^()\s\n]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;
export function findLinksInLine(line: string): LineLinkMatch[] {
    const spans = codeSpansInLine(line);
    const found: LineLinkMatch[] = [];
    TOKEN_RE.lastIndex = 0;
    for (let m = TOKEN_RE.exec(line); m !== null; m = TOKEN_RE.exec(line)) {
        const start = m.index;
        const end = start + m[0].length;
        if (insideSpans(start, end, spans))
            continue;
        if (m[2] !== undefined) {
            const embed = m[1] === '!';
            const pipe = m[2].indexOf('|');
            const targetPart = pipe < 0 ? m[2] : m[2].slice(0, pipe);
            const alias = pipe < 0 ? null : m[2].slice(pipe + 1);
            const { linkpath, subpath } = splitTargetAndSubpath(targetPart);
            if (linkpath)
                found.push({ start, end, embed, linkpath, subpath, alias });
        }
        else if (m[5] !== undefined) {
            const embed = m[3] === '!';
            const alias = m[4] ? m[4] : null;
            const { linkpath, subpath } = decodeMarkdownTarget(m[5]);
            if (linkpath)
                found.push({ start, end, embed, linkpath, subpath, alias });
        }
    }
    return found;
}
export function videoLinkAtOffset(line: string, ch?: number): string | null {
    const links = findLinksInLine(line);
    if (links.length === 0)
        return null;
    if (typeof ch === 'number') {
        const hit = links.find(l => ch >= l.start && ch <= l.end);
        if (hit)
            return hit.linkpath;
    }
    return links[0].linkpath;
}
export function countMatchingLinks(content: string, matchesOld: (linkpath: string) => boolean): number {
    let hits = 0;
    rewriteNoteLinks(content, linkpath => {
        if (matchesOld(linkpath))
            hits++;
        return false;
    }, () => '');
    return hits;
}
export function rewriteNoteLinks(content: string, matchesOld: (linkpath: string) => boolean, buildReplacement: (spec: LinkRewriteSpec) => string): {
    text: string;
    count: number;
} {
    const lines = content.split('\n');
    let fenceChar = '';
    let fenceLen = 0;
    let count = 0;
    const out = lines.map(line => {
        const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
            const seq = fenceMatch[1];
            if (!fenceChar) {
                fenceChar = seq[0];
                fenceLen = seq.length;
                return line;
            }
            if (seq[0] === fenceChar && seq.length >= fenceLen && line.slice(fenceMatch[0].length).trim() === '') {
                fenceChar = '';
                fenceLen = 0;
                return line;
            }
        }
        if (fenceChar)
            return line;
        const links = findLinksInLine(line);
        if (links.length === 0)
            return line;
        let rebuilt = '';
        let cursor = 0;
        for (const link of links) {
            rebuilt += line.slice(cursor, link.start);
            if (matchesOld(link.linkpath)) {
                rebuilt += buildReplacement({ embed: link.embed, subpath: link.subpath, alias: link.alias });
                count++;
            }
            else {
                rebuilt += line.slice(link.start, link.end);
            }
            cursor = link.end;
        }
        return rebuilt + line.slice(cursor);
    });
    return { text: out.join('\n'), count };
}
