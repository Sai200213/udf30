import { ref, listAll, getMetadata } from 'firebase/storage';
import { httpsCallable } from 'firebase/functions';
import { storage, functions, auth, ensureAuthenticated } from '../firebase/config';

/**
 * Recursively calculates the total storage consumption of a folder in bytes.
 * Tries the getStorageFolderSizeServer Cloud Function first (bypassing deny-all rules),
 * falling back to client-side listAll.
 */
export const getStorageFolderSize = async (folderPath: string): Promise<number> => {
    if (!folderPath) return 0;
    try {
        const getSizeFn = httpsCallable<{ folderPath: string }, { totalBytes: number }>(functions, 'getStorageFolderSizeServer');
        const res = await getSizeFn({ folderPath });
        if (res.data && typeof res.data.totalBytes === 'number') {
            return res.data.totalBytes;
        }
    } catch (cfErr) {
        // Fall back to client-side calculation
    }

    try {
        const folderRef = ref(storage, folderPath);
        const res = await listAll(folderRef);
        
        let totalSize = 0;
        const metadataPromises = res.items.map(async (itemRef) => {
            try {
                const meta = await getMetadata(itemRef);
                return meta.size;
            } catch (err) {
                console.error("Failed to get file metadata:", err);
                return 0;
            }
        });
        
        const sizes = await Promise.all(metadataPromises);
        totalSize += sizes.reduce((acc, curr) => acc + curr, 0);
        
        const subfolderPromises = res.prefixes.map(prefixRef => getStorageFolderSize(prefixRef.fullPath));
        const subfolderSizes = await Promise.all(subfolderPromises);
        totalSize += subfolderSizes.reduce((acc, curr) => acc + curr, 0);
        
        return totalSize;
    } catch (err: any) {
        if (err.code === 'storage/object-not-found') return 0;
        console.error(`Failed to calculate storage size for ${folderPath}:`, err);
        return 0;
    }
};


export interface FileCompressionOptions {
    skipCompression?: boolean;
    password?: string;
}

export const autoCompressFile = async (file: File, options?: FileCompressionOptions): Promise<File> => {
    if (options?.skipCompression) return file;

    if (file.type.startsWith('image/') && file.type !== 'image/gif') {
        try {
            // Document scans need high resolution and crisp quality (2400px max size, 0.90 quality)
            const compressed = await compressImage(file, 2400, 0.90);
            return compressed;
        } catch (e) {
            console.warn("[STORAGE] Image compression failed, uploading original:", e);
            return file;
        }
    }

    // PDF document compression (converts multi-page phone/scanner PDFs to optimized high-res Flate PDFs)
    if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        try {
            const { compressPdf } = await import('../utils/pdfCompression');
            return await compressPdf(file, { password: options?.password });
        } catch (e) {
            console.warn("[STORAGE] PDF compression failed, uploading original:", e);
            return file;
        }
    }

    return file;
};

/**
 * Uploads a file via a Cloud Function signed URL.
 * The Cloud Function validates ownership and returns a signed URL.
 * The file is then PUT to that URL directly — no storage rules involved.
 */
export interface CorrectionUploadAuth {
    correctionToken?: string;
    correctionSessionToken?: string;
}

