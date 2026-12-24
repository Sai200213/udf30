/**
 * configCache.ts (COST-02)
 * Tiered client-side cache + request deduplication + same-tab/cross-tab change sync
 * replacing always-on Firestore onSnapshot listeners for static/semi-static settings.
 *
 * Privacy boundary (user-mandated):
 * - Tier 1 (public structural settings: sites, form_sections, portal_config) -> memory + localStorage (15m TTL).
 * - Tier 2 (authenticated internal HR config: roles, workflows, editable_fields, leave_policy, staff_accounts)
 *   -> memory + sessionStorage ONLY (10m TTL), wiped immediately on logout so internal HR data never persists on disk.
 */

export type PublicConfigKey = 'sites' | 'form_sections' | 'portal_config' | 'legacy_claim_config';
export type PrivateConfigKey = 'roles' | 'workflows' | 'editable_fields' | 'leave_policy' | 'staff_accounts';
export type ConfigKey = PublicConfigKey | PrivateConfigKey;

const PUBLIC_KEYS = new Set<string>(['sites', 'form_sections', 'portal_config', 'legacy_claim_config']);
const PUBLIC_CACHE_PREFIX = 'udf_pub_cfg_v1_';
const PRIVATE_CACHE_PREFIX = 'udf_priv_cfg_v1_';
const PUBLIC_TTL_MS = 15 * 60 * 1000;  // 15 minutes
const PRIVATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CONFIG_EVENT_NAME = 'udf:config-changed';

interface CacheEnvelope<T> {
    data: T;
    expiresAt: number;
}

const memoryCache = new Map<string, CacheEnvelope<any>>();
const pendingFetches = new Map<string, Promise<any>>();
// #581: Monotonic generations prevent in-flight fetches from re-populating cache after logout/invalidation
let globalPrivateCacheGeneration = 0;
const keyCacheGenerations = new Map<ConfigKey, number>();

const isPublicKey = (key: ConfigKey): boolean => PUBLIC_KEYS.has(key);

const getStorageForKey = (key: ConfigKey): Storage | null => {
    if (typeof window === 'undefined') return null;
    try {
        return isPublicKey(key) ? window.localStorage : window.sessionStorage;
    } catch {
        return null;
    }
};

const getStorageKey = (key: ConfigKey): string =>
    `${isPublicKey(key) ? PUBLIC_CACHE_PREFIX : PRIVATE_CACHE_PREFIX}${key}`;

const getTtlMs = (key: ConfigKey): number =>
    isPublicKey(key) ? PUBLIC_TTL_MS : PRIVATE_TTL_MS;

export function getCachedConfig<T>(key: ConfigKey): T | null {
    const now = Date.now();
    const memHit = memoryCache.get(key);
    if (memHit) {
        if (memHit.expiresAt > now) {
            return memHit.data as T;
        }
        memoryCache.delete(key);
    }

    const store = getStorageForKey(key);
    if (!store) return null;

    try {
        const raw = store.getItem(getStorageKey(key));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as CacheEnvelope<T>;
        if (parsed && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now) {
            memoryCache.set(key, parsed);
            return parsed.data;
        }
        store.removeItem(getStorageKey(key));
    } catch {
        // Ignore corrupt/restricted storage
    }
    return null;
}

export function setCachedConfig<T>(key: ConfigKey, data: T, emitEvent = true): void {
    const envelope: CacheEnvelope<T> = {
        data,
        expiresAt: Date.now() + getTtlMs(key)
    };
    memoryCache.set(key, envelope);

    const store = getStorageForKey(key);
    if (store) {
        try {
            store.setItem(getStorageKey(key), JSON.stringify(envelope));
        } catch {
            // Quota or private mode
        }
    }

    if (emitEvent && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(CONFIG_EVENT_NAME, {
            detail: { key, data, invalidated: false }
        }));
    }
}

export function invalidateConfigCache(key: ConfigKey, emitEvent = true): void {
    keyCacheGenerations.set(key, (keyCacheGenerations.get(key) || 0) + 1);
    memoryCache.delete(key);
    pendingFetches.delete(key);

    const store = getStorageForKey(key);
    if (store) {
        try {
            store.removeItem(getStorageKey(key));
        } catch {}
    }

    if (emitEvent && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(CONFIG_EVENT_NAME, {
            detail: { key, invalidated: true }
        }));
    }
}

