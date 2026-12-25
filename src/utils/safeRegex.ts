/**
 * Safely compiles and tests regex patterns from dynamic configuration,
 * protecting against invalid syntax and catastrophic backtracking (ReDoS).
 */
const REGEX_CACHE = new Map<string, RegExp | null>();
const MAX_PATTERN_LENGTH = 200;
const MAX_INPUT_LENGTH = 2000;

// #584 & Phase 8 (#1): Block genuinely nested unbounded quantifiers, alternation in repeated groups,
// and backreferences — without falsely rejecting harmless optional `?` groups like `^(?:[0-9]{10})?$`.
const UNSAFE_NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})|\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,\d*\})|([+*])\s*\1|\\[1-9]/;

export function isSafeRegexPattern(pattern: string): boolean {
    if (!pattern || typeof pattern !== 'string') return false;
    if (pattern.length > MAX_PATTERN_LENGTH) return false;
    if (UNSAFE_NESTED_QUANTIFIER_RE.test(pattern)) return false;
    // Count only unescaped opening parens
    let unescapedParens = 0;
    for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '\\') { i++; continue; }
        if (pattern[i] === '(') unescapedParens++;
    }
    if (unescapedParens > 6) return false;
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