export const uploadViaSignedUrl = async (
    context: 'onboarding' | 'employee' | 'admin' | 'profile',
    storagePath: string,
    file: File,
    onProgress?: (percent: number) => void,
    correctionAuth?: CorrectionUploadAuth
): Promise<string> => {
    // Ensure caller is authenticated (anonymous or permanent) so request.auth is populated in Cloud Function
    let user = auth.currentUser;
    if (!user) {
        user = await ensureAuthenticated();
    }

    const getUploadUrlFn = httpsCallable<
        { context: string; storagePath: string; contentType: string; fileSize: number; correctionToken?: string; correctionSessionToken?: string },
        { success: boolean; uploadUrl: string; storagePath: string; requiredHeaders?: Record<string, string> }
    >(functions, 'getUploadUrl');

    const result = await getUploadUrlFn({
        context,
        storagePath,
        contentType: file.type || 'application/octet-stream',
        fileSize: file.size,
        ...(correctionAuth?.correctionToken ? { correctionToken: correctionAuth.correctionToken } : {}),
        ...(correctionAuth?.correctionSessionToken ? { correctionSessionToken: correctionAuth.correctionSessionToken } : {}),
    });

    if (!result.data?.success || !result.data?.uploadUrl) {
        throw new Error('Failed to get upload URL from server.');
    }

    const { uploadUrl, requiredHeaders } = result.data;

    // Upload via fetch PUT to the signed URL (supports progress via XHR)
    await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl, true);
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        // F1-C04: Apply any GCS V4 signed extension headers returned by server (e.g., x-goog-content-length-range)
        if (requiredHeaders && typeof requiredHeaders === 'object') {
            for (const [hdrKey, hdrVal] of Object.entries(requiredHeaders)) {
                if (hdrKey && hdrVal) xhr.setRequestHeader(hdrKey, String(hdrVal));
            }
        }

        if (onProgress) {
            xhr.upload.onprogress = (e) => {
                if (e.lengthComputable) {
                    onProgress(Math.round((e.loaded / e.total) * 100));
                }
            };
        }

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
            } else {
                reject(new Error(`Upload failed: HTTP ${xhr.status}`));
            }
        };
        xhr.onerror = () => reject(new Error('Upload network error.'));
        xhr.send(file);
    });

    return storagePath;
};

/**
 * Basic file upload (no progress tracking).
 * Uses Cloud Function signed URLs to bypass storage rules restrictions.
 */
// #582: Sanitize storage path segments and strictly allowlist safe passthrough URLs
const sanitizeStorageSegment = (raw: string): string => String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_');
const sanitizeStoragePath = (rawPath: string): string =>
    String(rawPath || '')
        .split('/')
        .filter(seg => seg && seg !== '.' && seg !== '..')
        .map(sanitizeStorageSegment)
        .join('/');
const isSafePassthroughUrl = (url: string): boolean => {
    if (!url) return false;
    const lower = url.toLowerCase();
    return (
        lower.startsWith('https://') ||
        lower.startsWith('blob:') ||
        /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url)
    );
};

export const uploadFile = async (
    file: File,
    path: string,
    fileName?: string,
    options?: FileCompressionOptions
): Promise<string> => {
    try {
        const processedFile = await autoCompressFile(file, options);
        const finalName = sanitizeStorageSegment(fileName || `${Date.now()}_${processedFile.name}`);
        const cleanPath = sanitizeStoragePath(path);
        const storagePath = `${cleanPath}/${finalName}`;

        // Determine context for Cloud Function signed URL:
        const context: 'onboarding' | 'employee' | 'admin' | 'profile' =
            storagePath.startsWith('onboarding/') ? 'onboarding' :
            storagePath.includes('/profile/') ? 'profile' :
            (storagePath.startsWith('public/') || storagePath.includes('/bgv/') || storagePath.includes('/disciplinary/')) ? 'admin' :
            'employee';

        try {
            return await uploadViaSignedUrl(context, storagePath, processedFile);
        } catch (cfErr: any) {
            console.error('[STORAGE] Signed URL upload failed in uploadFile:', cfErr);
            throw new Error(cfErr?.message || 'Secure upload service unavailable. Please retry.');
        }
    } catch (error) {
        console.error("Error uploading file:", error);
        throw error;
    }
};

const SIGNED_URL_CACHE_PREFIX = 'udf_signed_url_v1_';
const SIGNED_URL_TTL_MS = 25 * 60 * 1000; // 25 minutes
// COST-08: In-memory O(1) cache + in-flight request deduplication (memory + sessionStorage only — never persisted to disk)
const memSignedUrlCache = new Map<string, { url: string; expiresAt: number }>();
const pendingUrlRequests = new Map<string, Promise<string>>();

const getSignedUrlScope = (): string => auth.currentUser?.uid || 'anon';
const getScopedKey = (path: string): string => `${getSignedUrlScope()}|${path}`;
const getStorageCacheKey = (path: string): string => `${SIGNED_URL_CACHE_PREFIX}${getSignedUrlScope()}_${path}`;

export const clearSignedUrlCache = (): void => {
    memSignedUrlCache.clear();
    pendingUrlRequests.clear();
    if (typeof window === 'undefined') return;
    try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
            const k = sessionStorage.key(i);
            if (k && k.startsWith(SIGNED_URL_CACHE_PREFIX)) {
                sessionStorage.removeItem(k);
            }
        }
    } catch {}
};