export function clearPrivateConfigCaches(): void {
    globalPrivateCacheGeneration += 1;
    for (const k of Array.from(memoryCache.keys())) {
        if (!PUBLIC_KEYS.has(k)) {
            memoryCache.delete(k);
        }
    }
    for (const k of Array.from(pendingFetches.keys())) {
        if (!PUBLIC_KEYS.has(k)) {
            pendingFetches.delete(k);
        }
    }
    if (typeof window !== 'undefined') {
        try {
            for (let i = sessionStorage.length - 1; i >= 0; i--) {
                const sKey = sessionStorage.key(i);
                if (sKey && sKey.startsWith(PRIVATE_CACHE_PREFIX)) {
                    sessionStorage.removeItem(sKey);
                }
            }
        } catch {}
    }
}

export async function dedupConfigFetch<T>(
    key: ConfigKey,
    fetcher: () => Promise<T>,
    forceRefresh = false
): Promise<T> {
    if (!forceRefresh) {
        const cached = getCachedConfig<T>(key);
        if (cached !== null) {
            return cached;
        }

        const existing = pendingFetches.get(key);
        if (existing) {
            return existing as Promise<T>;
        }
    }

    const startGlobalGen = globalPrivateCacheGeneration;
    const startKeyGen = keyCacheGenerations.get(key) || 0;

    const run = fetcher()
        .then((result) => {
            const keyUnchanged = (keyCacheGenerations.get(key) || 0) === startKeyGen;
            const privateUnchanged = isPublicKey(key) || globalPrivateCacheGeneration === startGlobalGen;
            if (keyUnchanged && privateUnchanged) {
                setCachedConfig(key, result, false);
            }
            return result;
        })
        .finally(() => {
            if (pendingFetches.get(key) === run) {
                pendingFetches.delete(key);
            }
        });

    pendingFetches.set(key, run);
    return run;
}

/**
 * Replaces Firestore onSnapshot for static/semi-static settings docs:
 * - Hydrates immediately from memory/storage cache (or a single deduplicated getDoc/getDocs).
 * - Stays synchronized across local admin saves (same tab + cross-tab storage events) with 0 persistent listeners.
 */
export function subscribeCachedConfig<T>(
    key: ConfigKey,
    callback: (value: T) => void,
    fetcher: () => Promise<T>,
    fallbackValue?: T
): () => void {
    let active = true;

    const cached = getCachedConfig<T>(key);
    if (cached !== null) {
        callback(cached);
    } else {
        dedupConfigFetch(key, fetcher)
            .then((fresh) => {
                if (active) callback(fresh);
            })
            .catch(() => {
                if (active && fallbackValue !== undefined) {
                    callback(fallbackValue);
                }
            });
    }

    if (typeof window === 'undefined') {
        return () => { active = false; };
    }

    const handleLocalEvent = (ev: Event) => {
        if (!active) return;
        const customEv = ev as CustomEvent<{ key: ConfigKey; data?: T; invalidated?: boolean }>;
        if (customEv.detail?.key !== key) return;

        if (!customEv.detail.invalidated && customEv.detail.data !== undefined) {
            callback(customEv.detail.data);
            return;
        }

        dedupConfigFetch(key, fetcher, true)
            .then((fresh) => {
                if (active) callback(fresh);
            })
            .catch(() => {});
    };

    const storageKey = getStorageKey(key);
    const handleStorageEvent = (ev: StorageEvent) => {
        if (!active || !isPublicKey(key) || ev.key !== storageKey) return;
        memoryCache.delete(key);
        if (ev.newValue) {
            try {
                const parsed = JSON.parse(ev.newValue) as CacheEnvelope<T>;
                if (parsed && typeof parsed.expiresAt === 'number' && parsed.expiresAt > Date.now()) {
                    memoryCache.set(key, parsed);
                    callback(parsed.data);
                    return;
                }
            } catch {}
        }
        dedupConfigFetch(key, fetcher, true)
            .then((fresh) => {
                if (active) callback(fresh);
            })
            .catch(() => {});
    };

    window.addEventListener(CONFIG_EVENT_NAME, handleLocalEvent);
    if (isPublicKey(key)) {
        window.addEventListener('storage', handleStorageEvent);
    }

    return () => {
        active = false;
        window.removeEventListener(CONFIG_EVENT_NAME, handleLocalEvent);
        if (isPublicKey(key)) {
            window.removeEventListener('storage', handleStorageEvent);
        }
    };
}
