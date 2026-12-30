/**
 * Safely compiles and tests regex patterns from dynamic configuration,
 * protecting against invalid syntax and catastrophic backtracking (ReDoS).
 */
const REGEX_CACHE = new Map<string, RegExp | null>();
const MAX_PATTERN_LENGTH = 200;
const MAX_INPUT_LENGTH = 2000;

// #584, Phase 8 (#1) & G2-SEC-01: Structural parser blocks nested parenthesized quantifiers,
// variable-bound nesting, repeated alternation groups, overlapping adjacent quantifiers,
// and backreferences — while still allowing harmless optional groups like `^(?:[0-9]{10})?$`.
const BACKREF_RE = /\\[1-9]/;

function readQuantifier(pattern: string, start: number): { end: number; repeatable: boolean } | null {
    let i = start;
    while (i < pattern.length && /\s/.test(pattern[i])) i++;
    if (i >= pattern.length) return null;
    const ch = pattern[i];
    if (ch === '+' || ch === '*') {
        return { end: i + 1, repeatable: true };
    }
    if (ch === '?') {
        return { end: i + 1, repeatable: false };
    }
    if (ch === '{') {
        const rest = pattern.slice(i);
        const match = rest.match(/^\{(\d+)(,(\d*))?\}/);
        if (!match) return null;
        const min = Number(match[1]);
        const hasComma = Boolean(match[2]);
        const maxStr = match[3];
        const repeatable = hasComma ? (maxStr === '' || Number(maxStr) > min || Number(maxStr) > 1) : min > 1;
        return { end: i + match[0].length, repeatable };
    }
    return null;
}

export function isSafeRegexPattern(pattern: string): boolean {
    if (!pattern || typeof pattern !== 'string') return false;
    if (pattern.length > MAX_PATTERN_LENGTH) return false;
    if (BACKREF_RE.test(pattern)) return false;

    let inCharClass = false;
    let totalParens = 0;
    let lastWasAtomQuantifier = false;
    const stack: Array<{ hasRepeatableQuantifier: boolean; hasAlternation: boolean }> = [];

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            i++;
            lastWasAtomQuantifier = false;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
                const q = readQuantifier(pattern, i + 1);
                if (q) {
                    if (q.repeatable && stack.length > 0) {
                        stack[stack.length - 1].hasRepeatableQuantifier = true;
                    }
                    lastWasAtomQuantifier = true;
                    i = q.end - 1;
                } else {
                    lastWasAtomQuantifier = false;
                }
            }
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            lastWasAtomQuantifier = false;
            continue;
        }
        if (ch === '(') {
            totalParens++;
            if (totalParens > 6) return false;
            // Reject lookbehind/lookahead nesting bloat gently? Keep standard group tracking
            stack.push({ hasRepeatableQuantifier: false, hasAlternation: false });
            lastWasAtomQuantifier = false;
            continue;
        }
        if (ch === ')') {
            if (stack.length === 0) return false;
            const group = stack.pop()!;
            const q = readQuantifier(pattern, i + 1);
            if (q) {
                // Reject repeating a group that contains a repeatable quantifier or alternation
                if (q.repeatable && (group.hasRepeatableQuantifier || group.hasAlternation)) {
                    return false;
                }
                if (q.repeatable && stack.length > 0) {
                    stack[stack.length - 1].hasRepeatableQuantifier = true;
                }
                if (group.hasRepeatableQuantifier && stack.length > 0) {
                    stack[stack.length - 1].hasRepeatableQuantifier = true;
                }
                lastWasAtomQuantifier = true;
                i = q.end - 1;
            } else {
                if (group.hasRepeatableQuantifier && stack.length > 0) {
                    stack[stack.length - 1].hasRepeatableQuantifier = true;
                }
                lastWasAtomQuantifier = false;
            }
            continue;
        }
        if (ch === '|') {
            if (stack.length > 0) {
                stack[stack.length - 1].hasAlternation = true;
            }
            lastWasAtomQuantifier = false;
            continue;
        }
        if (ch === '+' || ch === '*' || ch === '?' || ch === '{') {
            const q = readQuantifier(pattern, i);
            if (q) {
                if (lastWasAtomQuantifier) return false;
                if (q.repeatable && stack.length > 0) {
                    stack[stack.length - 1].hasRepeatableQuantifier = true;
                }
                lastWasAtomQuantifier = true;
                i = q.end - 1;
                continue;
            }
        }
        lastWasAtomQuantifier = false;
    }

    if (inCharClass || stack.length !== 0) return false;
    return true;
}

export function safeRegexTest(pattern: string, value: string): boolean {
    if (!pattern) return true;
    const strVal = String(value ?? '');
    if (strVal.length > MAX_INPUT_LENGTH) {
        return false;
    }
    if (!isSafeRegexPattern(pattern)) {
        // #584: Fail closed on unsafe/ReDoS admin patterns instead of accepting arbitrary input
        return false;
    }
    let compiled = REGEX_CACHE.get(pattern);
    if (compiled === undefined) {
        try {
            compiled = new RegExp(pattern);
        } catch {
            compiled = null;
        }
        if (REGEX_CACHE.size > 100) REGEX_CACHE.clear();
        REGEX_CACHE.set(pattern, compiled);
    }
    if (!compiled) return false;
    return compiled.test(strVal);
}