export const getCachedSignedUrl = (path: string): string | null => {
    if (!path) return null;
    const memKey = getScopedKey(path);
    const memHit = memSignedUrlCache.get(memKey);
    if (memHit) {
        if (Date.now() < memHit.expiresAt) return memHit.url;
        memSignedUrlCache.delete(memKey);
    }
    if (typeof window === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(getStorageCacheKey(path));
        if (!raw) return null;
        const entry = JSON.parse(raw);
        if (entry && entry.url && typeof entry.expiresAt === 'number' && Date.now() < entry.expiresAt) {
            memSignedUrlCache.set(memKey, { url: entry.url, expiresAt: entry.expiresAt });
            return entry.url;
        }
        sessionStorage.removeItem(getStorageCacheKey(path));
    } catch {}
    return null;
};

export const setCachedSignedUrl = (path: string, url: string): void => {
    if (!path || !url) return;
    const expiresAt = Date.now() + SIGNED_URL_TTL_MS;
    memSignedUrlCache.set(getScopedKey(path), { url, expiresAt });
    if (typeof window === 'undefined') return;
    try {
        sessionStorage.setItem(getStorageCacheKey(path), JSON.stringify({ url, expiresAt }));
    } catch {}
};

export const invalidateSignedUrl = (path: string): void => {
    if (!path) return;
    memSignedUrlCache.delete(getScopedKey(path));
    pendingUrlRequests.delete(getScopedKey(path));
    if (typeof window === 'undefined') return;
    try {
        sessionStorage.removeItem(getStorageCacheKey(path));
    } catch {}
};

/**
 * Resolves a secure storage path by returning a cached/signed URL.
 * Deduplicates simultaneous in-flight requests and caches per UID in memory + sessionStorage.
 */
export const getSecureURL = async (storagePath: string | any): Promise<string> => {
    // Sanitize: extract storagePath from object if accidentally passed as {storagePath: '...'}
    const resolvedPath: string = typeof storagePath === 'object' && storagePath !== null && 'storagePath' in storagePath
        ? storagePath.storagePath
        : (typeof storagePath === 'string' ? storagePath : '');

    // If it's already an http/data/blob URL or empty, return it directly
    // #582: Only pass through https:, blob:, or safe raster data:image/*;base64, URLs (block http:/data:text/html/svg)
    if (!resolvedPath) return '';
    if (resolvedPath.startsWith('http://') || resolvedPath.startsWith('https://') || resolvedPath.startsWith('data:') || resolvedPath.startsWith('blob:')) {
        return isSafePassthroughUrl(resolvedPath) ? resolvedPath : '';
    }

    // 0. Check memory + sessionStorage cache first (0ms latency)
    const cached = getCachedSignedUrl(resolvedPath);
    if (cached) {
        return cached;
    }

    // 1. Coalesce simultaneous callers asking for the exact same document
    const scopeKey = getScopedKey(resolvedPath);
    const inFlight = pendingUrlRequests.get(scopeKey);
    if (inFlight) {
        return inFlight;
    }

    const fetchPromise = (async (): Promise<string> => {
        try {
            const getSecureDocFn = httpsCallable<{ storagePath: string }, { success: boolean; url: string }>(functions, 'getSecureDocumentURL');
            const result = await getSecureDocFn({ storagePath: resolvedPath });
            if (result.data?.success && result.data?.url) {
                setCachedSignedUrl(resolvedPath, result.data.url);
                return result.data.url;
            }
        } catch {
            // If file was relocated from employees/{id}/joining/... to onboarding/{id}/..., try signed URL for fallback path
            if (resolvedPath.startsWith('employees/')) {
                const parts = resolvedPath.split('/');
                const joiningIdx = parts.indexOf('joining');
                if (joiningIdx !== -1 && joiningIdx < parts.length - 1) {
                    const subPath = parts.slice(joiningIdx + 1).join('/');
                    const fallbackPath = `onboarding/${parts[1]}/${subPath}`;
                    try {
                        const fallbackFn = httpsCallable<{ storagePath: string }, { success: boolean; url: string }>(functions, 'getSecureDocumentURL');
                        const fallbackRes = await fallbackFn({ storagePath: fallbackPath });
                        if (fallbackRes.data?.success && fallbackRes.data?.url) {
                            setCachedSignedUrl(resolvedPath, fallbackRes.data.url);
                            return fallbackRes.data.url;
                        }
                    } catch {
                        // ignore fallback failure
                    }
                }
            }
        }

        console.warn("Secure document unavailable at path:", resolvedPath);
        return '';
    })();

    pendingUrlRequests.set(scopeKey, fetchPromise);
    try {
        return await fetchPromise;
    } finally {
        if (pendingUrlRequests.get(scopeKey) === fetchPromise) {
            pendingUrlRequests.delete(scopeKey);
        }
    }
};

/**
 * getBatchSignedURLs (CLOUD-8)
 * Fetches signed URLs for multiple paths in a single round-trip using getBatchSignedViewUrls Cloud Function.
 * Reads and updates the 25-minute memory/sessionStorage cache and shares pending in-flight promises.
 */
export const getBatchSignedURLs = async (storagePaths: (string | any)[]): Promise<Record<string, string>> => {
    const results: Record<string, string> = {};
    const uncachedSet = new Set<string>();
    const waitPromises: Array<[string, Promise<string>]> = [];

    for (const raw of storagePaths) {
        const p: string = typeof raw === 'object' && raw !== null && 'storagePath' in raw
            ? raw.storagePath
            : (typeof raw === 'string' ? raw : '');
        if (!p) continue;
        if (p.startsWith('http://') || p.startsWith('https://') || p.startsWith('data:') || p.startsWith('blob:')) {
            if (isSafePassthroughUrl(p)) {
                results[p] = p;
            }
            continue;
        }
        const cached = getCachedSignedUrl(p);
        if (cached) {
            results[p] = cached;
            continue;
        }
        const scopeKey = getScopedKey(p);
        const existingInFlight = pendingUrlRequests.get(scopeKey);
        if (existingInFlight) {
            waitPromises.push([p, existingInFlight]);
        } else {
            uncachedSet.add(p);
        }
    }

    const uncachedPaths = Array.from(uncachedSet);

    if (uncachedPaths.length > 0) {
        // Process uncached paths in chunks of 25, registering per-path promises in pendingUrlRequests
        const CHUNK_SIZE = 25;
        const batchFn = httpsCallable<{ storagePaths: string[] }, { success: boolean; urls: Record<string, string> }>(
            functions,
            'getBatchSignedViewUrls'
        );

        for (let i = 0; i < uncachedPaths.length; i += CHUNK_SIZE) {
            const chunk = uncachedPaths.slice(i, i + CHUNK_SIZE);
            const resolvers = new Map<string, (url: string) => void>();
            const chunkPromises: Array<[string, Promise<string>]> = [];

            for (const p of chunk) {
                const scopeKey = getScopedKey(p);
                let resFn!: (url: string) => void;
                const prom = new Promise<string>((resolve) => {
                    resFn = resolve;
                });
                resolvers.set(p, resFn);
                pendingUrlRequests.set(scopeKey, prom);
                chunkPromises.push([scopeKey, prom]);
            }

            try {
                const resp = await batchFn({ storagePaths: chunk });
                const urlsMap = (resp.data?.success && resp.data.urls) ? resp.data.urls : {};
                for (const pathKey of chunk) {
                    const signedUrl = urlsMap[pathKey] || '';
                    if (signedUrl) {
                        results[pathKey] = signedUrl;
                        setCachedSignedUrl(pathKey, signedUrl);
                    }
                    resolvers.get(pathKey)?.(signedUrl);
                }
            } catch (batchErr) {
                console.warn('[STORAGE] getBatchSignedURLs chunk error, falling back to sequential getSecureURL:', batchErr);
                // Clear batch promises BEFORE calling getSecureURL so getSecureURL executes instead of awaiting itself
                for (const [scopeKey, prom] of chunkPromises) {
                    if (pendingUrlRequests.get(scopeKey) === prom) {
                        pendingUrlRequests.delete(scopeKey);
                    }
                }
                await Promise.all(chunk.map(async (p) => {
                    let resolved = '';
                    try {
                        resolved = await getSecureURL(p);
                        if (resolved) results[p] = resolved;
                    } catch {}
                    resolvers.get(p)?.(resolved);
                }));
            } finally {
                for (const [scopeKey, prom] of chunkPromises) {
                    if (pendingUrlRequests.get(scopeKey) === prom) {
                        pendingUrlRequests.delete(scopeKey);
                    }
                }
            }
        }
    }

    if (waitPromises.length > 0) {
        const awaited = await Promise.all(waitPromises.map(async ([p, prom]) => [p, await prom.catch(() => '')] as const));
        for (const [p, url] of awaited) {
            if (url) results[p] = url;
        }
    }

    return results;
};

/**
 * Downloads a file at storagePath as a Blob via cached/deduped getSecureURL (UDF-AUD-256 + COST-08).
 */
export const getSecureBlob = async (storagePath: string | any): Promise<Blob> => {
    const resolvedPath: string = typeof storagePath === 'object' && storagePath !== null && 'storagePath' in storagePath
        ? storagePath.storagePath
        : (typeof storagePath === 'string' ? storagePath : '');

    if (!resolvedPath) {
        throw new Error('Empty storage path provided to getSecureBlob');
    }

    // #582: Restrict direct fetch passthrough strictly to blob: and https:// URLs
    if (resolvedPath.startsWith('blob:') || resolvedPath.startsWith('https://')) {
        const resp = await fetch(resolvedPath);
        if (!resp.ok) throw new Error(`HTTP error fetching blob: ${resp.status}`);
        return await resp.blob();
    }
    if (resolvedPath.startsWith('http://') || resolvedPath.startsWith('data:')) {
        throw new Error('Insecure or unsupported URL scheme blocked.');
    }

    const signedUrl = await getSecureURL(resolvedPath);
    if (signedUrl) {
        const resp = await fetch(signedUrl);
        if (resp.ok) {
            return await resp.blob();
        }
        throw new Error(`HTTP error fetching signed document: ${resp.status}`);
    }
    throw new Error('Secure document signed URL unavailable.');
};

/**
 * Safely revokes a client-side Blob URL created by getSecureURL to free browser memory.
 */
export const revokeSecureURL = (url?: string | null): void => {
    if (url && typeof url === 'string' && url.startsWith('blob:')) {
        try {
            URL.revokeObjectURL(url);
        } catch (e) {
            // Ignore if already revoked or invalid
        }
    }
};

/**
 * Upload a document with real-time progress tracking via signed URL (UDF-AUD-256).
 * Used for joining form and employee document uploads.
 */
export const uploadDocumentWithProgress = async (
    file: File,
    path: string,
    onProgress?: (percent: number) => void,
    options?: FileCompressionOptions
): Promise<string> => {
    const processedFile = await autoCompressFile(file, options);
    const context = path.startsWith('employees/')
        ? 'employee'
        : path.startsWith('staff_accounts/')
            ? 'profile'
            : path.startsWith('public/') || path.startsWith('site_assets/') || path.startsWith('blog_assets/') || path.startsWith('portal_assets/')
                ? 'admin'
                : 'onboarding';
    return await uploadViaSignedUrl(context, path, processedFile, onProgress);
};


/**
 * Upload a submission document with progress.
 * Path: onboarding/{draftId or uid}/{fieldId}/{filename}
 * Uses Cloud Function signed URL — no storage rules involved.
 */
export const uploadSubmissionDocument = async (
    fieldId: string,
    file: File,
    onProgress?: (percent: number) => void,
    customFolder?: string,
    options?: FileCompressionOptions,
    correctionAuth?: CorrectionUploadAuth
): Promise<string> => {
    const processedFile = await autoCompressFile(file, options);
    const safeName = `${Date.now()}_${sanitizeStorageSegment(processedFile.name)}`;

    let user = auth.currentUser;
    if (!user) {
        user = await ensureAuthenticated();
    }
    const uid = user?.uid;
    if (!uid) throw new Error('User must be authenticated to upload documents.');

    // Require a persistent draft/application ID folder so onboarding files never split under ownerUid
    if (!customFolder && !correctionAuth) {
        throw new Error('Application draft ID must be generated before uploading documents.');
    }
    const folderName = sanitizeStorageSegment(customFolder || uid);
    const safeFieldId = sanitizeStorageSegment(fieldId);
    const storagePath = `onboarding/${folderName}/${safeFieldId}/${safeName}`;

    try {
        // Primary: Cloud Function signed URL (no storage rules, no query limit)
        return await uploadViaSignedUrl('onboarding', storagePath, processedFile, onProgress, correctionAuth);
    } catch (cfError: any) {
        console.error('[STORAGE] Signed URL upload failed:', cfError);
        throw new Error(cfError?.message || 'Secure upload service unavailable. Please retry.');
    }
};

export const uploadEmployeeDocument = async (
    employeeId: string,
    file: File,
    docType: string,
    correctionAuth?: CorrectionUploadAuth
) => {
    const safeEmpId = sanitizeStorageSegment(employeeId);
    const safeDocType = sanitizeStorageSegment(docType);
    const safeFileName = sanitizeStorageSegment(file.name);
    const storagePath = `employees/${safeEmpId}/joining/${safeDocType}_${safeFileName}`;
    try {
        return await uploadViaSignedUrl('employee', storagePath, file, undefined, correctionAuth);
    } catch (cfError: any) {
        console.error('[STORAGE] Signed URL upload failed:', cfError);
        throw new Error(cfError?.message || 'Secure upload service unavailable. Please retry.');
    }
};

export const uploadSubmissionAttachment = async (
    submissionId: string,
    file: File
) => {
    // Use the current user's UID as the folder name to satisfy storage rules
    let user = auth.currentUser;
    if (!user) {
        user = await ensureAuthenticated();
    }
    const uid = user?.uid;
    if (!uid) throw new Error('User must be authenticated to upload documents.');
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `onboarding/${uid}/${safeName}`;
    return uploadViaSignedUrl('onboarding', storagePath, file);
};

/**
 * Upload a profile photo for a user (employee or staff).
 * Compresses the image client-side before uploading and cleans up legacy differently-named avatar files (UDF-AUD-164).
 */
export const uploadProfilePhoto = async (
    userId: string,
    file: File,
    userType: 'employees' | 'staff_accounts' = 'employees',
    previousPhotoPath?: string
): Promise<string> => {
    try {
        const compressed = await compressImage(file, 400, 0.8);
        const folder = userType === 'staff_accounts' ? 'staff_accounts' : 'employees';
        const storagePath = `${folder}/${userId}/profile/avatar.jpg`;
        try {
            const uploadedPath = await uploadViaSignedUrl('profile', storagePath, compressed);
            invalidateSignedUrl(storagePath);

            // Best-effort cleanup of older differently-named avatar files in Storage (UDF-AUD-164)
            try {
                const deleteFn = httpsCallable<
                    { storagePath: string; pruneSiblingProfileFiles?: boolean },
                    { success: boolean }
                >(functions, 'deleteStoragePath');
                await deleteFn({ storagePath, pruneSiblingProfileFiles: true }).catch(() => {});

                if (previousPhotoPath && typeof previousPhotoPath === 'string') {
                    let prevResolved = previousPhotoPath.trim();
                    if (prevResolved.includes('firebasestorage.googleapis.com')) {
                        const m = prevResolved.match(/\/o\/([^?#]+)/);
                        if (m && m[1]) prevResolved = decodeURIComponent(m[1]);
                    }
                    prevResolved = prevResolved.replace(/\\/g, '/').replace(/^\/+/, '');
                    if (
                        prevResolved &&
                        prevResolved !== storagePath &&
                        prevResolved.includes('/profile/') &&
                        !prevResolved.includes('..') &&
                        !prevResolved.startsWith('http') &&
                        !prevResolved.startsWith('data:') &&
                        !prevResolved.startsWith('blob:')
                    ) {
                        invalidateSignedUrl(prevResolved);
                        await deleteStorageFile(prevResolved).catch(() => {});
                    }
                }
            } catch {
                // Non-fatal: new avatar upload already succeeded
            }

            return uploadedPath;
        } catch (cfError: any) {
            console.error('[STORAGE] Signed URL upload failed:', cfError);
            throw new Error(cfError?.message || 'Secure upload service unavailable. Please retry.');
        }
    } catch (error) {
        console.error('Error uploading profile photo:', error);
        throw error;
    }
};

/**
 * Client-side image compression for fast avatar loading.
 */
function compressImage(file: File, maxSize: number, quality: number): Promise<File> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const reader = new FileReader();
        reader.onload = (e) => {
            img.src = e.target?.result as string;
        };
        img.onload = () => {
            const canvas = document.createElement('canvas');
            let { width, height } = img;
            if (width > height) {
                if (width > maxSize) { height = (height * maxSize) / width; width = maxSize; }
            } else {
                if (height > maxSize) { width = (width * maxSize) / height; height = maxSize; }
            }
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) return reject(new Error('Canvas not supported'));
            ctx.drawImage(img, 0, 0, width, height);
            canvas.toBlob(
                (blob) => {
                    if (!blob) {
                        reject(new Error('Failed to compress image: empty canvas blob'));
                        return;
                    }
                    const originalName = file.name;
                    const dotIndex = originalName.lastIndexOf('.');
                    const baseName = dotIndex !== -1 ? originalName.substring(0, dotIndex) : originalName;
                    const newName = `${baseName}.jpg`;
                    resolve(new File([blob], newName, { type: 'image/jpeg' }));
                },
                'image/jpeg',
                quality
            );
        };
        img.onerror = reject;
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}
/**
 * Safely deletes a single file in Firebase Storage.
 * Handles storage path string or object containing storagePath.
 * Calls deleteStoragePath Cloud Function to bypass storage.rules deny-all.
 */
export const deleteStorageFile = async (
    filePath: string | any,
    correctionAuth?: CorrectionUploadAuth
): Promise<boolean> => {
    let resolvedPath: string = typeof filePath === 'object' && filePath !== null && 'storagePath' in filePath
        ? filePath.storagePath
        : (typeof filePath === 'string' ? filePath : '');

    // If full Firebase storage URL was passed, extract the storage path:
    if (resolvedPath.includes('firebasestorage.googleapis.com')) {
        const match = resolvedPath.match(/\/o\/([^?#]+)/);
        if (match && match[1]) {
            resolvedPath = decodeURIComponent(match[1]);
        }
    }

    // Skip empty or external/blob URLs
    if (!resolvedPath || resolvedPath.startsWith('http') || resolvedPath.startsWith('blob:') || resolvedPath.startsWith('data:')) {
        return false;
    }

    // Admin SDK Cloud Function (direct client Storage writes are blocked by deny-all storage.rules)
    try {
        const deleteFn = httpsCallable<
            { storagePath: string; isFolder?: boolean; correctionToken?: string; correctionSessionToken?: string },
            { success: boolean }
        >(functions, 'deleteStoragePath');
        const res = await deleteFn({
            storagePath: resolvedPath,
            isFolder: false,
            ...(correctionAuth?.correctionToken ? { correctionToken: correctionAuth.correctionToken } : {}),
            ...(correctionAuth?.correctionSessionToken ? { correctionSessionToken: correctionAuth.correctionSessionToken } : {}),
        });
        if (res.data?.success) {
            console.log(`[STORAGE] Deleted file via Cloud Function: ${resolvedPath}`);
            return true;
        }
        return false;
    } catch (cfErr: any) {
        console.warn(`[STORAGE] deleteStoragePath Cloud Function failed for ${resolvedPath}:`, cfErr?.message || cfErr);
        return false;
    }
};

/**
 * Recursively deletes a folder and all its contents in Firebase Storage.
 * Calls deleteStoragePath Cloud Function with isFolder: true.
 */
export const deleteStorageFolder = async (folderPath: string): Promise<void> => {
    if (!folderPath) return;

    try {
        const deleteFn = httpsCallable<{ storagePath: string; isFolder?: boolean }, { success: boolean }>(functions, 'deleteStoragePath');
        const res = await deleteFn({ storagePath: folderPath, isFolder: true });
        if (res.data?.success) {
            console.log(`[STORAGE] Deleted folder via Cloud Function: ${folderPath}`);
        }
    } catch (cfErr: any) {
        console.warn(`[STORAGE] deleteStoragePath Cloud Function failed for folder ${folderPath}:`, cfErr?.message || cfErr);
    }
};

/**
 * Logical move of storage files from onboarding to permanent employee folder.
 */
export const moveStorageFiles = async (sourcePath: string, destinationPath: string): Promise<boolean> => {
    try {
        const moveFn = httpsCallable<{ sourcePath: string, destinationPath: string }, { success: boolean }>(functions, 'moveStorageFolder');
        const result = await moveFn({ sourcePath, destinationPath });
        return result.data.success;
    } catch (err) {
        console.error("Error moving storage files:", err);
        return false;
    }
};
