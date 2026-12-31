const functions = require('firebase-functions'); // firebase-functions v7 = gen2 API
const admin = require('firebase-admin');
const bcrypt = require('bcryptjs');
const { onDocumentWritten, onDocumentCreated } = require('firebase-functions/v2/firestore');

admin.initializeApp();
admin.firestore().settings({ ignoreUndefinedProperties: true });

// SECURITY: Use bcrypt (cost 12) for all password operations — NOT SHA-256.
// bcrypt is intentionally slow, making brute-force attacks far more expensive.
const BCRYPT_ROUNDS = 12;

const hashPassword = async (password) => {
    return await bcrypt.hash(password, BCRYPT_ROUNDS);
};

const verifyPassword = async (plainText, hash) => {
    if (typeof plainText !== 'string' || typeof hash !== 'string' || !hash) {
        return false;
    }
    // Handle legacy SHA-256 hashes during migration period
    if (hash.length === 64 && !hash.startsWith('$2')) {
        // Requires LEGACY_SHA256_SALT env variable when verifying unmigrated legacy SHA-256 hashes (UDF-AUD-19)
        const crypto = require('crypto');
        const legacySalt = process.env.LEGACY_SHA256_SALT;
        if (!legacySalt) {
            console.warn('[SECURITY] LEGACY_SHA256_SALT environment variable is not set; skipping legacy SHA-256 comparison.');
            return false;
        }
        const sha256 = crypto.createHash('sha256').update(plainText + legacySalt).digest('hex');
        const a = Buffer.from(sha256, 'utf8');
        const b = Buffer.from(hash, 'utf8');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    // Cap bcrypt plaintext at 72 UTF-8 bytes (#521)
    if (Buffer.byteLength(plainText, 'utf8') > 72) {
        return false;
    }
    // Modern bcrypt hash
    return await bcrypt.compare(plainText, hash);
};

// STRICT CORS ORIGIN WHITELIST
// Prevents cross-origin malicious execution from unauthorized domains.
// #522: Only trust localhost origins in emulator or explicit non-production environments.
const IS_LOCAL_DEV = process.env.FUNCTIONS_EMULATOR === 'true' ||
    (Boolean(process.env.NODE_ENV) && process.env.NODE_ENV !== 'production');
const ALLOWED_CORS_ORIGINS = [
    'https://udfonline.in',
    'https://www.udfonline.in',
    'https://admin.udfonline.in',
    'https://employee.udfonline.in',
    ...(IS_LOCAL_DEV ? [
        'http://localhost:3000',
        'http://localhost:5173',
        'http://localhost',
        'capacitor://localhost'
    ] : [])
];

// COST-05: Per-instance short-TTL server cache for read-heavy static config/role docs.
// Never used for staff_accounts.{uid} status (manual disables must apply immediately).
const _fnServerCache = new Map();

function makeCachedDocSnap(id, data) {
    return {
        exists: data != null,
        id,
        data: () => (data || undefined)
    };
}

function makeCachedCollectionSnap(docs) {
    return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb) => docs.forEach(cb)
    };
}

function invalidateServerCache(prefix = '') {
    if (!prefix) {
        _fnServerCache.clear();
        return;
    }
    for (const k of _fnServerCache.keys()) {
        if (k === prefix || k.startsWith(prefix)) {
            _fnServerCache.delete(k);
        }
    }
}

async function getCachedServerDoc(db, docPath, ttlMs = 30000) {
    const key = `doc:${docPath}`;
    const now = Date.now();
    const hit = _fnServerCache.get(key);
    if (hit && hit.expiresAt > now) {
        return makeCachedDocSnap(hit.id, hit.data);
    }
    const snap = await db.doc(docPath).get();
    const rawData = snap.exists ? snap.data() : null;
    _fnServerCache.set(key, {
        id: snap.id,
        data: rawData,
        expiresAt: now + ttlMs
    });
    return snap;
}

async function getCachedServerCollection(db, collName, ttlMs = 30000, selectFields = null) {
    const fieldKey = Array.isArray(selectFields) && selectFields.length > 0 ? `:${selectFields.join(',')}` : '';
    const key = `col:${collName}${fieldKey}`;
    const now = Date.now();
    const hit = _fnServerCache.get(key);
    if (hit && hit.expiresAt > now) {
        return makeCachedCollectionSnap(hit.docs);
    }
    let query = db.collection(collName);
    if (Array.isArray(selectFields) && selectFields.length > 0) {
        query = query.select(...selectFields);
    }
    const snap = await query.get();
    const docs = snap.docs.map(d => ({
        id: d.id,
        data: () => d.data()
    }));
    _fnServerCache.set(key, {
        docs,
        expiresAt: now + ttlMs
    });
    return makeCachedCollectionSnap(docs);
}

/**
 * Secure wrapper around functions.https.onCall enforcing the strict CORS origin whitelist.
 */
const secureOnCall = (optsOrHandler, maybeHandler) => {
    const opts = typeof optsOrHandler === 'function' ? {} : (optsOrHandler || {});
    const handler = typeof optsOrHandler === 'function' ? optsOrHandler : maybeHandler;
    const memory = opts.memory || '512MiB';
    const isHeavyMem = ['1GiB', '2GiB', '4GiB', '8GiB', '16GiB', '32GiB'].includes(memory);
    return functions.https.onCall({
        cors: ALLOWED_CORS_ORIGINS,
        invoker: 'public',
        memory,
        cpu: opts.cpu ?? 1,
        concurrency: opts.concurrency ?? (isHeavyMem ? 20 : 80),
        ...opts
    }, handler);
};

// Shared IP/UID rate limiting for sensitive lookup endpoints (max 10 requests per minute)
const lookupRateLimits = new Map();

function checkLookupRateLimit(identifier) {
    const now = Date.now();
    const windowMs = 60 * 1000; // 1 minute
    const maxAttempts = 10;

    let record = lookupRateLimits.get(identifier);
    if (!record || now - record.startTime > windowMs) {
        record = { count: 1, startTime: now };
        lookupRateLimits.set(identifier, record);
        return true;
    }

    if (record.count >= maxAttempts) {
        return false;
    }

    record.count++;
    return true;
}

const NON_ADMIN_ROLE_IDS = new Set(['role-security-guard', 'role-bgv-vendor', 'role-viewer', 'guest']);
const SUPER_ADMIN_ROLE_IDS = new Set(['role-super-admin', 'super-admin']);

function resolveClientIp(request) {
    const rawReq = request && request.rawRequest ? request.rawRequest : {};
    // Do NOT trust client-spoofable headers (cf-connecting-ip / x-forwarded-for) ahead of rawRequest.ip (UDF-AUD-232/228)
    const ip = rawReq.ip || (rawReq.socket && rawReq.socket.remoteAddress) || (rawReq.connection && rawReq.connection.remoteAddress) || 'unknown_ip';
    return String(ip).split(',')[0].trim();
}

async function checkDistributedRateLimit(db, bucketKey, maxAttempts = 10, windowMs = 60 * 1000) {
    const safeKey = String(bucketKey || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120);
    const limitRef = db.collection('ip_rate_limits').doc(`rl_${safeKey}`);
    const now = Date.now();

    return db.runTransaction(async (tx) => {
        const snap = await tx.get(limitRef);
        const data = snap.exists ? (snap.data() || {}) : {};
        if (data.blockedUntil && data.blockedUntil > now) {
            return { allowed: false, count: data.count || maxAttempts, blockedUntil: data.blockedUntil };
        }
        const windowStart = Number(data.windowStart || 0);
        const expired = !snap.exists || (windowMs > 0 && now - windowStart > windowMs);
        const nextCount = expired ? 1 : Number(data.count || 0) + 1;
        if (nextCount > maxAttempts) {
            return { allowed: false, count: nextCount, blockedUntil: data.blockedUntil || (now + windowMs) };
        }
        tx.set(limitRef, {
            key: safeKey,
            count: nextCount,
            windowStart: expired ? now : windowStart,
            lastAttemptAt: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        return { allowed: true, count: nextCount };
    });
}

async function resolveStaffAuthz(db, uid, token = {}, options = {}) {
    if (!uid) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication is required.');
    }
    if (token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Anonymous sessions are not authorized for this action.');
    }

    // Lookup modern staff_accounts first; fallback to users on miss.
    const saSnap = await db.collection('staff_accounts').doc(uid).get();
    let staffDoc = saSnap.exists ? saSnap.data() : null;
    if (!staffDoc) {
        const uSnap = await db.collection('users').doc(uid).get();
        staffDoc = uSnap.exists ? uSnap.data() : null;
    }
    const docDisabled = Boolean(staffDoc && (staffDoc.isDisabled === true || staffDoc.isActive === false || !!staffDoc.deletedAt));
    if (token.isDisabled === true || docDisabled) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled or inactive.');
    }

    // #517 + F1-C01: Never fall back to stale JWT claims; missing, deleted, or disabled roles strip all powers
    const roleId = (staffDoc && staffDoc.roleId) || '';
    let roleData = null;
    let roleDisabled = Boolean(staffDoc && (!roleId || roleId === 'none'));
    let permissions = [];

    if (roleId && roleId !== 'none') {
        const roleSnap = await getCachedServerDoc(db, `roles/${roleId}`, 30000);
        if (!roleSnap.exists) {
            roleDisabled = true;
        } else {
            roleData = roleSnap.data() || {};
            if (roleData.isDisabled === true || roleData.isActive === false || Boolean(roleData.deletedAt)) {
                roleDisabled = true;
            } else if (Array.isArray(roleData.permissions)) {
                permissions = [...roleData.permissions];
            }
        }
    }

    if (!roleDisabled && staffDoc && staffDoc.permissionOverrides && typeof staffDoc.permissionOverrides === 'object') {
        for (const [pKey, pVal] of Object.entries(staffDoc.permissionOverrides)) {
            if (pVal === true && !permissions.includes(pKey)) {
                permissions.push(pKey);
            } else if (pVal === false) {
                permissions = permissions.filter(p => p !== pKey);
            }
        }
    }

    const hasSuperRole = Boolean(staffDoc) && (SUPER_ADMIN_ROLE_IDS.has(roleId) || (Array.isArray(staffDoc?.roles) && staffDoc.roles.some(r => SUPER_ADMIN_ROLE_IDS.has(r))));
    const isSuperAdmin = !roleDisabled && hasSuperRole;
    const isBgvVendor = !roleDisabled && Boolean(staffDoc) && (roleId === 'role-bgv-vendor' || permissions.includes('BGV_VENDOR'));
    const isEmployeeDoc = Boolean(staffDoc && staffDoc.type === 'Employee');
    const isActiveStaff = !roleDisabled && (isSuperAdmin || (Boolean(staffDoc) && !isEmployeeDoc && !NON_ADMIN_ROLE_IDS.has(roleId)));

    if (!options.allowEmployee && !isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Active staff or administrator authorization is required.');
    }

    const sitesManagedSet = new Set(
        staffDoc && Array.isArray(staffDoc.sitesManaged)
            ? staffDoc.sitesManaged.filter(Boolean)
            : []
    );

    if (options.includeSupervisorSites && isActiveStaff && !isSuperAdmin) {
        try {
            const sitesSnap = await getCachedServerDoc(db, 'settings/sites', 30000);
            if (sitesSnap.exists) {
                const candidateIds = new Set(
                    [uid, staffDoc?.id, staffDoc?.username, staffDoc?.usernameLower, staffDoc?.employeeId]
                        .filter(Boolean)
                        .map(v => String(v).trim())
                );
                const candidateLower = new Set(Array.from(candidateIds).map(v => v.toLowerCase()));
                const siteList = sitesSnap.data().sites || [];
                for (const s of siteList) {
                    if (!s || !s.id) continue;
                    const sups = Array.isArray(s.supervisorIds) ? s.supervisorIds : [s.supervisorId].filter(Boolean);
                    if (sups.some(sup => candidateIds.has(String(sup).trim()) || candidateLower.has(String(sup).trim().toLowerCase()))) {
                        sitesManagedSet.add(s.id);
                    }
                }
            }
        } catch (siteLookupErr) {
            console.warn('[resolveStaffAuthz] Failed site supervisor union:', siteLookupErr.message);
        }
    }

    return {
        uid,
        name: (staffDoc && (staffDoc.name || staffDoc.fullName || staffDoc.displayName)) || token.name || token.email || 'Admin',
        email: (staffDoc && staffDoc.email) || token.email || '',
        roleId,
        roleName: (roleData && roleData.name) || roleId || (isSuperAdmin ? 'Super Admin' : 'Staff'),
        roleDisabled,
        isSuperAdmin,
        isActiveStaff,
        isBgvVendor,
        permissions,
        sitesManaged: Array.from(sitesManagedSet),
        staffDoc
    };
}

async function assertPortalWritable(db, isSuperAdmin = false) {
    if (isSuperAdmin) return;
    const pcSnap = await getCachedServerDoc(db, 'settings/portal_config', 15000);
    if (!pcSnap.exists) return;
    const pc = pcSnap.data() || {};
    if (pc.manualEmergencyLock === true) {
        throw new functions.https.HttpsError('failed-precondition', 'System is currently in Emergency Lock mode. Only a Super Administrator can unlock or modify records.');
    }
    if (pc.manualReadOnly === true) {
        throw new functions.https.HttpsError('failed-precondition', 'System is currently in Read-Only maintenance mode. Mutations are temporarily disabled.');
    }
    if (pc.blockWritesOnLimit === true) {
        throw new functions.https.HttpsError('failed-precondition', 'Database writes are currently blocked due to quota limit safeguards. Only a Super Administrator can modify records.');
    }
}

function collectRecordSiteIds(data) {
    if (!data || typeof data !== 'object') return [];
    const siteSet = new Set();
    if (data.currentSiteId) siteSet.add(data.currentSiteId);
    if (data.siteId) siteSet.add(data.siteId);
    if (Array.isArray(data.assignedSiteIds)) {
        data.assignedSiteIds.forEach(s => { if (s) siteSet.add(s); });
    }
    return Array.from(siteSet);
}

function assertStaffHasSiteAccess(authz, recordSiteIds, globalScopePerms, denyMessage) {
    if (authz.isSuperAdmin) return;
    const hasGlobalScope = (globalScopePerms || []).some(p => authz.permissions.includes(p));
    if (hasGlobalScope) return;
    const sitesArr = Array.isArray(recordSiteIds) ? recordSiteIds.filter(Boolean) : [];
    if (sitesArr.length === 0 || !sitesArr.some(s => authz.sitesManaged.includes(s))) {
        throw new functions.https.HttpsError('permission-denied', denyMessage || 'You do not have site management authority for this record.');
    }
}

async function verifyCorrectionSessionHmac(db, correctionToken, sessionToken, candidateTargetIds = []) {
    if (!correctionToken || typeof correctionToken !== 'string' || !sessionToken || typeof sessionToken !== 'string') {
        return { valid: false, reason: 'missing_tokens' };
    }
    const cleanToken = correctionToken.trim();
    if (!cleanToken || cleanToken.includes('/') || cleanToken.includes('..')) {
        return { valid: false, reason: 'invalid_token' };
    }
    const docSnap = await db.collection('correction_requests').doc(cleanToken).get();
    if (!docSnap.exists) return { valid: false, reason: 'not_found' };
    const reqData = docSnap.data() || {};
    if (reqData.status !== 'pending') return { valid: false, reason: 'not_pending' };

    if (reqData.expiresAt) {
        const expiryDate = reqData.expiresAt.toDate ? reqData.expiresAt.toDate() : new Date(reqData.expiresAt);
        if (expiryDate < new Date()) return { valid: false, reason: 'expired' };
    }

    if (reqData.activeSessionToken && sessionToken !== reqData.activeSessionToken) {
        return { valid: false, reason: 'superseded' };
    }

    const hmacSecret = process.env.CORRECTION_HMAC_SECRET;
    if (!hmacSecret) {
        console.error('[SECURITY FATAL] CORRECTION_HMAC_SECRET environment variable is missing.');
        return { valid: false, reason: 'server_config' };
    }

    const crypto = require('crypto');
    const [tokenHash, tsStr] = String(sessionToken).split('.');
    const timestamp = parseInt(tsStr, 10);
    if (!tokenHash || isNaN(timestamp) || (Date.now() - timestamp > 2 * 60 * 60 * 1000)) {
        return { valid: false, reason: 'session_expired' };
    }

    const expectedPayload = `${cleanToken}:${timestamp}:${reqData.targetId}`;
    const expectedHash = crypto.createHmac('sha256', hmacSecret).update(expectedPayload).digest('hex');
    const providedBuf = Buffer.from(tokenHash, 'utf8');
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        return { valid: false, reason: 'invalid_hmac' };
    }

    if (Array.isArray(candidateTargetIds) && candidateTargetIds.length > 0) {
        const allowedTargets = new Set(
            [reqData.targetId, reqData.submissionId, reqData.employeeId, reqData.portalId]
                .filter(Boolean)
                .map(v => String(v).trim())
        );
        const matched = candidateTargetIds.some(id => allowedTargets.has(String(id).trim()));
        if (!matched) {
            return { valid: false, reason: 'target_mismatch' };
        }
    }

    return { valid: true, reqData, docRef: docSnap.ref };
}

function isRoleAssignedToSiteServer(roleId, siteObj, activeStaffList, rolesMap, modId = '') {
    if (!roleId) return true;
    if (SUPER_ADMIN_ROLE_IDS.has(roleId) || roleId === 'role-hr-manager') return true;
    const roleData = rolesMap.get(roleId);
    if (roleData && roleData.isDisabled === true) return false;

    const rPerms = roleData && Array.isArray(roleData.permissions) ? roleData.permissions : [];
    const globalPerms = new Set(['MANAGE_ALL_SITES', 'EMPLOYEES_VIEW_SCOPE_ALL', 'SUBMISSIONS_VIEW_SCOPE_ALL']);
    if (modId) globalPerms.add(`${modId}_VIEW_SCOPE_ALL`);
    if (rPerms.some(p => globalPerms.has(p))) return true;

    const matchingStaff = activeStaffList.filter(s => s && s.roleId === roleId);
    if (matchingStaff.length === 0) return false;
    if (!siteObj || !siteObj.id) return true;

    const supIds = new Set(
        (Array.isArray(siteObj.supervisorIds) ? siteObj.supervisorIds : [siteObj.supervisorId])
            .filter(Boolean)
            .map(v => String(v).trim().toLowerCase())
    );

    return matchingStaff.some(s => {
        if (s.permissionOverrides && typeof s.permissionOverrides === 'object') {
            for (const gp of globalPerms) {
                if (s.permissionOverrides[gp] === true) return true;
            }
        }
        if (Array.isArray(s.sitesManaged) && s.sitesManaged.includes(siteObj.id)) return true;
        const staffKeys = [s.id, s.uid, s.username, s.usernameLower].filter(Boolean).map(v => String(v).trim().toLowerCase());
        return staffKeys.some(k => supIds.has(k));
    });
}

// Secure server-side password hashing using bcrypt (cost 12)
exports.hashCandidatePasswordServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to secure password.');
    }
    if (request.auth.token && request.auth.token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }
    const { password } = request.data || {};
    if (!password || typeof password !== 'string' || password.length < 6 || password.length > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'Password must be between 6 and 72 characters');
    }
    const db = admin.firestore();
    const clientIp = resolveClientIp(request);
    const uidAllowed = checkLookupRateLimit(`hash_uid_${request.auth.uid}`);
    const ipLimit = await checkDistributedRateLimit(db, `hash_ip_${clientIp}`, 15, 60 * 1000);
    if (!uidAllowed || !ipLimit.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many requests. Please slow down.');
    }
    const hashed = await hashPassword(password);
    return { passwordHash: hashed };
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTH & IDENTITY INTEGRITY
// ─────────────────────────────────────────────────────────────────────────────

// Check global uniqueness across all identity collections
exports.checkGlobalUniqueness = secureOnCall(async (request) => {
    // Only authenticated users can check uniqueness (prevents public scraping)
    if (!request.auth || (request.auth.token && (request.auth.token.firebase?.sign_in_provider === 'anonymous' || request.auth.token.provider_id === 'anonymous'))) {
        throw new functions.https.HttpsError('unauthenticated', 'Verification rejected: Non-anonymous authentication required.');
    }
    const db = admin.firestore();
    const uniqRl = await checkDistributedRateLimit(db, `uniq_${request.auth.uid}`, 20, 60 * 1000);
    if (!uniqRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many uniqueness check requests.');
    }

    const { email, uid, options = {} } = request.data || {};
    const { excludeAdmin = false } = options;

    if (!email && !uid) {
        throw new functions.https.HttpsError('invalid-argument', 'Email or UID is required.');
    }

    // #545: Validate uid before calling .doc(uid) and restrict excludeAdmin to authorized staff/admins
    const cleanUid = (uid && typeof uid === 'string') ? uid.trim() : '';
    if (uid !== undefined && uid !== null && uid !== '' && !/^[a-zA-Z0-9_-]{3,128}$/.test(cleanUid)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid UID format.');
    }

    let effectiveExcludeAdmin = false;
    if (excludeAdmin === true) {
        try {
            const callerAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {});
            const canExclude = callerAuthz.isSuperAdmin || (
                callerAuthz.isActiveStaff && (
                    callerAuthz.permissions.includes('MANAGE_STAFF') ||
                    callerAuthz.permissions.includes('MANAGE_ROLES') ||
                    callerAuthz.permissions.includes('EMPLOYEES_IMPORT') ||
                    callerAuthz.permissions.includes('SUBMISSIONS_APPROVE')
                )
            );
            effectiveExcludeAdmin = canExclude;
        } catch (_) {
            effectiveExcludeAdmin = false;
        }
    }

    try {
        const checks = [];

        if (email && typeof email === 'string') {
            const normalizedEmail = email.toLowerCase().trim();
            checks.push(
                { type: 'staff_accounts', query: db.collection('staff_accounts').where('email', '==', normalizedEmail).get() },
                { type: 'employees', query: db.collection('employees').where('profileData.personalDetails.email', '==', normalizedEmail).get() },
                { type: 'employees', query: db.collection('employees').where('email', '==', normalizedEmail).get() },
                { type: 'employees', query: db.collection('employees').where('linkedGoogleEmail', '==', normalizedEmail).get() },
                { type: 'onboarding_submissions', query: db.collection('onboarding_submissions').where('email', '==', normalizedEmail).get() },
                { type: 'onboarding_submissions', query: db.collection('onboarding_submissions').where('linkedGoogleEmail', '==', normalizedEmail).get() }
            );

            if (!effectiveExcludeAdmin) {
                checks.unshift({ type: 'users', query: db.collection('users').where('email', '==', normalizedEmail).get() });
            }
        }

        if (cleanUid) {
            checks.push(
                { type: 'staff_accounts_doc', query: db.collection('staff_accounts').doc(cleanUid).get() },
                { type: 'employees', query: db.collection('employees').where('uid', '==', cleanUid).get() },
                { type: 'employees', query: db.collection('employees').where('linkedUid', '==', cleanUid).get() },
                { type: 'onboarding_submissions', query: db.collection('onboarding_submissions').where('uid', '==', cleanUid).get() },
                { type: 'onboarding_submissions', query: db.collection('onboarding_submissions').where('linkedUid', '==', cleanUid).get() }
            );

            if (!effectiveExcludeAdmin) {
                checks.unshift({ type: 'users_doc', query: db.collection('users').doc(cleanUid).get() });
            }
        }

        const results = await Promise.all(checks.map(c => c.query));

        let conflict = false;
        for (let i = 0; i < checks.length; i++) {
            const { type } = checks[i];
            const snap = results[i];

            if (type.endsWith('_doc')) {
                if (snap.exists) {
                    conflict = true;
                    break;
                }
                continue;
            }

            if (snap.empty) continue;

            if (type === 'users' || type === 'staff_accounts') {
                conflict = true;
                break;
            } else if (type === 'employees') {
                const active = snap.docs.some(doc => !doc.data().deletedAt);
                if (active) {
                    conflict = true;
                    break;
                }
            } else if (type === 'onboarding_submissions') {
                const active = snap.docs.some(doc => {
                    const data = doc.data();
                    return !data.deletedAt && data.status !== 'Rejected' && data.status !== 'Deleted';
                });
                if (active) {
                    conflict = true;
                    break;
                }
            }
        }

        return {
            unique: !conflict,
            conflict: conflict ? 'Account or email already exists in system' : null
        };
    } catch (error) {
        console.error('Error checking uniqueness:', error);
        throw new functions.https.HttpsError('internal', 'Search failed.');
    }
});

/**
 * Checks whether an existing Firebase Auth user (whose email triggered auth/email-already-exists)
 * has any linked record in Firestore or Recycle Bin before treating it as a removable orphan.
 */
async function resolveExistingAuthEmailConflict(db, normalizedEmail) {
    const existingAuth = await admin.auth().getUserByEmail(normalizedEmail);
    const uid = existingAuth.uid;

    const [
        recycleSnap,
        userDoc,
        staffDoc,
        empDoc,
        empUidSnap,
        empLinkedSnap,
        empGoogleEmailSnap,
        empEmailSnap,
        subDoc,
        subUidSnap,
        subEmailSnap,
    ] = await Promise.all([
        db.collection('recycle_bin').where('originalId', '==', uid).limit(1).get(),
        db.collection('users').doc(uid).get(),
        db.collection('staff_accounts').doc(uid).get(),
        db.collection('employees').doc(uid).get(),
        db.collection('employees').where('uid', '==', uid).limit(1).get(),
        db.collection('employees').where('linkedUid', '==', uid).limit(1).get(),
        db.collection('employees').where('linkedGoogleEmail', '==', normalizedEmail).limit(1).get(),
        db.collection('employees').where('email', '==', normalizedEmail).limit(1).get(),
        db.collection('onboarding_submissions').doc(uid).get(),
        db.collection('onboarding_submissions').where('linkedUid', '==', uid).limit(1).get(),
        db.collection('onboarding_submissions').where('email', '==', normalizedEmail).limit(1).get(),
    ]);

    if (!recycleSnap.empty) {
        throw new functions.https.HttpsError(
            'already-exists',
            'This email belongs to a soft-deleted account in the Recycle Bin. Restore or permanently delete it from Recycle Bin first.'
        );
    }

    const hasLinkedRecord =
        userDoc.exists ||
        staffDoc.exists ||
        empDoc.exists ||
        !empUidSnap.empty ||
        !empLinkedSnap.empty ||
        !empGoogleEmailSnap.empty ||
        !empEmailSnap.empty ||
        subDoc.exists ||
        !subUidSnap.empty ||
        !subEmailSnap.empty;

    if (hasLinkedRecord) {
        throw new functions.https.HttpsError('already-exists', 'Email already exists in Authentication system');
    }

    // Confirmed orphan Auth record with zero Firestore references: delete so creation can proceed cleanly.
    await admin.auth().deleteUser(uid);
}

function assertValidStaffPassword(password) {
    if (
        typeof password !== 'string' ||
        password.length < 8 ||
        password.length > 72 ||
        !/[A-Z]/.test(password) ||
        !/[a-z]/.test(password) ||
        !/([0-9]|[^A-Za-z0-9])/.test(password)
    ) {
        throw new functions.https.HttpsError(
            'invalid-argument',
            'Staff password must be at least 8 characters and include uppercase, lowercase, and a number or symbol.'
        );
    }
}

// Create a staff user
exports.createStaffUser = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    const db = admin.firestore();
    const callerAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {});
    if (!callerAuthz.isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only active SuperAdmins can create Staff accounts.');
    }
    await assertPortalWritable(db, true);

    const { email, password, name, username, roleId, phoneNumber } = request.data || {};

    if (!email || !password || !name || !username || !roleId) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }

    const cleanPhone = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
    if (cleanPhone) {
        const phoneDigits = cleanPhone.replace(/\D/g, '');
        if (!/^[+\d\s()-]{7,20}$/.test(cleanPhone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
            throw new functions.https.HttpsError('invalid-argument', 'Please enter a valid mobile number (7–15 digits).');
        }
    }

    // Enforce staff password complexity: 8+ chars with uppercase, lowercase, and number/special char (UDF-AUD-400)
    assertValidStaffPassword(password);

    const normalizedEmail = String(email).toLowerCase().trim();
    const cleanUsername = String(username).trim();
    const lowerUsername = cleanUsername.toLowerCase();

    try {
        // SYSTEMIC FIX: Check email AND username/usernameLower collisions BEFORE creating auth user (UDF-AUD-245)
        const [
            userSnap, staffSnapCurrent, empSnap, empLinkedSnap, empNestedSnap,
            saUserLower, saUserExact, uUserLower, uUserExact
        ] = await Promise.all([
            db.collection('users').where('email', '==', normalizedEmail).limit(1).get(),
            db.collection('staff_accounts').where('email', '==', normalizedEmail).limit(1).get(),
            db.collection('employees').where('email', '==', normalizedEmail).limit(1).get(),
            db.collection('employees').where('linkedGoogleEmail', '==', normalizedEmail).limit(1).get(),
            db.collection('employees').where('profileData.personalDetails.email', '==', normalizedEmail).limit(1).get(),
            db.collection('staff_accounts').where('usernameLower', '==', lowerUsername).limit(1).get(),
            db.collection('staff_accounts').where('username', 'in', [cleanUsername, lowerUsername]).limit(1).get(),
            db.collection('users').where('usernameLower', '==', lowerUsername).limit(1).get(),
            db.collection('users').where('username', 'in', [cleanUsername, lowerUsername]).limit(1).get(),
        ]);

        if (!userSnap.empty || !staffSnapCurrent.empty || !empSnap.empty || !empLinkedSnap.empty || !empNestedSnap.empty) {
            throw new functions.https.HttpsError('already-exists', 'Email is already registered as Admin, Staff, or Employee.');
        }

        if (!saUserLower.empty || !saUserExact.empty || !uUserLower.empty || !uUserExact.empty) {
            throw new functions.https.HttpsError('already-exists', `Username "${cleanUsername}" is already taken.`);
        }

        // M-05: Verify roleId exists before creating Firebase Auth account
        const roleCheckSnap = await db.collection('roles').doc(String(roleId).trim()).get();
        if (!roleCheckSnap.exists) {
            throw new functions.https.HttpsError('invalid-argument', `Role "${roleId}" does not exist.`);
        }

        const createAuthPayload = {
            email: normalizedEmail,
            password: password,
            displayName: name,
        };

        let userRecord;
        try {
            userRecord = await admin.auth().createUser(createAuthPayload);
        } catch (createErr) {
            if (createErr.code !== 'auth/email-already-exists') throw createErr;
            await resolveExistingAuthEmailConflict(db, normalizedEmail);
            userRecord = await admin.auth().createUser(createAuthPayload);
        }

        const cleanSites = Array.isArray(request.data?.sitesManaged)
            ? Array.from(new Set(request.data.sitesManaged.filter(Boolean).map(String)))
            : [];
        const staffData = {
            id: userRecord.uid,
            type: 'Admin', // #505: Consistent staff schema field
            username: cleanUsername,
            usernameLower: lowerUsername,
            email: normalizedEmail,
            name: name,
            ...(cleanPhone ? { phoneNumber: cleanPhone } : {}),
            roleId: roleId,
            sitesManaged: cleanSites,
            isDisabled: false,
            mustChangePassword: true,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
        };

        let updatedSitesResult = null;
        try {
            // CRIT-03: Write staff_accounts doc and sync settings/sites supervisor links atomically server-side
            const sitesRef = db.collection('settings').doc('sites');
            await db.runTransaction(async (tx) => {
                const sitesSnap = cleanSites.length > 0 ? await tx.get(sitesRef) : null;
                tx.set(db.collection('staff_accounts').doc(userRecord.uid), staffData);
                if (sitesSnap && sitesSnap.exists) {
                    const currentSites = Array.isArray(sitesSnap.data()?.sites) ? sitesSnap.data().sites : [];
                    const assignedSet = new Set(cleanSites);
                    let modified = false;
                    const updatedSites = currentSites.map((s) => {
                        if (!s || !s.id) return s;
                        const isAssigned = assignedSet.has(s.id);
                        if (!isAssigned) return s;
                        const sSupervisorIds = Array.isArray(s.supervisorIds) ? [...s.supervisorIds] : (s.supervisorId ? [s.supervisorId] : []);
                        let currentSupervisorId = s.supervisorId || '';
                        let siteChanged = false;
                        if (!sSupervisorIds.includes(userRecord.uid)) {
                            sSupervisorIds.push(userRecord.uid);
                            siteChanged = true;
                        }
                        if (!currentSupervisorId) {
                            currentSupervisorId = userRecord.uid;
                            siteChanged = true;
                        }
                        if (siteChanged) {
                            modified = true;
                            return { ...s, supervisorId: currentSupervisorId, supervisorIds: Array.from(new Set(sSupervisorIds)) };
                        }
                        return s;
                    });
                    if (modified) {
                        tx.update(sitesRef, { sites: updatedSites });
                        updatedSitesResult = updatedSites;
                    }
                }
            });
            if (updatedSitesResult) {
                invalidateServerCache('doc:settings/sites');
            }
        } catch (fsErr) {
            // M-05: Roll back newly created Auth account so no orphan login remains
            await admin.auth().deleteUser(userRecord.uid).catch(() => { });
            throw fsErr;
        }

        return {
            success: true,
            uid: userRecord.uid,
            email: normalizedEmail,
            ...(updatedSitesResult ? { updatedSites: updatedSitesResult } : {}),
            message: `User ${name} created successfully`
        };
    } catch (error) {
        console.error('Error creating user:', error);
        if (error instanceof functions.https.HttpsError || error.code === 'already-exists') throw error;
        if (error.code === 'auth/email-already-exists') {
            throw new functions.https.HttpsError('already-exists', 'Email already exists in Authentication system');
        }
        throw new functions.https.HttpsError('internal', error.message || 'Internal server error');
    }
});

// Delete a staff user
exports.deleteStaffUser = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    // #503: Use authoritative resolveStaffAuthz (checks disabled roles, deletedAt, and active status)
    const db = admin.firestore();
    const callerAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {});
    if (!callerAuthz.isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only active SuperAdmins can delete Staff accounts.');
    }

    const { uid } = request.data || {};

    if (!uid || typeof uid !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(uid)) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing or invalid required uid field');
    }

    if (uid === request.auth.uid) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot delete your own account.');
    }

    try {
        let targetDoc = await db.collection('staff_accounts').doc(uid).get();
        if (!targetDoc.exists) {
            targetDoc = await db.collection('users').doc(uid).get();
        }
        if (targetDoc.exists) {
            const targetData = targetDoc.data() || {};
            const targetIsSuperAdmin =
                SUPER_ADMIN_ROLE_IDS.has(targetData.roleId) ||
                (Array.isArray(targetData.roles) && targetData.roles.some(r => SUPER_ADMIN_ROLE_IDS.has(r)));
            if (targetIsSuperAdmin) {
                throw new functions.https.HttpsError('permission-denied', 'Cannot delete other SuperAdmin accounts.');
            }
        }

        await admin.auth().revokeRefreshTokens(uid).catch(() => { });
        try {
            await admin.auth().deleteUser(uid);
        } catch (authErr) {
            // Non-fatal if user is not in Auth (e.g. already deleted or created with custom ID)
            if (authErr.code !== 'auth/user-not-found') {
                console.warn(`[deleteStaffUser] Warning deleting auth user ${uid}:`, authErr.message);
            }
        }

        await assertPortalWritable(db, true);
        await db.collection('staff_accounts').doc(uid).delete().catch(() => { });
        await db.collection('users').doc(uid).delete().catch(() => { });
        return { success: true, message: 'User deleted successfully' };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('Error deleting user:', error);
        throw new functions.https.HttpsError('internal', error.message || 'Internal server error');
    }
});

// Toggle staff user status (isDisabled status synced to Firebase Auth)
exports.setStaffUserStatus = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    const db = admin.firestore();
    const callerAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {});
    if (!callerAuthz.isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmins can manage staff status.');
    }

    const { uid, isDisabled, siteAction, clearOverrides, targetSitesForSync, cleanSiteLinks, removeProfileDocs } = request.data || {};
    if (!uid || isDisabled === undefined) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields: uid or isDisabled');
    }

    // Prevent self-modification and cross-SuperAdmin tampering (UDF-AUD-239)
    if (uid === request.auth.uid) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot modify your own account status.');
    }
    const [targetStaffSnap, targetUserSnap] = await Promise.all([
        db.collection('staff_accounts').doc(uid).get(),
        db.collection('users').doc(uid).get()
    ]);
    const targetDoc = targetStaffSnap.exists ? targetStaffSnap.data() : (targetUserSnap.exists ? targetUserSnap.data() : null);
    if (targetDoc && SUPER_ADMIN_ROLE_IDS.has(targetDoc.roleId)) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot modify another SuperAdmin account status.');
    }

    // M-06: Refuse creating phantom staff_accounts stub documents for nonexistent UIDs
    if (!targetStaffSnap.exists && !targetUserSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Staff account "${uid}" not found.`);
    }

    await assertPortalWritable(db, callerAuthz.isSuperAdmin);

    try {
        // 1. Update Firebase Auth status
        await admin.auth().updateUser(uid, { disabled: Boolean(isDisabled) });
        if (isDisabled) {
            // Revoke active refresh tokens immediately (UDF-AUD-179)
            await admin.auth().revokeRefreshTokens(uid).catch(() => { });
        }

        // 2. CRIT-03: Update/delete staff docs and sync settings/sites supervisor links atomically server-side
        let updatedSitesResult = null;
        const shouldSyncSites = siteAction === 'clear-sites' || cleanSiteLinks === true || (!Boolean(isDisabled) && Array.isArray(targetSitesForSync));
        const sitesRef = db.collection('settings').doc('sites');
        await db.runTransaction(async (tx) => {
            const sitesSnap = shouldSyncSites ? await tx.get(sitesRef) : null;

            if (removeProfileDocs === true) {
                if (targetStaffSnap.exists) tx.delete(db.collection('staff_accounts').doc(uid));
                if (targetUserSnap.exists) tx.delete(db.collection('users').doc(uid));
            } else {
                const statusUpdates = {
                    isDisabled: Boolean(isDisabled),
                    claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                    ...(siteAction === 'clear-sites' ? { sitesManaged: [] } : {}),
                    ...(siteAction === 'clear-sites' && clearOverrides ? { permissionOverrides: {} } : {})
                };
                if (targetStaffSnap.exists) {
                    tx.update(db.collection('staff_accounts').doc(uid), statusUpdates);
                }
                if (targetUserSnap.exists) {
                    tx.update(db.collection('users').doc(uid), {
                        isDisabled: Boolean(isDisabled),
                        claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            }

            if (sitesSnap && sitesSnap.exists) {
                const currentSites = Array.isArray(sitesSnap.data()?.sites) ? sitesSnap.data().sites : [];
                const targetSet = (siteAction === 'clear-sites' || cleanSiteLinks === true)
                    ? new Set()
                    : new Set((Array.isArray(targetSitesForSync) ? targetSitesForSync : []).filter(Boolean).map(String));
                let modified = false;
                const updatedSites = currentSites.map((s) => {
                    if (!s || !s.id) return s;
                    const shouldBeAssigned = targetSet.has(s.id);
                    const prevList = Array.isArray(s.supervisorIds) ? s.supervisorIds : (s.supervisorId ? [s.supervisorId] : []);
                    const nextList = shouldBeAssigned
                        ? Array.from(new Set([...prevList, uid]))
                        : prevList.filter(id => id !== uid);
                    const prevSup = s.supervisorId || '';
                    const nextSup = shouldBeAssigned
                        ? (prevSup || uid)
                        : (prevSup === uid ? (nextList[0] || '') : prevSup);
                    if (nextSup !== prevSup || JSON.stringify(nextList) !== JSON.stringify(prevList)) {
                        modified = true;
                        return { ...s, supervisorId: nextSup, supervisorIds: nextList };
                    }
                    return s;
                });
                if (modified) {
                    tx.update(sitesRef, { sites: updatedSites });
                    updatedSitesResult = updatedSites;
                }
            }
        });
        if (updatedSitesResult) {
            invalidateServerCache('doc:settings/sites');
        }

        return {
            success: true,
            ...(updatedSitesResult ? { updatedSites: updatedSitesResult } : {}),
            message: removeProfileDocs === true
                ? 'User disabled and profile documents removed'
                : `User status set to ${isDisabled ? 'Disabled' : 'Enabled'} successfully`
        };
    } catch (error) {
        console.error('Error toggling staff user status:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', error.message || 'Internal server error');
    }
});

// Reset staff user password directly
exports.resetStaffUserPassword = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    const db = admin.firestore();
    const callerAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {});
    if (!callerAuthz.isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmins can reset staff passwords.');
    }

    const { uid, password } = request.data || {};
    if (!uid || !password) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields: uid or password');
    }

    // Enforce password complexity (UDF-AUD-400)
    assertValidStaffPassword(password);

    // Prevent self-modification and cross-SuperAdmin tampering (UDF-AUD-239)
    if (uid === request.auth.uid) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot reset your own SuperAdmin password via this endpoint.');
    }
    const [targetStaffSnap, targetUserSnap] = await Promise.all([
        db.collection('staff_accounts').doc(uid).get(),
        db.collection('users').doc(uid).get()
    ]);
    const targetDoc = targetStaffSnap.exists ? targetStaffSnap.data() : (targetUserSnap.exists ? targetUserSnap.data() : null);
    if (targetDoc && SUPER_ADMIN_ROLE_IDS.has(targetDoc.roleId)) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot reset another SuperAdmin account password.');
    }

    await assertPortalWritable(db, callerAuthz.isSuperAdmin);

    try {
        // Update Firebase Auth password and revoke refresh tokens
        await admin.auth().updateUser(uid, { password });
        await admin.auth().revokeRefreshTokens(uid).catch(() => { });

        const resetBatch = db.batch();
        const resetFlags = {
            mustChangePassword: true,
            passwordResetAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        if (targetStaffSnap.exists) resetBatch.update(targetStaffSnap.ref, resetFlags);
        if (targetUserSnap.exists) resetBatch.update(targetUserSnap.ref, resetFlags);
        await resetBatch.commit();

        return { success: true, message: 'Password updated successfully' };
    } catch (error) {
        console.error('Error resetting staff user password:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', error.message || 'Internal server error');
    }
});

// Staff user completes mandatory first-login / post-reset password change (UDF-AUD-400)
exports.completeOwnStaffPasswordChange = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const db = admin.firestore();
    const callerAuthz = await resolveStaffAuthz(db, uid, token);
    if (!callerAuthz.isActiveStaff && !callerAuthz.isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Active staff account required.');
    }
    await assertPortalWritable(db, callerAuthz.isSuperAdmin);

    const authTimeSec = Number(token.auth_time || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authTimeSec || (nowSec - authTimeSec) > 300) {
        throw new functions.https.HttpsError(
            'failed-precondition',
            'Recent re-authentication is required before updating your password.'
        );
    }

    const { newPassword } = request.data || {};
    assertValidStaffPassword(newPassword);

    try {
        await admin.auth().updateUser(uid, { password: newPassword });
        await admin.auth().revokeRefreshTokens(uid);

        const [saSnap, uSnap] = await Promise.all([
            db.collection('staff_accounts').doc(uid).get(),
            db.collection('users').doc(uid).get(),
        ]);

        const batch = db.batch();
        const clearFlags = {
            mustChangePassword: false,
            passwordChangedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        if (saSnap.exists) batch.update(saSnap.ref, clearFlags);
        if (uSnap.exists) batch.update(uSnap.ref, clearFlags);

        const auditRef = db.collection('audit_logs').doc();
        batch.set(auditRef, {
            action: 'PASSWORD_CHANGE',
            actionType: 'UPDATE',
            category: 'AUTH',
            module: 'AUTH',
            targetModule: 'AUTH',
            targetId: uid,
            actorId: uid,
            actorEmail: callerAuthz.email || token.email || 'Staff',
            actorName: callerAuthz.name || 'Staff',
            details: `Staff user ${callerAuthz.name || callerAuthz.email || uid} completed mandatory password change.`,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
        });

        await batch.commit();
        return { success: true };
    } catch (error) {
        console.error('Error completing staff password change:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', error.message || 'Failed to update password');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// EMPLOYEE AUTH FUNCTIONS
// ─────────────────────────────────────────────────────────────────────────────

// Per-instance burst guard (0 Firestore cost) to close parallel async password-check windows
const _activeAuthBursts = new Map();

// Read-only lock check: returns whether key is locked & whether a Firestore attempt doc exists
async function getAttemptLockStatus(db, key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const attemptsSnap = await db.collection('_auth_attempts').doc(safeKey).get();
    const data = attemptsSnap.exists ? (attemptsSnap.data() || {}) : null;
    const isLocked = Boolean(data && data.lockedUntil && data.lockedUntil > Date.now());
    return {
        isLocked,
        hasRecord: attemptsSnap.exists
    };
}

// Transactional helper: get and increment failed attempt counter atomically (UDF-AUD-240)
async function checkAndIncrementFailedAttempts(db, key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const attemptsRef = db.collection('_auth_attempts').doc(safeKey);
    const now = Date.now();
    const LOCK_DURATION_MS = 60 * 60 * 1000; // 1 hour
    const MAX_ATTEMPTS = 3;

    return db.runTransaction(async (tx) => {
        const attemptsDoc = await tx.get(attemptsRef);
        if (attemptsDoc.exists) {
            const data = attemptsDoc.data() || {};
            if (data.lockedUntil && data.lockedUntil > now) {
                return true; // Still locked
            }
            const expired = Boolean(data.lockedUntil && data.lockedUntil <= now);
            const newCount = expired ? 1 : (data.count || 0) + 1;
            if (newCount >= MAX_ATTEMPTS) {
                tx.set(attemptsRef, { count: newCount, lockedUntil: now + LOCK_DURATION_MS });
            } else {
                tx.set(attemptsRef, { count: newCount, lockedUntil: null });
            }
        } else {
            tx.set(attemptsRef, { count: 1, lockedUntil: null });
        }
        return false;
    });
}

async function clearFailedAttempts(db, key) {
    const safeKey = String(key || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
    await db.collection('_auth_attempts').doc(safeKey).delete().catch(() => { });
}

// Transactional daily rate limiter for Claim Profile: max 3 attempts per 24h; locks after 3 failures (UDF-AUD-240 / UDF-AUD-17)
async function checkClaimDailyAttempts(db, employeeId) {
    const safeId = String(employeeId || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
    const attemptsRef = db.collection('_auth_attempts').doc(`claim_${safeId}`);
    const now = Date.now();
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const MAX_DAILY_ATTEMPTS = 3;

    return db.runTransaction(async (tx) => {
        const snap = await tx.get(attemptsRef);
        if (snap.exists) {
            const data = snap.data() || {};
            if (data.firstAttemptAt && (now - data.firstAttemptAt > ONE_DAY_MS)) {
                tx.set(attemptsRef, { count: 1, firstAttemptAt: now, lockedUntil: null });
                return false;
            }
            if (data.lockedUntil && data.lockedUntil > now) {
                return true;
            }
            const newCount = (data.count || 0) + 1;
            const lockedUntil = newCount >= MAX_DAILY_ATTEMPTS ? (data.firstAttemptAt || now) + ONE_DAY_MS : null;
            tx.set(attemptsRef, { count: newCount, firstAttemptAt: data.firstAttemptAt || now, lockedUntil });
            return newCount > MAX_DAILY_ATTEMPTS;
        } else {
            tx.set(attemptsRef, { count: 1, firstAttemptAt: now, lockedUntil: null });
            return false;
        }
    });
}

async function clearClaimDailyAttempts(db, employeeId) {
    try {
        await db.collection('_auth_attempts').doc(`claim_${employeeId}`).delete();
    } catch (e) { }
}

// ─────────────────────────────────────────────────────────────────────────────
// EMPLOYEE GOOGLE LOGIN — SSO to Custom Token Exchange
// Exchanges a valid Google ID Token for an Employee Custom Token.
// Protects strict Firestore rules by standardizing request.auth.uid to Employee ID.
// ─────────────────────────────────────────────────────────────────────────────

exports.employeeGoogleLogin = secureOnCall(async (request) => {
    const { idToken } = request.data || {};
    if (!idToken) throw new functions.https.HttpsError('invalid-argument', 'Missing Google idToken');

    const db = admin.firestore();

    try {
        // Verify Google identity securely on backend (#510: enforce google.com provider + verified email)
        const ticket = await admin.auth().verifyIdToken(idToken, true);
        if (ticket.firebase?.sign_in_provider !== 'google.com') {
            throw new functions.https.HttpsError('permission-denied', 'A valid Google sign-in token is required.');
        }
        const googleUid = ticket.uid;
        const email = ticket.email;

        if (!email) {
            throw new functions.https.HttpsError('invalid-argument', 'Google token missing email');
        }

        if (ticket.email_verified !== true) {
            throw new functions.https.HttpsError('unauthenticated', 'Google email is not verified.');
        }

        const normalizedEmail = email.toLowerCase().trim();

        console.log(`[GOOGLE LOGIN] Attempt for: ${normalizedEmail}`);

        let employeeDoc = null;
        let submissionDoc = null;

        // 1. Try finding by Google UID in employees (BUG-A56-03: Active employees are primary)
        let empSnap = await db.collection('employees')
            .where('linkedUid', '==', googleUid)
            .limit(1).get();
        if (empSnap.empty) {
            empSnap = await db.collection('employees')
                .where('googleUid', '==', googleUid)
                .limit(1).get();
        }
        if (empSnap.empty) {
            empSnap = await db.collection('employees')
                .where('uid', '==', googleUid)
                .limit(1).get();
        }
        if (empSnap.empty) {
            empSnap = await db.collection('employees')
                .where('linkedGoogleEmail', '==', normalizedEmail)
                .limit(1).get();
        }
        if (!empSnap.empty) {
            employeeDoc = empSnap.docs[0];
        }

        // 2. Fallback: Try finding by Google UID in onboarding_submissions
        let subSnap = await db.collection('onboarding_submissions')
            .where('linkedUid', '==', googleUid)
            .limit(1).get();
        if (subSnap.empty) {
            subSnap = await db.collection('onboarding_submissions')
                .where('googleUid', '==', googleUid)
                .limit(1).get();
        }
        if (subSnap.empty) {
            subSnap = await db.collection('onboarding_submissions')
                .where('uid', '==', googleUid)
                .limit(1).get();
        }
        if (subSnap.empty) {
            subSnap = await db.collection('onboarding_submissions')
                .where('linkedGoogleEmail', '==', normalizedEmail)
                .limit(1).get();
        }
        if (!subSnap.empty) {
            submissionDoc = subSnap.docs[0];
        }

        // Cross-reference documents if one is missing
        if (submissionDoc && !employeeDoc) {
            const empId = submissionDoc.data().employeeId;
            const portalId = submissionDoc.id;
            if (empId) {
                let crossEmp = await db.collection('employees').doc(portalId).get();
                if (!crossEmp.exists) {
                    const crossSnap = await db.collection('employees').where('employeeId', '==', empId).limit(1).get();
                    if (!crossSnap.empty) {
                        crossEmp = crossSnap.docs[0];
                    }
                }
                if (crossEmp.exists) {
                    employeeDoc = crossEmp;
                }
            }
        } else if (employeeDoc && !submissionDoc) {
            const empId = employeeDoc.data().employeeId;
            const portalId = employeeDoc.data().portalId || employeeDoc.id;
            let crossSub = await db.collection('onboarding_submissions').doc(portalId).get();
            if (!crossSub.exists && empId) {
                const crossSnap = await db.collection('onboarding_submissions').where('employeeId', '==', empId).limit(1).get();
                if (!crossSnap.empty) {
                    crossSub = crossSnap.docs[0];
                }
            }
            if (crossSub.exists) {
                submissionDoc = crossSub;
            }
        }

        if (!employeeDoc && !submissionDoc) {
            console.warn(`[GOOGLE LOGIN] Employee not found for Google UID: ${googleUid} Email: ${email}`);
            throw new functions.https.HttpsError('not-found', 'No employee record linked to this Google account.');
        }

        // SECURITY: Block inactive, relieved, or blocked employees from Google SSO login
        const empData = employeeDoc ? employeeDoc.data() : null;
        const subData = submissionDoc ? submissionDoc.data() : null;

        const isRecordBlocked = (d) => {
            if (!d) return false;
            const st = String(d.status || '').toLowerCase().trim();
            return (
                d.isActive === false ||
                d.isDisabled === true ||
                d.isRelieved === true ||
                d.isBlocked === true ||
                st === 'relieved' ||
                st === 'terminated' ||
                st === 'rejected' ||
                !!d.deletedAt
            );
        };
        const isInactive = isRecordBlocked(empData) || isRecordBlocked(subData);

        if (isInactive) {
            console.warn(`[GOOGLE LOGIN] Blocked login for inactive/relieved employee (UID: ${googleUid}, Email: ${email})`);
            throw new functions.https.HttpsError('permission-denied', 'This account is disabled or inactive. Relieved employees cannot log in.');
        }

        const portalId = (submissionDoc ? submissionDoc.id : null) || (employeeDoc ? (employeeDoc.data().portalId || employeeDoc.id) : null);
        if (!portalId) {
            throw new functions.https.HttpsError('internal', 'Could not resolve Portal ID for the employee.');
        }

        // H-14: Refuse silently overwriting a mismatched already-linked Google UID (Admin must unlink first)
        const existingLinkedUids = [
            submissionDoc?.data()?.linkedUid,
            submissionDoc?.data()?.googleUid,
            employeeDoc?.data()?.linkedUid,
            employeeDoc?.data()?.googleUid
        ].filter(u => typeof u === 'string' && u.trim() !== '' && u.trim() !== 'none');
        if (existingLinkedUids.some(u => u.trim() !== googleUid)) {
            throw new functions.https.HttpsError(
                'permission-denied',
                'This employee profile is already linked to a different Google account. Please ask an Admin to click "Unlink Google" first.'
            );
        }

        // Auto-link both documents without overwriting the core employee auth UID
        if (submissionDoc) {
            const data = submissionDoc.data();
            const updates = {};
            if (data.linkedUid !== googleUid) updates.linkedUid = googleUid;
            if (data.googleUid !== googleUid) updates.googleUid = googleUid;
            if (data.linkedGoogleEmail !== normalizedEmail) updates.linkedGoogleEmail = normalizedEmail;
            // Preserve portalId as uid so it matches customToken auth.currentUser.uid
            if (!data.uid || data.uid === 'none') updates.uid = portalId;

            if (Object.keys(updates).length > 0) {
                await submissionDoc.ref.update(updates);
                console.log(`[GOOGLE LOGIN] Linked Google UID ${googleUid} to onboarding_submissions/${submissionDoc.id}`);
            }
        }
        if (employeeDoc) {
            const data = employeeDoc.data();
            const updates = {};
            if (data.linkedUid !== googleUid) updates.linkedUid = googleUid;
            if (data.googleUid !== googleUid) updates.googleUid = googleUid;
            if (data.linkedGoogleEmail !== normalizedEmail) updates.linkedGoogleEmail = normalizedEmail;
            // Preserve portalId as uid so it matches customToken auth.currentUser.uid
            if (!data.uid || data.uid === 'none') updates.uid = portalId;

            if (Object.keys(updates).length > 0) {
                await employeeDoc.ref.update(updates);
                console.log(`[GOOGLE LOGIN] Linked Google UID ${googleUid} to employees/${employeeDoc.id}`);
            }
        }

        // Generate Custom Token using the *exact* Portal ID (global ID) with full employee claims
        const customEmpId = (employeeDoc && employeeDoc.data().employeeId) || (submissionDoc && submissionDoc.data().employeeId) || portalId;
        const customToken = await admin.auth().createCustomToken(portalId, {
            portal: 'employee',
            portalType: 'employee',
            portalId: portalId,
            employeeId: customEmpId,
            role: 'employee',
            authProvider: 'google'
        });

        // Clear fails (M-15: clear both portalId and employeeId lockout keys)
        await clearFailedAttempts(db, `login_${portalId}`);
        if (customEmpId && customEmpId !== portalId) {
            await clearFailedAttempts(db, `login_${customEmpId}`);
        }

        return { success: true, token: customToken };
    } catch (error) {
        console.error('Error in employeeGoogleLogin:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('unauthenticated', 'Invalid Google token');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// EMPLOYEE LOGIN — Custom Token Authentication
// Replaces anonymous auth with a stable, persistent Firebase session.
// ─────────────────────────────────────────────────────────────────────────────

exports.employeeLogin = secureOnCall(async (request) => {
    let { employeeId, password } = request.data || {};

    // Normalize Employee ID to uppercase for case-insensitive lookup
    if (typeof employeeId === 'string') {
        employeeId = employeeId.trim().toUpperCase();
    } else {
        employeeId = '';
    }

    // #511: Enforce password type and 72-byte UTF-8 bcrypt cap
    if (!employeeId || typeof password !== 'string' || !password || Buffer.byteLength(password, 'utf8') > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'Valid Employee ID and password (max 72 bytes) are required.');
    }

    const db = admin.firestore();
    const cleanIp = resolveClientIp(request);
    const ipRl = await checkDistributedRateLimit(db, `emp_login_ip_${cleanIp}`, 30, 60 * 1000);
    if (!ipRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many login attempts from this network. Please wait a minute.');
    }

    const safeTextEqual = (a, b) => {
        if (typeof a !== 'string' || typeof b !== 'string') return false;
        const cryptoMod = require('crypto');
        const hashA = cryptoMod.createHash('sha256').update(a).digest();
        const hashB = cryptoMod.createHash('sha256').update(b).digest();
        return cryptoMod.timingSafeEqual(hashA, hashB);
    };
    const isBlockedEmpRecord = (d) => {
        if (!d) return false;
        const st = String(d.status || '').toLowerCase().trim();
        return d.isActive === false || d.isDisabled === true || d.isRelieved === true || d.isBlocked === true || st === 'relieved' || st === 'terminated' || st === 'rejected' || !!d.deletedAt;
    };

    console.log(`[LOGIN] Attempt for ID: "${employeeId}" (Normalized: "${employeeId.trim().toUpperCase()}")`);

    // Prevent parallel brute-force race within the same warm instance at 0 Firestore cost
    const loginKey = `login_${employeeId}`;
    const currentBurst = (_activeAuthBursts.get(loginKey) || 0) + 1;
    if (currentBurst > 3) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many concurrent login attempts. Please wait a moment.');
    }
    _activeAuthBursts.set(loginKey, currentBurst);

    let matchedDoc = null;
    let matchedData = null;
    let matchedCollection = null;
    let lockStatus = { isLocked: false, hasRecord: false };

    try {
        // SECURITY & COST: Read lock status without writing; only write strikes on actual failures
        lockStatus = await getAttemptLockStatus(db, loginKey);
        if (lockStatus.isLocked) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }

        // 1. Check employees collection (BUG-A56-03: Active Master Employee Directory is primary)
        const empSnap = await db.collection('employees')
            .where('employeeId', '==', employeeId)
            .limit(1)
            .get();

        if (!empSnap.empty) {
            const emp = empSnap.docs[0];
            const empData = emp.data();
            let isMatch = false;

            if (empData.passwordHash) {
                isMatch = await verifyPassword(password, empData.passwordHash);
            } else if (empData.mockPassword) {
                isMatch = safeTextEqual(String(empData.mockPassword), password);
            }

            if (isMatch) {
                if (isBlockedEmpRecord(empData)) {
                    console.warn(`[LOGIN] Blocked login for disabled/inactive/relieved employee ${employeeId}`);
                    throw new functions.https.HttpsError('permission-denied', 'This account is disabled or inactive. Disabled employees cannot log in.');
                }
                matchedDoc = emp;
                matchedData = empData;
                matchedCollection = 'employees';
                console.log(`[LOGIN] Match found in employees collection for ${employeeId}`);
            } else {
                console.log(`[LOGIN] User found in employees collection for ${employeeId} but password mismatch`);
            }
        }

        // 2. Fallback: Check onboarding_submissions ONLY when no employees doc exists for this employeeId (M-14)
        if (!matchedDoc && empSnap.empty) {
            const subSnap = await db.collection('onboarding_submissions')
                .where('employeeId', '==', employeeId)
                .where('status', '==', 'Approved')
                .limit(1)
                .get();

            if (!subSnap.empty) {
                const sub = subSnap.docs[0];
                const subData = sub.data();
                let isMatch = false;

                if (subData.passwordHash) {
                    isMatch = await verifyPassword(password, subData.passwordHash);
                } else if (subData.mockPassword) {
                    isMatch = safeTextEqual(String(subData.mockPassword), password);
                }

                if (isMatch) {
                    // SECURITY: Verify the employee is active, not disabled, not relieved, not terminated, and not blocked
                    let isInactive = isBlockedEmpRecord(subData);
                    if (!isInactive) {
                        // Cross-check employees collection by portalId (sub.id) or employeeId
                        let empCheck = await db.collection('employees').doc(sub.id).get();
                        if (!empCheck.exists) {
                            const empSnapCheck = await db.collection('employees').where('employeeId', '==', employeeId).limit(1).get();
                            if (!empSnapCheck.empty) empCheck = empSnapCheck.docs[0];
                        }
                        if (empCheck.exists && isBlockedEmpRecord(empCheck.data())) {
                            isInactive = true;
                        }
                    }

                    if (isInactive) {
                        console.warn(`[LOGIN] Blocked login for disabled/inactive/relieved employee ${employeeId}`);
                        throw new functions.https.HttpsError('permission-denied', 'This account is disabled or inactive. Disabled employees cannot log in.');
                    }

                    matchedDoc = sub;
                    matchedData = subData;
                    matchedCollection = 'onboarding_submissions';
                    console.log(`[LOGIN] Match found in onboarding_submissions for ${employeeId}`);
                } else {
                    console.log(`[LOGIN] User found in onboarding_submissions for ${employeeId} but password mismatch`);
                }
            }
        }

        if (!matchedDoc) {
            const lockedNow = await checkAndIncrementFailedAttempts(db, loginKey);
            if (lockedNow) {
                throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
            }
            console.warn(`[LOGIN] No match for ${employeeId} in any collection or wrong password`);
            throw new functions.https.HttpsError('not-found', 'Invalid Employee ID or Password.');
        }

        // SUCCESS: Clear failed-attempt counter ONLY if a prior strike doc actually existed
        if (lockStatus.hasRecord) {
            await clearFailedAttempts(db, loginKey);
        }
    } finally {
        const remaining = (_activeAuthBursts.get(loginKey) || 1) - 1;
        if (remaining <= 0) _activeAuthBursts.delete(loginKey);
        else _activeAuthBursts.set(loginKey, remaining);
    }

    // 4. Generate Custom Token
    let customToken;
    const customTokenUid = matchedDoc.id; // SECURITY: Must use the Firestore Document ID as UID to preserve history/references!

    try {
        // Generate a stable UID matching the Firestore Document ID
        customToken = await admin.auth().createCustomToken(customTokenUid, {
            portal: 'employee',
            portalType: 'employee',
            portalId: customTokenUid,
            employeeId: employeeId,
            role: 'employee'
        });

        // Link the stable UID ONLY when missing or changed (skip no-op rewrites on repeat daily logins)
        if (matchedData.uid !== customTokenUid) {
            const uidUpdate = { uid: customTokenUid };
            if (matchedData.uid && !matchedData.linkedUid) {
                uidUpdate.linkedUid = matchedData.uid;
            }
            await matchedDoc.ref.update(uidUpdate);
        }

        // Upgrade legacy password to bcrypt if needed
        const isSha256 = matchedData.passwordHash && matchedData.passwordHash.length === 64 && !matchedData.passwordHash.startsWith('$2');
        if ((matchedData.mockPassword && !matchedData.passwordHash) || isSha256) {
            const hashed = await hashPassword(password);
            const updatePayload = {
                passwordHash: hashed,
                isDefaultPassword: matchedData.isDefaultPassword || false
            };
            if (matchedData.mockPassword) {
                updatePayload.mockPassword = admin.firestore.FieldValue.delete();
            }
            await matchedDoc.ref.update(updatePayload);
        }

        // Return token + employee data for the client
        return {
            success: true,
            token: customToken,
            employee: {
                id: matchedDoc.id,
                employeeId: matchedData.employeeId,
                applicantName: matchedData.applicantName || matchedData.name || '',
                isDefaultPassword: matchedData.isDefaultPassword || false,
                authProvider: matchedData.authProvider || 'manual',
                linkedGoogleEmail: matchedData.linkedGoogleEmail || null,
                status: matchedData.status || 'Approved',
                collection: matchedCollection
            }
        };
    } catch (error) {
        console.error('Error creating custom token full error:', JSON.stringify(error, null, 2));

        // Detect IAM permission errors (signBlob)
        if (error.code === 'auth/insufficient-permission' ||
            (error.message && error.message.includes('signBlob'))) {
            throw new functions.https.HttpsError(
                'permission-denied',
                `SERVER_SETUP_REQUIRED: The Cloud Function service account lacks the "Service Account Token Creator" role. Technical detail: ${error.message}`
            );
        }

        throw new functions.https.HttpsError('internal', 'Authentication failed. Please try again.');
    }
});

const verifyEmployeeIdentityForReset = async (db, rawEmployeeId, verificationDetails) => {
    const trimmedId = String(rawEmployeeId || '').trim().toUpperCase();
    const { name, mobile, aadhar, dob } = verificationDetails || {};
    if (!trimmedId || !name || !mobile || !aadhar || !dob) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing verification details.');
    }

    const resetKey = `reset_${trimmedId}`;
    const lockStatus = await getAttemptLockStatus(db, resetKey);
    if (lockStatus.isLocked) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
    }

    let empSnapshot = await db.collection('employees').where('employeeId', '==', trimmedId).limit(1).get();
    let empDoc = !empSnapshot.empty ? empSnapshot.docs[0] : null;

    if (!empDoc) {
        empSnapshot = await db.collection('onboarding_submissions').where('employeeId', '==', trimmedId).limit(1).get();
        empDoc = !empSnapshot.empty ? empSnapshot.docs[0] : null;
    }

    if (!empDoc) {
        const lockedNow = await checkAndIncrementFailedAttempts(db, resetKey);
        if (lockedNow) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }
        console.warn(`[RESET] No record found for ${trimmedId}`);
        throw new functions.https.HttpsError('permission-denied', 'Verification failed: invalid credentials or ID');
    }

    const empRef = empDoc.ref;
    const empData = empDoc.data();
    const statusLower = String(empData.status || '').toLowerCase().trim();
    const isInactiveOrRelieved = empData.isActive === false || empData.isDisabled === true || empData.isRelieved === true || empData.isBlocked === true || statusLower === 'relieved' || statusLower === 'terminated' || statusLower === 'rejected' || !!empData.deletedAt;

    const profileData = empData.profileData || empData.formData || {};
    const storedData = empData.data || empData.formData || {};

    const NAME_FIELD = '7debf274-baee-4bac-a137-4b4b46719874';
    const MOBILE_FIELD = 'eb3617dc-9f1d-475d-a2db-005b6bc2500c';
    const DOB_FIELD = '6e570a01-14e0-4e18-b112-97ddc51d0778';
    const AADHAR_FIELD = '18855ee9-0d66-41d6-988b-128b776a8c5b';

    const normStr = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const normDigits = (s) => String(s || '').replace(/\D/g, '');
    const normDate = (s) => {
        if (!s) return '';
        const clean = String(s).trim().replace(/[\/\.]/g, '-');
        const parts = clean.split('-');
        if (parts.length === 3) {
            if (parts[0].length === 4) {
                return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
            } else if (parts[2].length === 4) {
                return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
            }
        }
        return clean;
    };

    const inputName = normStr(name);
    const inputMobile = normDigits(mobile).slice(-10);
    const inputAadhar = normDigits(aadhar);
    const inputDob = normDate(dob);

    const candidateNames = [
        empData.applicantName, empData.name, empData.fullName,
        profileData[NAME_FIELD], storedData[NAME_FIELD],
        profileData['name'], profileData['applicantName'], profileData['fullName'],
        storedData['name'], storedData['applicantName'], storedData['fullName']
    ];

    const candidateMobiles = [
        empData.mobile, empData.phoneNumber, empData.phone, empData.contactNumber,
        profileData[MOBILE_FIELD], storedData[MOBILE_FIELD],
        profileData.personalDetails?.phoneNumber, profileData.personalDetails?.mobile,
        storedData.personalDetails?.phoneNumber, storedData.personalDetails?.mobile,
        profileData['mobile'], profileData['phoneNumber'], profileData['phone'], profileData['Contact Number'],
        storedData['mobile'], storedData['phoneNumber'], storedData['phone'], storedData['Contact Number']
    ];

    const candidateAadhars = [
        empData.aadhar, empData.aadhaar, empData.aadharNumber, empData.aadhaarNumber,
        profileData[AADHAR_FIELD], storedData[AADHAR_FIELD],
        profileData.personalDetails?.aadharNumber, profileData.personalDetails?.aadhaarNumber,
        storedData.personalDetails?.aadharNumber, storedData.personalDetails?.aadhaarNumber,
        profileData['aadhar'], profileData['aadhaar'], profileData['aadharNumber'], profileData['aadhaarNumber'], profileData['Aadhar Card No'],
        storedData['aadhar'], storedData['aadhaar'], storedData['aadharNumber'], storedData['aadhaarNumber'], storedData['Aadhar Card No']
    ];

    const candidateDobs = [
        empData.dob, empData.dateOfBirth,
        profileData[DOB_FIELD], storedData[DOB_FIELD],
        profileData.personalDetails?.dob, profileData.personalDetails?.dateOfBirth,
        storedData.personalDetails?.dob, storedData.personalDetails?.dateOfBirth,
        profileData['dob'], profileData['dateOfBirth'], profileData['Date of Birth'],
        storedData['dob'], storedData['dateOfBirth'], storedData['Date of Birth']
    ];

    // Require full 12-digit Aadhaar and exact normalized match on explicit fields (UDF-AUD-52, UDF-AUD-223)
    const matchName = candidateNames.some(c => c && normStr(c) === inputName);
    const matchMobile = inputMobile.length >= 10 && candidateMobiles.some(c => c && normDigits(c).slice(-10) === inputMobile);
    const matchAadhar = inputAadhar.length === 12 && candidateAadhars.some(c => c && normDigits(c) === inputAadhar);
    const matchDob = inputDob.length >= 8 && candidateDobs.some(c => c && normDate(c) === inputDob);

    // #532: Check inactive/relieved status AFTER PII verification with a generic error to avoid status enumeration oracle
    if (!matchName || !matchMobile || !matchDob || !matchAadhar || isInactiveOrRelieved) {
        const lockedNow = await checkAndIncrementFailedAttempts(db, resetKey);
        if (lockedNow) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }
        console.warn(`[RESET] Verification rejected for ${trimmedId}. Name: ${matchName}, Mobile: ${matchMobile}, DOB: ${matchDob}, Aadhar: ${matchAadhar}, Inactive: ${isInactiveOrRelieved}`);
        throw new functions.https.HttpsError('permission-denied', 'Verification failed: invalid credentials or ID');
    }

    return { trimmedId, empRef, empData, hasAttemptRecord: lockStatus.hasRecord };
};

// 1a. Pre-verify employee identity during Step 2 of Forgot Password flow (UDF-AUD-52)
exports.verifyEmployeeResetDetails = secureOnCall(async (request) => {
    const db = admin.firestore();
    const cleanIp = resolveClientIp(request);
    const rl = await checkDistributedRateLimit(db, `forgot_verify_${cleanIp}`, 10, 60 * 1000);
    if (!rl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many verification attempts. Please wait a minute.');
    }

    const { employeeId, verificationDetails } = request.data || {};
    await verifyEmployeeIdentityForReset(db, employeeId, verificationDetails);
    return { verified: true };
});

// 1. Verify and Reset Password (Forgot Password flow)
exports.verifyAndResetEmployeePassword = secureOnCall(async (request) => {
    let { employeeId, verificationDetails, newPassword } = request.data || {};
    if (typeof employeeId === 'string') {
        employeeId = employeeId.trim().toUpperCase();
    } else {
        employeeId = '';
    }

    if (!employeeId || !verificationDetails || !newPassword) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6 || Buffer.byteLength(newPassword, 'utf8') > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'New password must be between 6 and 72 bytes.');
    }

    try {
        const db = admin.firestore();
        // #532: Apply strict per-IP rate limit on final password reset step as well
        const cleanIp = resolveClientIp(request);
        const ipRl = await checkDistributedRateLimit(db, `forgot_reset_ip_${cleanIp}`, 10, 60 * 1000);
        if (!ipRl.allowed) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many reset attempts. Please wait a minute.');
        }
        await assertPortalWritable(db, false);
        console.log(`[RESET] Attempt for ID: "${employeeId}"`);

        const { trimmedId, empRef, empData, hasAttemptRecord } = await verifyEmployeeIdentityForReset(db, employeeId, verificationDetails);

        // SUCCESS: Clear rate limit counter ONLY if a failure strike doc existed
        if (hasAttemptRecord) {
            await clearFailedAttempts(db, `reset_${trimmedId}`);
        }
        const passwordHash = await hashPassword(newPassword);
        const updatePayload = {
            passwordHash: passwordHash,
            mockPassword: admin.firestore.FieldValue.delete(), // Remove plain-text password
            isDefaultPassword: false
        };

        const batch = db.batch();
        batch.update(empRef, updatePayload);

        // Update all related onboarding_submissions documents to prevent dual-collection desynchronization
        const subSnaps = await db.collection('onboarding_submissions')
            .where('employeeId', '==', trimmedId).get();
        subSnaps.docs.forEach(d => batch.update(d.ref, updatePayload));

        if (empRef.id) {
            const subDirectSnap = await db.collection('onboarding_submissions').doc(empRef.id).get();
            if (subDirectSnap.exists) {
                batch.update(subDirectSnap.ref, updatePayload);
            }
        }
        await batch.commit();
        const authUid = empData.linkedUid || empData.uid || (empRef.id && empRef.id.length > 20 ? empRef.id : null);
        if (authUid) {
            await admin.auth().revokeRefreshTokens(authUid).catch(() => { });
        }

        return { success: true, message: 'Password reset successfully' };

    } catch (error) {
        console.error('Error resetting password:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// 2. Change Password (Authenticated flow)
exports.changeEmployeePassword = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    let { employeeId, currentPassword, newPassword } = request.data || {};

    // Normalize Employee ID to uppercase for case-insensitive lookup
    if (employeeId) {
        employeeId = employeeId.trim().toUpperCase();
    }

    if (!employeeId || !currentPassword || !newPassword) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'New password must be between 8 and 72 bytes.');
    }

    try {
        const db = admin.firestore();

        // Check both collections
        let docRef = null;
        let empData = null;

        // BUG-A56-03: Check master employees collection first
        const empSnap = await db.collection('employees')
            .where('employeeId', '==', employeeId).limit(1).get();
        if (!empSnap.empty) {
            docRef = empSnap.docs[0].ref;
            empData = empSnap.docs[0].data();
        } else {
            const subSnap = await db.collection('onboarding_submissions')
                .where('employeeId', '==', employeeId).limit(1).get();
            if (!subSnap.empty) {
                docRef = subSnap.docs[0].ref;
                empData = subSnap.docs[0].data();
            }
        }

        if (!empData) {
            throw new functions.https.HttpsError('not-found', 'Employee not found');
        }

        const empStatusLower = String(empData.status || '').toLowerCase().trim();
        if (
            empData.isDisabled === true ||
            empData.isActive === false ||
            empData.isRelieved === true ||
            empStatusLower === 'relieved' ||
            empStatusLower === 'terminated'
        ) {
            throw new functions.https.HttpsError('permission-denied', 'Account is disabled or relieved. Password change rejected.');
        }

        await assertPortalWritable(db, false);

        // SECURITY: Verify caller owns this employee profile with verified email check (UDF-AUD-324)
        const callerUid = request.auth.uid;
        const emailVerified = request.auth.token?.email_verified === true;
        const callerEmail = (emailVerified && request.auth.token?.email) ? request.auth.token.email.toLowerCase().trim() : '';
        const isOwner = empData.uid === callerUid ||
            empData.linkedUid === callerUid ||
            empData.googleUid === callerUid ||
            empData.portalId === callerUid ||
            empData.employeeId === callerUid ||
            docRef.id === callerUid ||
            (callerEmail && empData.linkedGoogleEmail && empData.linkedGoogleEmail.toLowerCase().trim() === callerEmail);
        if (!isOwner) {
            throw new functions.https.HttpsError('permission-denied', 'You do not have permission to change this password.');
        }

        const attemptKey = `pwchange_${callerUid}_${employeeId}`;
        const existingAttemptSnap = await db.collection('_auth_attempts').doc(attemptKey).get();
        if (existingAttemptSnap.exists && existingAttemptSnap.data()?.lockedUntil > Date.now()) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }

        // SECURITY: Use bcrypt verify. Also handle legacy SHA-256 hashes.
        let isVerified = false;
        if (empData.passwordHash) {
            isVerified = await verifyPassword(currentPassword, empData.passwordHash);
        }

        if (!isVerified) {
            const lockedNow = await checkAndIncrementFailedAttempts(db, attemptKey);
            if (lockedNow) {
                throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
            }
            throw new functions.https.HttpsError('permission-denied', 'Incorrect current password');
        }
        if (existingAttemptSnap.exists) {
            await clearFailedAttempts(db, attemptKey);
        }

        // Hash new password with bcrypt and remove legacy plain-text password
        const newHash = await hashPassword(newPassword);
        const updatePayload = {
            passwordHash: newHash,
            mockPassword: admin.firestore.FieldValue.delete(),
            isDefaultPassword: false
        };

        const batch = db.batch();
        batch.update(docRef, updatePayload);

        // Update all matching documents across both collections to prevent desync
        const [allSubs, allEmps] = await Promise.all([
            db.collection('onboarding_submissions').where('employeeId', '==', employeeId).get(),
            db.collection('employees').where('employeeId', '==', employeeId).get()
        ]);
        allSubs.docs.forEach(d => batch.update(d.ref, updatePayload));
        allEmps.docs.forEach(d => batch.update(d.ref, updatePayload));
        await batch.commit();

        const authUid = empData.linkedUid || empData.uid || (docRef.id && docRef.id.length > 20 ? docRef.id : null) || callerUid;
        if (authUid) {
            await admin.auth().revokeRefreshTokens(authUid).catch(() => { });
        }

        return { success: true };
    } catch (error) {
        console.error('Error changing password:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// 3. Link Google Account — requires authenticated owner + verified Google idToken + no existing conflicting link (UDF-AUD-03 / UDF-AUD-195)
exports.linkEmployeeGoogleAccount = secureOnCall(async (request) => {
    if (!request.auth || request.auth.token?.firebase?.sign_in_provider === 'anonymous' || request.auth.token?.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated with your employee session to link Google.');
    }

    let { employeeId, currentPassword, idToken } = request.data || {};
    if (employeeId) {
        employeeId = String(employeeId).trim().toUpperCase();
    }

    if (!idToken) {
        throw new functions.https.HttpsError('unauthenticated', 'Google authentication idToken is required.');
    }

    let googleUid = '';
    let email = '';
    try {
        // #531: Enforce checkRevoked: true and google.com sign_in_provider
        const decodedToken = await admin.auth().verifyIdToken(idToken, true);
        if (decodedToken.firebase?.sign_in_provider !== 'google.com') {
            throw new functions.https.HttpsError('permission-denied', 'A valid Google sign-in token is required.');
        }
        if (decodedToken.email_verified !== true || !decodedToken.email) {
            throw new functions.https.HttpsError('permission-denied', 'Google account email must be verified.');
        }
        googleUid = decodedToken.uid;
        email = decodedToken.email;
    } catch (tokErr) {
        if (tokErr instanceof functions.https.HttpsError) throw tokErr;
        console.error('Failed to verify Google ID token:', tokErr);
        throw new functions.https.HttpsError('unauthenticated', 'Invalid Google authentication token');
    }

    if (!employeeId || !currentPassword || !googleUid || !email) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }

    try {
        const db = admin.firestore();
        await assertPortalWritable(db, false);
        const callerUid = request.auth.uid;
        const normalizedGoogleEmail = email.toLowerCase().trim();
        const rateKey = `emp_auth_${employeeId}`;

        const preAttempt = await db.collection('_auth_attempts').doc(rateKey).get();
        if (preAttempt.exists && preAttempt.data()?.lockedUntil > Date.now()) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }

        // Resolve target employee and verify caller ownership FIRST (UDF-AUD-195)
        let targetDoc = null;
        let collectionName = null;
        const empSnap = await db.collection('employees').where('employeeId', '==', employeeId).limit(1).get();
        if (!empSnap.empty) {
            targetDoc = empSnap.docs[0];
            collectionName = 'employees';
        } else {
            const subSnap = await db.collection('onboarding_submissions').where('employeeId', '==', employeeId).limit(1).get();
            if (!subSnap.empty) {
                targetDoc = subSnap.docs[0];
                collectionName = 'onboarding_submissions';
            }
        }

        if (!targetDoc) {
            throw new functions.https.HttpsError('not-found', 'Employee not found');
        }

        const targetData = targetDoc.data() || {};
        const docId = targetDoc.id;
        const statusLower = String(targetData.status || '').toLowerCase().trim();
        if (targetData.isDisabled === true || targetData.isActive === false || targetData.isRelieved === true || targetData.isBlocked === true || statusLower === 'relieved' || statusLower === 'terminated' || statusLower === 'rejected' || !!targetData.deletedAt) {
            throw new functions.https.HttpsError('permission-denied', 'Account is disabled or relieved.');
        }

        const isCallerOwner = targetData.uid === callerUid ||
            targetData.linkedUid === callerUid ||
            targetData.googleUid === callerUid ||
            targetData.portalId === callerUid ||
            targetData.employeeId === callerUid ||
            docId === callerUid ||
            request.auth.token?.employeeId === employeeId ||
            request.auth.token?.portalId === employeeId;
        if (!isCallerOwner) {
            throw new functions.https.HttpsError('permission-denied', 'You can only link a Google account to your own verified profile.');
        }

        // Prevent overwriting an already-linked different Google account (UDF-AUD-195)
        const existingLinkedEmail = String(targetData.linkedGoogleEmail || '').toLowerCase().trim();
        const existingLinkedUid = (targetData.linkedUid && targetData.linkedUid !== 'none') ? String(targetData.linkedUid) : '';
        const existingGoogleUid = targetData.googleUid ? String(targetData.googleUid) : '';
        if (
            (existingLinkedEmail && existingLinkedEmail !== normalizedGoogleEmail) ||
            (existingLinkedUid && existingLinkedUid !== googleUid) ||
            (existingGoogleUid && existingGoogleUid !== googleUid)
        ) {
            throw new functions.https.HttpsError('failed-precondition', 'This profile is already linked to a different Google account. Please contact your administrator to unlink it first.');
        }

        // Verify password against shared lockout bucket
        let isVerified = false;
        if (targetData.passwordHash) {
            isVerified = await verifyPassword(currentPassword, targetData.passwordHash);
        }
        if (!isVerified) {
            const lockedNow = await checkAndIncrementFailedAttempts(db, rateKey);
            if (lockedNow) {
                throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
            }
            throw new functions.https.HttpsError('permission-denied', 'Incorrect password');
        }
        if (preAttempt.exists) {
            await clearFailedAttempts(db, rateKey);
        }

        // Enforce Global Uniqueness for the Google Account
        const staffDocs = await Promise.all([
            db.collection('users').doc(googleUid).get(),
            db.collection('staff_accounts').doc(googleUid).get(),
            db.collection('users').where('email', '==', normalizedGoogleEmail).get(),
            db.collection('staff_accounts').where('email', '==', normalizedGoogleEmail).get()
        ]);

        const isStaffConflict = staffDocs.some(docOrSnap => docOrSnap.docs ? !docOrSnap.empty : docOrSnap.exists);
        if (isStaffConflict) {
            throw new functions.https.HttpsError('already-exists', 'This Google account is already registered in our system. Please contact your administrator.');
        }

        const empChecks = await Promise.all([
            db.collection('employees').where('uid', '==', googleUid).get(),
            db.collection('employees').where('linkedUid', '==', googleUid).get(),
            db.collection('employees').where('googleUid', '==', googleUid).get(),
            db.collection('employees').where('linkedGoogleEmail', '==', normalizedGoogleEmail).get(),
            db.collection('onboarding_submissions').where('uid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('linkedUid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('googleUid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('linkedGoogleEmail', '==', normalizedGoogleEmail).get()
        ]);

        for (const snap of empChecks) {
            if (!snap.empty) {
                const isOnlySelf = snap.docs.every(doc => doc.data().employeeId === employeeId);
                if (!isOnlySelf) {
                    throw new functions.https.HttpsError('already-exists', 'This Google account is already registered in our system. Please contact your administrator.');
                }
            }
        }

        // Link Google UID across both collections (preserves primary uid and passwordHash)
        const linkPayload = {
            linkedUid: googleUid,
            googleUid: googleUid,
            authProvider: 'google',
            linkedGoogleEmail: normalizedGoogleEmail
        };

        const batch = db.batch();
        batch.update(db.collection(collectionName).doc(docId), linkPayload);

        const [allSubs, allEmps] = await Promise.all([
            db.collection('onboarding_submissions').where('employeeId', '==', employeeId).get(),
            db.collection('employees').where('employeeId', '==', employeeId).get()
        ]);
        allSubs.docs.forEach(d => batch.update(d.ref, linkPayload));
        allEmps.docs.forEach(d => batch.update(d.ref, linkPayload));
        await batch.commit();

        return { success: true, message: 'Google account linked successfully' };

    } catch (error) {
        console.error('Error linking Google account:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// 4. Verify Password (e.g. before showing Google popup) — requires authenticated owner + unified rate limit (UDF-AUD-193)
exports.verifyEmployeePassword = secureOnCall(async (request) => {
    if (!request.auth || request.auth.token?.firebase?.sign_in_provider === 'anonymous' || request.auth.token?.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('unauthenticated', 'Must be signed in to verify employee password.');
    }

    let { employeeId, password } = request.data || {};

    if (employeeId) {
        employeeId = String(employeeId).trim().toUpperCase();
    }

    if (!employeeId || !password) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }

    try {
        const db = admin.firestore();
        await assertPortalWritable(db, false);
        const callerUid = request.auth.uid;
        const rateKey = `emp_auth_${employeeId}`;

        const preSnap = await db.collection('_auth_attempts').doc(rateKey).get();
        if (preSnap.exists && preSnap.data()?.lockedUntil > Date.now()) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }

        let empData = null;
        let empDocId = null;

        const empSnap = await db.collection('employees')
            .where('employeeId', '==', employeeId).limit(1).get();
        if (!empSnap.empty) {
            empDocId = empSnap.docs[0].id;
            empData = empSnap.docs[0].data();
        } else {
            const subSnap = await db.collection('onboarding_submissions')
                .where('employeeId', '==', employeeId).limit(1).get();
            if (!subSnap.empty) {
                empDocId = subSnap.docs[0].id;
                empData = subSnap.docs[0].data();
            }
        }

        if (!empData) {
            throw new functions.https.HttpsError('not-found', 'Employee not found');
        }

        const isOwner = empData.uid === callerUid ||
            empData.linkedUid === callerUid ||
            empData.googleUid === callerUid ||
            empData.portalId === callerUid ||
            empData.employeeId === callerUid ||
            empDocId === callerUid ||
            request.auth.token?.employeeId === employeeId ||
            request.auth.token?.portalId === employeeId;
        if (!isOwner) {
            throw new functions.https.HttpsError('permission-denied', 'You can only verify your own account password.');
        }

        const statusLower = String(empData.status || '').toLowerCase().trim();
        if (empData.isDisabled === true || empData.isActive === false || empData.isRelieved === true || statusLower === 'relieved' || statusLower === 'terminated') {
            throw new functions.https.HttpsError('permission-denied', 'Account is disabled or relieved.');
        }

        let isVerified = false;
        if (empData.passwordHash) {
            isVerified = await verifyPassword(password, empData.passwordHash);
        }

        if (!isVerified) {
            const isLocked = await checkAndIncrementFailedAttempts(db, rateKey);
            if (isLocked) {
                throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
            }
            throw new functions.https.HttpsError('permission-denied', 'Incorrect password');
        }

        if (preSnap.exists) {
            await clearFailedAttempts(db, rateKey);
        }

        return { success: true };
    } catch (error) {
        console.error('Error verifying password:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// 5. Unlink Google Account (Admin-only per UDF-AUD-03 constraint, with live Firestore permission & site scoping — UDF-AUD-194)
exports.unlinkEmployeeGoogleAccount = secureOnCall(async (request) => {
    if (!request.auth || !request.auth.uid) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged into an administrator account to unlink Google.');
    }

    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    // #534: Explicitly verify active staff status
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    if (!authz.isSuperAdmin && !authz.permissions.includes('EMPLOYEES_MANAGE_SECURITY')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission EMPLOYEES_MANAGE_SECURITY to unlink an employee Google account.');
    }

    let { employeeId, currentPassword } = request.data || {};
    if (employeeId) employeeId = String(employeeId).trim().toUpperCase();

    if (!employeeId || typeof currentPassword !== 'string' || !currentPassword || Buffer.byteLength(currentPassword, 'utf8') > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing or invalid required fields');
    }

    try {
        // #534: Use a separate admin lockout bucket so employee self-link lockouts don't block admins (and vice versa)
        const rateKey = `admin_unlink_auth_${request.auth.uid}_${employeeId}`;
        const preSnap = await db.collection('_auth_attempts').doc(rateKey).get();
        if (preSnap.exists && preSnap.data()?.lockedUntil > Date.now()) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
        }

        let isVerified = false;
        let docRefs = [];
        let targetSiteIds = new Set();

        const empSnap = await db.collection('employees').where('employeeId', '==', employeeId).limit(1).get();
        if (!empSnap.empty) {
            docRefs.push(empSnap.docs[0].ref);
            const empData = empSnap.docs[0].data() || {};
            if (empData.currentSiteId) targetSiteIds.add(empData.currentSiteId);
            if (empData.siteId) targetSiteIds.add(empData.siteId);
            if (Array.isArray(empData.assignedSiteIds)) empData.assignedSiteIds.forEach(s => s && targetSiteIds.add(s));
            if (empData.passwordHash) {
                isVerified = await verifyPassword(currentPassword, empData.passwordHash);
            }
        }

        const subSnap = await db.collection('onboarding_submissions').where('employeeId', '==', employeeId).limit(1).get();
        if (!subSnap.empty) {
            docRefs.push(subSnap.docs[0].ref);
            const subData = subSnap.docs[0].data() || {};
            if (subData.siteId) targetSiteIds.add(subData.siteId);
            if (!isVerified && subData.passwordHash) {
                isVerified = await verifyPassword(currentPassword, subData.passwordHash);
            }
        }

        if (docRefs.length === 0) throw new functions.https.HttpsError('not-found', 'Employee not found');

        // #534: Drop cross-module SUBMISSIONS_VIEW_SCOPE_ALL
        assertStaffHasSiteAccess(
            authz,
            Array.from(targetSiteIds),
            ['EMPLOYEES_VIEW_SCOPE_ALL', 'MANAGE_ALL_SITES'],
            'You do not have site management authority for this employee.'
        );

        if (!isVerified) {
            const lockedNow = await checkAndIncrementFailedAttempts(db, rateKey);
            if (lockedNow) {
                throw new functions.https.HttpsError('resource-exhausted', 'Too many failed attempts. Try again in 1 hour.');
            }
            throw new functions.https.HttpsError('permission-denied', 'Incorrect password');
        }

        if (preSnap.exists) {
            await clearFailedAttempts(db, rateKey);
        }

        // #534: Only clear claims/revoke tokens on the unlinked Google UIDs (never blindly wipe primary portal UID claims)
        const googleUidsToClear = new Set();
        const primaryUids = new Set();
        const collectFrom = (d) => {
            if (!d) return;
            if (d.uid) primaryUids.add(d.uid);
            if (d.linkedUid && d.linkedUid !== 'none') googleUidsToClear.add(d.linkedUid);
            if (d.googleUid) googleUidsToClear.add(d.googleUid);
        };
        if (!empSnap.empty) collectFrom(empSnap.docs[0].data());
        if (!subSnap.empty) collectFrom(subSnap.docs[0].data());

        const updates = {
            linkedUid: 'none',
            googleUid: admin.firestore.FieldValue.delete(),
            authProvider: 'manual',
            linkedGoogleEmail: admin.firestore.FieldValue.delete()
        };

        await Promise.all(docRefs.map(ref => ref.update(updates)));
        for (const gUid of googleUidsToClear) {
            if (primaryUids.has(gUid)) {
                await admin.auth().revokeRefreshTokens(gUid).catch(() => { });
                continue;
            }
            const [saSnap, uSnap] = await Promise.all([
                db.collection('staff_accounts').doc(gUid).get(),
                db.collection('users').doc(gUid).get()
            ]);
            if (!saSnap.exists && !uSnap.exists) {
                await admin.auth().setCustomUserClaims(gUid, {}).catch(() => { });
                await admin.auth().revokeRefreshTokens(gUid).catch(() => { });
            }
        }

        return { success: true, message: 'Google account unlinked safely' };
    } catch (error) {
        console.error('Error unlinking Google account:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// 5b. Setup Initial Password (replaces client-side SHA-256 hashing)
// Called when employee sets their first password during account setup
exports.setupEmployeePassword = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }

    const { employeeId, newPassword } = request.data || {};
    if (!employeeId || typeof employeeId !== 'string' || !newPassword || typeof newPassword !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Missing or invalid required fields');
    }
    // #533 / L-57: Enforce 8..72 UTF-8 byte bcrypt bounds on new employee-chosen passwords
    if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
        throw new functions.https.HttpsError('invalid-argument', 'Password must be between 8 and 72 bytes.');
    }

    try {
        const db = admin.firestore();
        await assertPortalWritable(db, false);
        const callerUid = request.auth.uid;
        const rl = await checkDistributedRateLimit(db, `setup_pwd_${callerUid}`, 10, 60 * 1000);
        if (!rl.allowed) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many password setup attempts. Please wait a minute.');
        }

        // Find the employee record and verify ownership
        let docRef = null;
        let collectionName = null;

        const empSnap = await db.collection('employees').doc(callerUid).get();
        if (empSnap.exists) {
            docRef = empSnap.ref;
            collectionName = 'employees';
        }

        if (!docRef) {
            const subSnap = await db.collection('onboarding_submissions').doc(callerUid).get();
            if (subSnap.exists) {
                docRef = subSnap.ref;
                collectionName = 'onboarding_submissions';
            }
        }

        // Also check by employeeId field
        if (!docRef) {
            const cleanId = employeeId.trim().toUpperCase();
            const [empQuery, subQuery] = await Promise.all([
                db.collection('employees').where('employeeId', '==', cleanId).limit(5).get(),
                db.collection('onboarding_submissions').where('employeeId', '==', cleanId).limit(5).get()
            ]);

            const matchedEmp = empQuery.docs.find(d => {
                const data = d.data();
                return d.id === callerUid || data.uid === callerUid || data.linkedUid === callerUid || data.portalId === callerUid;
            });
            if (matchedEmp) {
                docRef = matchedEmp.ref;
                collectionName = 'employees';
            } else {
                const matchedSub = subQuery.docs.find(d => {
                    const data = d.data();
                    return d.id === callerUid || data.uid === callerUid || data.linkedUid === callerUid || data.portalId === callerUid;
                });
                if (matchedSub) {
                    docRef = matchedSub.ref;
                    collectionName = 'onboarding_submissions';
                }
            }
        }

        if (!docRef) {
            throw new functions.https.HttpsError('permission-denied', 'You can only set password for your own account');
        }

        const ownSnap = await docRef.get();
        const ownData = ownSnap.data() || {};
        // #533: Reject disabled, relieved, blocked, or deleted employee accounts
        const ownStatusLower = String(ownData.status || '').toLowerCase().trim();
        if (ownData.isActive === false || ownData.isDisabled === true || ownData.isRelieved === true || ownData.isBlocked === true || ownStatusLower === 'relieved' || ownStatusLower === 'terminated' || ownStatusLower === 'rejected' || !!ownData.deletedAt) {
            throw new functions.https.HttpsError('permission-denied', 'Account is disabled or inactive.');
        }
        const verifiedEmployeeId = String(ownData.employeeId || '').trim().toUpperCase();
        const inputId = employeeId.trim().toUpperCase();
        if (verifiedEmployeeId && verifiedEmployeeId !== inputId) {
            throw new functions.https.HttpsError('permission-denied', 'Employee ID does not match your verified account.');
        }
        if (!verifiedEmployeeId && docRef.id !== callerUid && ownData.portalId !== inputId) {
            throw new functions.https.HttpsError('permission-denied', 'Cannot set password: account verification incomplete.');
        }
        if (ownData.passwordHash && ownData.isDefaultPassword !== true) {
            throw new functions.https.HttpsError('failed-precondition', 'Password already configured. Use changeEmployeePassword instead.');
        }

        // Hash with bcrypt (secure, salted, slow)
        const passwordHash = await hashPassword(newPassword);
        const updatePayload = {
            passwordHash: passwordHash,
            mockPassword: admin.firestore.FieldValue.delete(),
            isDefaultPassword: false,
            authProvider: 'manual'
        };

        const batch = db.batch();
        batch.update(docRef, updatePayload);

        const cleanId = verifiedEmployeeId || inputId;
        const [allSubs, allEmps] = await Promise.all([
            db.collection('onboarding_submissions').where('employeeId', '==', cleanId).get(),
            db.collection('employees').where('employeeId', '==', cleanId).get()
        ]);
        allSubs.docs.forEach(d => {
            const data = d.data();
            if (d.id === callerUid || data.uid === callerUid || data.linkedUid === callerUid || data.portalId === callerUid || (verifiedEmployeeId && data.employeeId === verifiedEmployeeId)) {
                batch.update(d.ref, updatePayload);
            }
        });
        allEmps.docs.forEach(d => {
            const data = d.data();
            if (d.id === callerUid || data.uid === callerUid || data.linkedUid === callerUid || data.portalId === callerUid || (verifiedEmployeeId && data.employeeId === verifiedEmployeeId)) {
                batch.update(d.ref, updatePayload);
            }
        });
        await batch.commit();

        // #533: Revoke existing refresh tokens after password change
        const revokeSet = new Set([callerUid, ownData.uid, ownData.linkedUid].filter(v => v && v !== 'none' && String(v).length > 5));
        for (const rUid of revokeSet) {
            await admin.auth().revokeRefreshTokens(rUid).catch(() => { });
        }

        console.log(`[SETUP_PASSWORD] Password set for ${employeeId} in ${collectionName}`);
        return { success: true };
    } catch (error) {
        console.error('Error setting up password:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

exports.selfLinkGoogleAccount = secureOnCall(async (request) => {
    // #531: Block anonymous sessions
    if (!request.auth || request.auth.token?.firebase?.sign_in_provider === 'anonymous' || request.auth.token?.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated with your employee account.');
    }

    let targetGoogleUid = request.data.googleUid;
    let targetEmail = request.data.email;

    // Cryptographic verification of Google token signature + checkRevoked + google.com + verified email (#531)
    if (request.data && request.data.googleIdToken) {
        try {
            const decodedToken = await admin.auth().verifyIdToken(request.data.googleIdToken, true);
            if (decodedToken.firebase?.sign_in_provider !== 'google.com') {
                throw new functions.https.HttpsError('permission-denied', 'A valid Google sign-in token is required.');
            }
            if (decodedToken.email_verified !== true || !decodedToken.email) {
                throw new functions.https.HttpsError('permission-denied', 'Google account email must be verified.');
            }
            targetGoogleUid = decodedToken.uid;
            targetEmail = decodedToken.email;
        } catch (tokenErr) {
            if (tokenErr instanceof functions.https.HttpsError) throw tokenErr;
            console.error('[selfLinkGoogleAccount] Token verification failed:', tokenErr);
            throw new functions.https.HttpsError('unauthenticated', 'Invalid Google token signature.');
        }
    } else {
        throw new functions.https.HttpsError('unauthenticated', 'Google authentication token is required');
    }

    const { employeeId } = request.data || {};
    const googleUid = targetGoogleUid;
    const email = targetEmail;
    if (!employeeId || !googleUid || !email) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields');
    }

    try {
        const db = admin.firestore();
        await assertPortalWritable(db, false);
        const callerUid = request.auth.uid; // This is the Portal ID (their document key)

        // Find the employee record and verify ownership
        let docRef = null;
        let collectionName = null;

        // Try by document ID (callerUid)
        const empSnap = await db.collection('employees').doc(callerUid).get();
        if (empSnap.exists) {
            docRef = empSnap.ref;
            collectionName = 'employees';
        }

        if (!docRef) {
            const subSnap = await db.collection('onboarding_submissions').doc(callerUid).get();
            if (subSnap.exists) {
                docRef = subSnap.ref;
                collectionName = 'onboarding_submissions';
            }
        }

        // Also check by employeeId field matching callerUid
        if (!docRef) {
            const empQuery = await db.collection('employees')
                .where('employeeId', '==', employeeId.trim().toUpperCase())
                .where('uid', '==', callerUid)
                .limit(1).get();
            if (!empQuery.empty) {
                docRef = empQuery.docs[0].ref;
                collectionName = 'employees';
            }
        }

        if (!docRef) {
            const subQuery = await db.collection('onboarding_submissions')
                .where('employeeId', '==', employeeId.trim().toUpperCase())
                .where('uid', '==', callerUid)
                .limit(1).get();
            if (!subQuery.empty) {
                docRef = subQuery.docs[0].ref;
                collectionName = 'onboarding_submissions';
            }
        }

        if (!docRef) {
            throw new functions.https.HttpsError('permission-denied', 'You can only link Google account for your own account');
        }

        const ownSnap = await docRef.get();
        const ownData = ownSnap.data() || {};
        // #531: Block disabled, relieved, blocked, or deleted employees from self-linking Google
        const ownStatusLower = String(ownData.status || '').toLowerCase().trim();
        if (ownData.isActive === false || ownData.isDisabled === true || ownData.isRelieved === true || ownData.isBlocked === true || ownStatusLower === 'relieved' || ownStatusLower === 'terminated' || ownStatusLower === 'rejected' || !!ownData.deletedAt) {
            throw new functions.https.HttpsError('permission-denied', 'Account is disabled or inactive.');
        }
        const ownEmpId = String(ownData.employeeId || '').trim().toUpperCase();
        const cleanInputId = employeeId.trim().toUpperCase();
        if (!ownEmpId || ownEmpId !== cleanInputId) {
            throw new functions.https.HttpsError('permission-denied', 'Employee ID does not match your authenticated account.');
        }

        // Check Google account conflict (make sure this Google account isn't used by another user)
        const normalizedGoogleEmail = email.toLowerCase().trim();

        // #531: Prevent silently replacing an already-linked different Google account without password/admin unlink
        const existingLinkedEmail = String(ownData.linkedGoogleEmail || '').toLowerCase().trim();
        const existingLinkedUid = (ownData.linkedUid && ownData.linkedUid !== 'none') ? String(ownData.linkedUid) : '';
        const existingGoogleUid = ownData.googleUid ? String(ownData.googleUid) : '';
        if (
            (existingLinkedEmail && existingLinkedEmail !== normalizedGoogleEmail) ||
            (existingLinkedUid && existingLinkedUid !== googleUid) ||
            (existingGoogleUid && existingGoogleUid !== googleUid)
        ) {
            throw new functions.https.HttpsError('failed-precondition', 'This profile is already linked to a different Google account. Please contact your administrator to unlink it first.');
        }

        // #531: Check both staff_accounts AND users collections (by UID and email) for staff conflicts
        const staffConflictSnaps = await Promise.all([
            db.collection('users').doc(googleUid).get(),
            db.collection('staff_accounts').doc(googleUid).get(),
            db.collection('users').where('email', '==', normalizedGoogleEmail).limit(1).get(),
            db.collection('staff_accounts').where('email', '==', normalizedGoogleEmail).limit(1).get()
        ]);
        if (staffConflictSnaps.some(s => (s.docs ? !s.empty : s.exists))) {
            throw new functions.https.HttpsError('already-exists', 'This Google account is associated with a staff account and cannot be linked to an employee profile.');
        }

        const empChecks = await Promise.all([
            db.collection('employees').where('uid', '==', googleUid).get(),
            db.collection('employees').where('linkedUid', '==', googleUid).get(),
            db.collection('employees').where('googleUid', '==', googleUid).get(),
            db.collection('employees').where('linkedGoogleEmail', '==', normalizedGoogleEmail).get(),
            db.collection('onboarding_submissions').where('uid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('linkedUid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('googleUid', '==', googleUid).get(),
            db.collection('onboarding_submissions').where('linkedGoogleEmail', '==', normalizedGoogleEmail).get()
        ]);

        for (const snap of empChecks) {
            if (!snap.empty) {
                const isOnlySelf = snap.docs.every(doc =>
                    doc.id === callerUid ||
                    doc.data().employeeId === employeeId ||
                    doc.data().portalId === employeeId ||
                    doc.data().uid === callerUid ||
                    doc.data().linkedUid === callerUid
                );
                if (!isOnlySelf) {
                    throw new functions.https.HttpsError('already-exists', 'This Google account is already registered in our system. Please contact your administrator.');
                }
            }
        }

        // Link Google Account without wiping password or overwriting primary document uid
        const linkPayload = {
            linkedUid: googleUid,
            googleUid: googleUid,
            authProvider: 'google',
            linkedGoogleEmail: normalizedGoogleEmail,
            isDefaultPassword: false
        };

        const batch = db.batch();
        batch.update(docRef, linkPayload);

        const cleanId = ownEmpId;
        const [allSubs, allEmps] = await Promise.all([
            db.collection('onboarding_submissions').where('employeeId', '==', cleanId).get(),
            db.collection('employees').where('employeeId', '==', cleanId).get()
        ]);
        allSubs.docs.forEach(d => batch.update(d.ref, linkPayload));
        allEmps.docs.forEach(d => batch.update(d.ref, linkPayload));
        await batch.commit();

        console.log(`[SELF_LINK_GOOGLE] Google account linked for ${employeeId} in ${collectionName}`);
        return { success: true };
    } catch (error) {
        console.error('Error linking Google account:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// F1-C05: Shared email uniqueness checker across users, staff_accounts, employees, onboarding_submissions & Firebase Auth
async function assertEmailUniqueForEmployee(db, cleanEmail, ownDocIds = new Set(), ownEmpIds = new Set(), ownUids = new Set()) {
    const isOwnDoc = (docSnap) => {
        if (ownDocIds.has(docSnap.id)) return true;
        const d = docSnap.data() || {};
        if (d.employeeId && ownEmpIds.has(String(d.employeeId))) return true;
        if (d.portalId && ownDocIds.has(String(d.portalId))) return true;
        return false;
    };

    const [
        uSnap,
        stSnap,
        empEmailSnap,
        empGoogleSnap,
        subEmailSnap,
        subGoogleSnap
    ] = await Promise.all([
        db.collection('users').where('email', '==', cleanEmail).get(),
        db.collection('staff_accounts').where('email', '==', cleanEmail).get(),
        db.collection('employees').where('email', '==', cleanEmail).get(),
        db.collection('employees').where('linkedGoogleEmail', '==', cleanEmail).get(),
        db.collection('onboarding_submissions').where('email', '==', cleanEmail).get(),
        db.collection('onboarding_submissions').where('linkedGoogleEmail', '==', cleanEmail).get()
    ]);

    if (!uSnap.empty || !stSnap.empty) {
        throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already assigned to a staff/admin account.`);
    }

    for (const d of [...empEmailSnap.docs, ...empGoogleSnap.docs]) {
        const data = d.data() || {};
        if (data.deletedAt || data.isDeleted) continue;
        if (isOwnDoc(d)) continue;
        throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already linked to another employee (${data.employeeId || d.id}).`);
    }

    for (const d of [...subEmailSnap.docs, ...subGoogleSnap.docs]) {
        const data = d.data() || {};
        if (data.deletedAt || data.isDeleted || data.status === 'Rejected' || data.status === 'Deleted') continue;
        if (isOwnDoc(d)) continue;
        throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already linked to another onboarding submission (${d.id}).`);
    }

    try {
        const existingAuth = await admin.auth().getUserByEmail(cleanEmail);
        if (existingAuth && !ownUids.has(existingAuth.uid)) {
            const [authSaSnap, authUSnap] = await Promise.all([
                db.collection('staff_accounts').doc(existingAuth.uid).get(),
                db.collection('users').doc(existingAuth.uid).get()
            ]);
            if (authSaSnap.exists || authUSnap.exists) {
                throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already used by a staff/admin account.`);
            }
            const [authEmpByUid, authEmpByLinked] = await Promise.all([
                db.collection('employees').where('uid', '==', existingAuth.uid).get(),
                db.collection('employees').where('linkedUid', '==', existingAuth.uid).get()
            ]);
            for (const d of [...authEmpByUid.docs, ...authEmpByLinked.docs]) {
                const data = d.data() || {};
                if (data.deletedAt || data.isDeleted || isOwnDoc(d)) continue;
                throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already signed in to another employee (${data.employeeId || d.id}).`);
            }
        }
    } catch (authLookupErr) {
        if (authLookupErr instanceof functions.https.HttpsError) throw authLookupErr;
        if (authLookupErr?.code !== 'auth/user-not-found') {
            console.warn('[assertEmailUniqueForEmployee] Auth lookup warning:', authLookupErr?.message);
        }
    }
}

// 6. Admin Control Employee Auth (Permission-gated via EMPLOYEES_MANAGE_SECURITY; site-scoped for non-SuperAdmins — UDF-AUD-82)
exports.adminControlEmployeeAuth = secureOnCall(async (request) => {
    if (!request.auth) throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');

    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    // #512: Explicitly verify active staff status
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);
    if (!authz.isSuperAdmin && !authz.permissions.includes('EMPLOYEES_MANAGE_SECURITY')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission EMPLOYEES_MANAGE_SECURITY to manage employee credentials or auth providers.');
    }

    let { employeeId, action, payload } = request.data || {};
    if (employeeId) employeeId = String(employeeId).trim().toUpperCase();
    if (!employeeId || !action) throw new functions.https.HttpsError('invalid-argument', 'Missing employeeId or action');

    const writeSecurityAudit = async (detailsText) => {
        await db.collection('audit_logs').add({
            action: `AUTH_${String(action).toUpperCase()}`,
            actionType: 'SECURITY',
            category: 'SECURITY',
            targetModule: 'EMPLOYEES',
            targetId: employeeId,
            actorId: request.auth.uid,
            actorName: authz.name || 'SuperAdmin',
            actorEmail: authz.email || 'Admin',
            details: detailsText,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        }).catch(() => { });
    };

    try {
        let docRefs = [];
        const empSnap = await db.collection('employees').where('employeeId', '==', employeeId).limit(1).get();
        if (!empSnap.empty) docRefs.push(empSnap.docs[0].ref);

        const subSnap = await db.collection('onboarding_submissions').where('employeeId', '==', employeeId).limit(1).get();
        if (!subSnap.empty) docRefs.push(subSnap.docs[0].ref);

        if (docRefs.length === 0) throw new functions.https.HttpsError('not-found', 'Employee not found');

        const targetSiteIds = new Set();
        if (!empSnap.empty) collectRecordSiteIds(empSnap.docs[0].data()).forEach(s => targetSiteIds.add(s));
        if (!subSnap.empty) collectRecordSiteIds(subSnap.docs[0].data()).forEach(s => targetSiteIds.add(s));
        // #512: Drop cross-module SUBMISSIONS_VIEW_SCOPE_ALL
        assertStaffHasSiteAccess(
            authz,
            Array.from(targetSiteIds),
            ['EMPLOYEES_VIEW_SCOPE_ALL', 'MANAGE_ALL_SITES'],
            'You do not have site management authority to modify security settings for this employee.'
        );

        const isStaffAuthUid = async (candidateUid) => {
            if (!candidateUid || typeof candidateUid !== 'string') return false;
            const [stSnap, usSnap] = await Promise.all([
                db.collection('staff_accounts').doc(candidateUid).get(),
                db.collection('users').doc(candidateUid).get()
            ]);
            return stSnap.exists || usSnap.exists;
        };

        const collectAuthUids = () => {
            const uids = new Set();
            if (!empSnap.empty) {
                const d = empSnap.docs[0].data() || {};
                if (d.uid) uids.add(d.uid);
                if (d.linkedUid && d.linkedUid !== 'none') uids.add(d.linkedUid);
                if (d.googleUid) uids.add(d.googleUid);
            }
            if (!subSnap.empty) {
                const d = subSnap.docs[0].data() || {};
                if (d.uid) uids.add(d.uid);
                if (d.linkedUid && d.linkedUid !== 'none') uids.add(d.linkedUid);
                if (d.googleUid) uids.add(d.googleUid);
            }
            docRefs.forEach(ref => { if (ref.id && ref.id.length > 20) uids.add(ref.id); });
            return uids;
        };

        if (action === 'reset_password') {
            const { newPassword } = payload || {};
            if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6 || Buffer.byteLength(newPassword, 'utf8') > 72) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid new password (must be 6–72 bytes).');
            }
            const hashed = await hashPassword(newPassword);
            const updates = {
                passwordHash: hashed,
                mockPassword: admin.firestore.FieldValue.delete(), // Plaintext password permanently removed
                isDefaultPassword: true, // Forces employee to change password on next login
                authProvider: 'manual'
            };
            await Promise.all(docRefs.map(ref => ref.update(updates)));
            const prevUids = collectAuthUids();
            for (const oldUid of prevUids) {
                if (await isStaffAuthUid(oldUid)) continue;
                await admin.auth().revokeRefreshTokens(oldUid).catch(() => { });
            }
            await writeSecurityAudit(`Reset password and switched authProvider to manual for employee ${employeeId}.`);
            return { success: true };
        }
        else if (action === 'unlink_google') {
            const prevUids = collectAuthUids();
            const updates = {
                uid: admin.firestore.FieldValue.delete(),
                linkedUid: 'none',
                googleUid: admin.firestore.FieldValue.delete(),
                authProvider: 'manual',
                linkedGoogleEmail: admin.firestore.FieldValue.delete()
            };
            await Promise.all(docRefs.map(ref => ref.update(updates)));
            let revokedCount = 0;
            for (const oldUid of prevUids) {
                // C-04: Never wipe custom claims or revoke tokens for shared Staff/Admin UIDs
                if (await isStaffAuthUid(oldUid)) continue;
                await admin.auth().setCustomUserClaims(oldUid, {}).catch(() => { });
                await admin.auth().revokeRefreshTokens(oldUid).catch(() => { });
                revokedCount++;
            }
            await writeSecurityAudit(`Unlinked Google account and revoked ${revokedCount} session UID(s) for employee ${employeeId}.`);
            return { success: true };
        }
        else if (action === 'link_google_email') {
            const { googleEmail } = payload || {};
            const cleanEmail = String(googleEmail || '').toLowerCase().trim();
            if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
                throw new functions.https.HttpsError('invalid-argument', 'A valid email address is required.');
            }
            const prevUids = collectAuthUids();
            const ownDocIds = new Set(docRefs.map(r => r.id));
            const ownEmpIds = new Set([employeeId]);
            if (!empSnap.empty && empSnap.docs[0].data()?.employeeId) ownEmpIds.add(String(empSnap.docs[0].data().employeeId));
            if (!subSnap.empty && subSnap.docs[0].data()?.employeeId) ownEmpIds.add(String(subSnap.docs[0].data().employeeId));
            await assertEmailUniqueForEmployee(db, cleanEmail, ownDocIds, ownEmpIds, prevUids);
            const updates = {
                linkedGoogleEmail: cleanEmail,
                linkedUid: 'none',
                googleUid: admin.firestore.FieldValue.delete(),
                authProvider: 'google'
            };
            await Promise.all(docRefs.map(ref => ref.update(updates)));
            for (const oldUid of prevUids) {
                if (await isStaffAuthUid(oldUid)) continue;
                await admin.auth().setCustomUserClaims(oldUid, {}).catch(() => { });
                await admin.auth().revokeRefreshTokens(oldUid).catch(() => { });
            }
            await writeSecurityAudit(`Pre-authorized Google login email ${cleanEmail} and revoked prior sessions for employee ${employeeId}.`);
            return { success: true };
        }
        else if (action === 'set_auth_provider') {
            const { provider } = payload || {};
            if (provider !== 'manual' && provider !== 'google') throw new functions.https.HttpsError('invalid-argument', 'Invalid provider');
            await Promise.all(docRefs.map(ref => ref.update({ authProvider: provider })));
            await writeSecurityAudit(`Changed authProvider to ${provider} for employee ${employeeId}.`);
            return { success: true };
        }
        else if (action === 'update_email') {
            const { email } = payload || {};
            const cleanEmail = String(email || '').toLowerCase().trim();
            if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
                throw new functions.https.HttpsError('invalid-argument', 'A valid email address is required.');
            }
            const prevUids = collectAuthUids();
            const ownDocIds = new Set(docRefs.map(r => r.id));
            const ownEmpIds = new Set([employeeId]);
            if (!empSnap.empty && empSnap.docs[0].data()?.employeeId) ownEmpIds.add(String(empSnap.docs[0].data().employeeId));
            if (!subSnap.empty && subSnap.docs[0].data()?.employeeId) ownEmpIds.add(String(subSnap.docs[0].data().employeeId));
            await assertEmailUniqueForEmployee(db, cleanEmail, ownDocIds, ownEmpIds, prevUids);
            const updates = {
                email: cleanEmail,
                linkedGoogleEmail: cleanEmail,
                linkedUid: 'none',
                googleUid: admin.firestore.FieldValue.delete(),
                authProvider: 'manual'
            };
            await Promise.all(docRefs.map(ref => ref.update(updates)));
            for (const oldUid of prevUids) {
                // C-04: Never wipe custom claims or revoke tokens for shared Staff/Admin UIDs
                if (await isStaffAuthUid(oldUid)) continue;
                await admin.auth().setCustomUserClaims(oldUid, {}).catch(() => { });
                await admin.auth().revokeRefreshTokens(oldUid).catch(() => { });
            }
            await writeSecurityAudit(`Updated login email to ${cleanEmail}, cleared stale Google UID bindings, and revoked refresh tokens for employee ${employeeId}.`);
            return { success: true };
        }
        else if (action === 'reset_to_default') {
            // Read the employee data to generate default password or use admin custom password
            const empData = empSnap.empty ? null : empSnap.docs[0].data();
            const subData = subSnap.empty ? null : subSnap.docs[0].data();
            const sourceData = empData || subData;

            if (!sourceData) throw new functions.https.HttpsError('not-found', 'Cannot read employee data');

            let tempPassword = (payload && payload.newPassword) ? String(payload.newPassword) : '';
            if (tempPassword) {
                const pwBytes = Buffer.byteLength(tempPassword, 'utf8');
                if (pwBytes < 6 || pwBytes > 72) {
                    throw new functions.https.HttpsError('invalid-argument', 'Custom password must be between 6 and 72 bytes.');
                }
            }
            if (!tempPassword) {
                // Get name: applicantName or from formData
                const fullName = sourceData.applicantName || sourceData.name || 'user';
                const firstName = fullName.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '');

                // Get DOB year: search in data object for Form Builder UUID 6e570a01-14e0-4e18-b112-97ddc51d0778 or any date-of-birth field
                let year = '123';
                const dataObj = { ...(sourceData.data || {}), ...(sourceData.formData || {}), ...(sourceData.profileData || {}) };
                const directDob = dataObj['6e570a01-14e0-4e18-b112-97ddc51d0778'] || sourceData.dob || sourceData.dateOfBirth;
                if (typeof directDob === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(directDob)) {
                    year = directDob.split('-')[0];
                } else {
                    for (const [key, val] of Object.entries(dataObj)) {
                        if (typeof val === 'string' && val.match(/^\d{4}-\d{2}-\d{2}$/)) {
                            const keyLower = key.toLowerCase();
                            if (keyLower.includes('birth') || keyLower.includes('dob')) {
                                year = val.split('-')[0];
                                break;
                            }
                        }
                    }
                }
                if (year === '123') {
                    for (const [key, val] of Object.entries(dataObj)) {
                        if (typeof val === 'string' && val.match(/^\d{4}-\d{2}-\d{2}$/)) {
                            const y = parseInt(val.split('-')[0]);
                            if (y > 1950 && y < 2010) {
                                year = val.split('-')[0];
                                break;
                            }
                        }
                    }
                }
                const phoneOrAadhaar = sourceData.phoneNumber || sourceData.contactNumber || sourceData.aadhaarNumber || sourceData.aadharNumber ||
                    dataObj['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] || dataObj['18855ee9-0d66-41d6-988b-128b776a8c5b'] || '';
                const cleanSuffix = (phoneOrAadhaar || '').replace(/\D/g, '').slice(-4);
                tempPassword = `${firstName}${year}${cleanSuffix ? '@' + cleanSuffix : ''}`;
            }

            const hashed = await hashPassword(tempPassword);
            const updates = {
                passwordHash: hashed,
                mockPassword: admin.firestore.FieldValue.delete(), // Plaintext password is NEVER saved in database
                isDefaultPassword: true, // Forces employee to change password on next login
                authProvider: 'manual'
            };
            await Promise.all(docRefs.map(ref => ref.update(updates)));
            const prevUids = collectAuthUids();
            for (const oldUid of prevUids) {
                if (await isStaffAuthUid(oldUid)) continue;
                await admin.auth().revokeRefreshTokens(oldUid).catch(() => { });
            }
            await writeSecurityAudit(`Reset password to system default for employee ${employeeId} and revoked active tokens.`);
            return { success: true, generatedPassword: tempPassword };
        }
        else {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid action');
        }
    } catch (error) {
        console.error('Error in adminControlEmployeeAuth:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Internal server error');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// SECURE FILE STORAGE & RETRIEVAL
// ─────────────────────────────────────────────────────────────────────────────

// Generate a 15-minute temporary signed URL for a given Firebase Storage path
exports.getSecureDocumentURL = secureOnCall(async (request) => {
    // SECURITY: Must be authenticated
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to access secure documents.');
    }

    const { storagePath } = request.data || {};
    if (!storagePath || typeof storagePath !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Missing storagePath parameter.');
    }
    const cleanStoragePath = storagePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanStoragePath || cleanStoragePath.includes('..') || cleanStoragePath.includes('\0')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid storage path.');
    }

    try {
        const db = admin.firestore();
        const uid = request.auth.uid;
        const token = request.auth.token || {};
        const verifiedEmail = (token.email_verified === true && token.email) ? token.email.toLowerCase().trim() : '';
        const isAnonymousCaller = !!(token && (token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous'));

        const authz = isAnonymousCaller
            ? { isActiveStaff: false, isSuperAdmin: false, isBgvVendor: false, permissions: [], sitesManaged: [] }
            : await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
        const isAdminOrStaff = authz.isActiveStaff;
        // #509: Do not treat MANAGE_SITES as global bypass over all employee/submission documents
        const isSuperAdminCaller = authz.isSuperAdmin ||
            (isAdminOrStaff && (
                authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('MANAGE_ALL_SITES')
            ));

        const getDocSites = (d = {}) => Array.from(new Set([
            d.currentSiteId,
            d.siteId,
            ...(Array.isArray(d.assignedSiteIds) ? d.assignedSiteIds : [])
        ].filter(Boolean)));

        let isAuthorized = false;

        if (!isAnonymousCaller && cleanStoragePath.startsWith('public/')) {
            isAuthorized = true;
        } else if (isAdminOrStaff && isSuperAdminCaller) {
            isAuthorized = true;
        } else if (authz.isBgvVendor) {
            // AUD-5A: Allow BGV vendor to view BGV certificates AND assigned candidate photo/Aadhaar docs strictly linked to their bgv_records
            const normPath = (val) => {
                if (!val || typeof val !== 'string') return '';
                let s = val.trim().replace(/^\/+/, '');
                if (s.startsWith('gs://')) {
                    const slashIdx = s.indexOf('/', 5);
                    s = slashIdx !== -1 ? s.slice(slashIdx + 1) : '';
                }
                return s.replace(/^\/+/, '');
            };
            const vendorSnap = await db.collection('bgv_records').where('vendorId', '==', uid).limit(200).get();
            const isBgvCertPath = cleanStoragePath.startsWith('employees/') && cleanStoragePath.split('/')[2] === 'bgv';
            const targetEmpId = isBgvCertPath ? cleanStoragePath.split('/')[1] : '';
            for (const d of vendorSnap.docs) {
                const bd = d.data() || {};
                if (isBgvCertPath && targetEmpId && bd.employeeId === targetEmpId) {
                    isAuthorized = true;
                    break;
                }
                const allowedPaths = [
                    normPath(bd.bgvDocumentPath),
                    normPath(bd.aadhaarDocPath),
                    normPath(bd.photoUrl)
                ].filter(Boolean);
                if (allowedPaths.includes(cleanStoragePath)) {
                    isAuthorized = true;
                    break;
                }
                if (bd.customFields && typeof bd.customFields === 'object') {
                    for (const entry of Object.values(bd.customFields)) {
                        const rawVal = (entry && typeof entry === 'object') ? (entry.storagePath || entry.path || entry.value) : entry;
                        if (typeof rawVal === 'string' && normPath(rawVal) === cleanStoragePath) {
                            isAuthorized = true;
                            break;
                        }
                    }
                    if (isAuthorized) break;
                }
            }
            if (!isAuthorized) {
                throw new functions.https.HttpsError('permission-denied', 'You do not have permission to view this BGV document.');
            }
        } else if (isAdminOrStaff) {
            // Live staff site scoping; fail closed when document/site cannot be verified (UDF-AUD-07 / UDF-AUD-224 / UDF-AUD-244)
            if (cleanStoragePath.startsWith('site_assets/') || cleanStoragePath.startsWith('blog_assets/') || cleanStoragePath.startsWith('portal_assets/')) {
                isAuthorized = true;
            } else {
                const parts = cleanStoragePath.split('/');
                const targetDocId = parts[1];
                if (targetDocId) {
                    const [targetEmp, targetSub] = await Promise.all([
                        resolveEmployeeDocAdmin(db, targetDocId),
                        resolveSubmissionDocAdmin(db, targetDocId, targetDocId)
                    ]);
                    const docData = (targetEmp && targetEmp.exists) ? targetEmp.data() : ((targetSub && targetSub.exists) ? targetSub.data() : null);
                    const docSites = docData ? getDocSites(docData) : [];
                    if (docData && docSites.some(s => authz.sitesManaged.includes(s))) {
                        isAuthorized = true;
                    } else {
                        console.warn(`[SECURITY] SEC-08 Blocked cross-site/unverified document access: Staff ${uid} attempted "${cleanStoragePath}"`);
                        throw new functions.https.HttpsError('permission-denied', 'You do not have permission to view documents from this site.');
                    }
                }
            }
        } else if (!isAnonymousCaller && cleanStoragePath.startsWith('employees/')) {
            const pathParts = cleanStoragePath.split('/');
            const employeeIdInPath = pathParts[1];
            if (employeeIdInPath) {
                if (employeeIdInPath === uid) {
                    isAuthorized = true;
                } else {
                    let empDoc = await resolveEmployeeDocAdmin(db, employeeIdInPath);
                    if (!empDoc || !empDoc.exists) {
                        empDoc = await resolveSubmissionDocAdmin(db, employeeIdInPath, employeeIdInPath);
                    }
                    const empData = (empDoc && empDoc.exists) ? empDoc.data() : null;
                    if (empData && (
                        empData.linkedUid === uid ||
                        empData.uid === uid ||
                        empData.ownerUid === uid ||
                        empData.employeeId === uid ||
                        empData.portalId === uid ||
                        empDoc.id === uid
                    )) {
                        isAuthorized = true;
                    }
                }
            }
        } else if (cleanStoragePath.startsWith('onboarding/')) {
            const pathParts = cleanStoragePath.split('/');
            const folderUid = pathParts[1];
            if (folderUid === uid) {
                isAuthorized = true;
            } else if (folderUid) {
                const subDoc = await resolveSubmissionDocAdmin(db, folderUid, folderUid);
                if (subDoc && subDoc.exists) {
                    const s = subDoc.data();
                    if (s.linkedUid === uid || s.uid === uid || s.ownerUid === uid || s.employeeId === uid || subDoc.id === uid) {
                        isAuthorized = true;
                    }
                } else {
                    const [subSnap, subSnap2] = await Promise.all([
                        db.collection('onboarding_submissions').where('linkedUid', '==', folderUid).limit(1).get(),
                        db.collection('onboarding_submissions').where('uid', '==', folderUid).limit(1).get()
                    ]);
                    const matched = !subSnap.empty ? subSnap.docs[0] : (!subSnap2.empty ? subSnap2.docs[0] : null);
                    if (matched) {
                        const sd = matched.data();
                        if (sd.linkedUid === uid || sd.uid === uid || sd.ownerUid === uid || sd.employeeId === uid || matched.id === uid) {
                            isAuthorized = true;
                        }
                    }
                }
            }

            if (!isAuthorized && folderUid) {
                const draftDoc = await db.collection('draft_submissions').doc(folderUid).get();
                if (draftDoc.exists) {
                    const d = draftDoc.data();
                    if (
                        d.ownerUid === uid ||
                        d.activeSessionUid === uid ||
                        d.uid === uid ||
                        d.linkedUid === uid ||
                        (verifiedEmail && d.ownerEmail && d.ownerEmail.toLowerCase().trim() === verifiedEmail)
                    ) {
                        isAuthorized = true;
                    }
                }
            }

            // Fallback strictly inside onboarding/: allow access only if this exact storagePath
            // is explicitly attached to a draft owned or actively resumed by the caller.
            if (!isAuthorized) {
                const [activeDrafts, ownedDrafts] = await Promise.all([
                    db.collection('draft_submissions').where('activeSessionUid', '==', uid).limit(3).get(),
                    db.collection('draft_submissions').where('ownerUid', '==', uid).limit(3).get()
                ]);
                const allCandidateDrafts = [...activeDrafts.docs, ...ownedDrafts.docs];
                for (const draftSnap of allCandidateDrafts) {
                    const draftData = (draftSnap.data() || {}).data || {};
                    const hasMatchingPath = Object.values(draftData).some((val) => {
                        if (typeof val === 'string') return val === cleanStoragePath;
                        if (val && typeof val === 'object' && typeof val.storagePath === 'string') {
                            return val.storagePath === cleanStoragePath;
                        }
                        return false;
                    });
                    if (hasMatchingPath) {
                        isAuthorized = true;
                        break;
                    }
                }
            }
        } else if (!isAnonymousCaller && cleanStoragePath.startsWith('users/')) {
            const pathParts = cleanStoragePath.split('/');
            const portalUserId = pathParts[1];
            if (portalUserId) {
                if (portalUserId === uid) {
                    isAuthorized = true;
                } else {
                    const empDoc = await db.collection('employees').doc(portalUserId).get();
                    if (empDoc.exists && (empDoc.data().linkedUid === uid || empDoc.data().uid === uid)) {
                        isAuthorized = true;
                    } else {
                        const subDoc = await db.collection('onboarding_submissions').doc(portalUserId).get();
                        if (subDoc.exists && (subDoc.data().linkedUid === uid || subDoc.data().uid === uid || subDoc.data().employeeId === uid)) {
                            isAuthorized = true;
                        } else {
                            const draftDoc = await db.collection('draft_submissions').doc(portalUserId).get();
                            if (draftDoc.exists && draftDoc.data().ownerUid === uid) {
                                isAuthorized = true;
                            }
                        }
                    }
                }
            }
        } else {
            console.warn(`[SECURITY] Unauthorized access attempt by ${uid} for path: ${cleanStoragePath}`);
            throw new functions.https.HttpsError('permission-denied', 'You do not have permission to view this document.');
        }

        if (!isAuthorized) {
            throw new functions.https.HttpsError('permission-denied', 'Access denied.');
        }

        // 3. Generate Signed URL
        const bucket = admin.storage().bucket();
        const file = bucket.file(cleanStoragePath);

        const [exists] = await file.exists();
        if (!exists) {
            console.warn(`[STORAGE] File not found: ${cleanStoragePath}`);
            throw new functions.https.HttpsError('not-found', 'The requested file does not exist.');
        }

        const [url] = await file.getSignedUrl({
            action: 'read',
            expires: Date.now() + 15 * 60 * 1000 // 15 minutes
        });

        return { success: true, url };
    } catch (error) {
        console.error('Error generating secure URL:', error);
        if (error instanceof functions.https.HttpsError) throw error;

        // Handle IAM permission errors for getSignedUrl gracefully
        if (error.message && error.message.includes('signBlob')) {
            throw new functions.https.HttpsError(
                'internal',
                'Server configuration error: Service Account Token Creator role missing.'
            );
        }
        throw new functions.https.HttpsError('internal', 'Failed to generate secure document URL.');
    }
});

/**
 * getBatchSignedViewUrls (CLOUD-8)
 * Generates signed URLs for up to 30 storage paths in a single round-trip.
 * Validates ownership once per prefix / target ID instead of 10-15 parallel calls.
 */
exports.getBatchSignedViewUrls = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to access secure documents.');
    }

    const { storagePaths } = request.data || {};
    if (!Array.isArray(storagePaths) || storagePaths.length === 0) {
        return { success: true, urls: {} };
    }

    // Limit batch size to 30 paths to prevent abuse
    const pathsToProcess = storagePaths.slice(0, 30);
    const db = admin.firestore();
    const uid = request.auth.uid;

    try {
        const token = request.auth.token || {};
        const verifiedEmail = (token.email_verified === true && token.email) ? token.email.toLowerCase().trim() : '';
        const authz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
        const isAdminOrStaff = authz.isActiveStaff;
        // #509: Do not treat MANAGE_SITES as global bypass over all employee/submission documents
        const isSuperAdminCaller = authz.isSuperAdmin ||
            (isAdminOrStaff && (
                authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('MANAGE_ALL_SITES')
            ));
        const staffSites = authz.sitesManaged;

        const getDocSites = (d = {}) => Array.from(new Set([
            d.currentSiteId,
            d.siteId,
            ...(Array.isArray(d.assignedSiteIds) ? d.assignedSiteIds : [])
        ].filter(Boolean)));

        // Cache authorization decisions per target ID / folder to avoid repeated Firestore lookups
        const authCache = new Map();

        const checkPathAuthorization = async (p) => {
            if (typeof p !== 'string') return false;
            const cleanPath = p.replace(/\\/g, '/').trim().replace(/^\/+/, '');
            if (!cleanPath || cleanPath.includes('..') || cleanPath.includes('\0')) return false;
            if (cleanPath.startsWith('public/')) return true;
            if (isAdminOrStaff && isSuperAdminCaller) return true;

            const parts = cleanPath.split('/');
            const root = parts[0];
            const targetId = parts[1];

            if (authz.isBgvVendor && root === 'employees' && targetId && parts[2] === 'bgv') {
                const bgvSnap = await db.collection('bgv_records').where('employeeId', '==', targetId).limit(5).get();
                for (const d of bgvSnap.docs) {
                    const bd = d.data() || {};
                    if (bd.vendorId && bd.vendorId === uid) {
                        return true;
                    }
                }
                return false;
            }

            if (isAdminOrStaff) {
                if (cleanPath.startsWith('site_assets/') || cleanPath.startsWith('blog_assets/') || cleanPath.startsWith('portal_assets/')) {
                    return true;
                }
                if (!targetId) return false;
                const cacheKey = `staff_site:${targetId}`;
                if (authCache.has(cacheKey)) return authCache.get(cacheKey);
                const [targetEmp, targetSub] = await Promise.all([
                    resolveEmployeeDocAdmin(db, targetId),
                    resolveSubmissionDocAdmin(db, targetId, targetId)
                ]);
                const docData = (targetEmp && targetEmp.exists) ? targetEmp.data() : ((targetSub && targetSub.exists) ? targetSub.data() : null);
                const docSites = docData ? getDocSites(docData) : [];
                // Fail closed when target doc or site cannot be verified (UDF-AUD-07 / UDF-AUD-225 / UDF-AUD-244)
                const allowed = Boolean(docData && docSites.some(s => staffSites.includes(s)));
                authCache.set(cacheKey, allowed);
                return allowed;
            }

            if (!root || !targetId) return false;
            const cacheKey = `${root}:${targetId}`;
            if (authCache.has(cacheKey)) return authCache.get(cacheKey);

            let authorized = false;
            if (root === 'employees') {
                if (targetId === uid) {
                    authorized = true;
                } else {
                    let empDoc = await resolveEmployeeDocAdmin(db, targetId);
                    if (!empDoc || !empDoc.exists) {
                        empDoc = await resolveSubmissionDocAdmin(db, targetId, targetId);
                    }
                    const empData = (empDoc && empDoc.exists) ? empDoc.data() : null;
                    if (empData && (
                        empData.linkedUid === uid ||
                        empData.uid === uid ||
                        empData.ownerUid === uid ||
                        empData.employeeId === uid ||
                        empData.portalId === uid ||
                        empDoc.id === uid
                    )) {
                        authorized = true;
                    }
                }
            } else if (root === 'onboarding') {
                if (targetId === uid) {
                    authorized = true;
                } else {
                    const subDoc = await resolveSubmissionDocAdmin(db, targetId, targetId);
                    if (subDoc && subDoc.exists && (subDoc.data().linkedUid === uid || subDoc.data().uid === uid || subDoc.data().ownerUid === uid || subDoc.data().employeeId === uid || subDoc.id === uid)) {
                        authorized = true;
                    } else {
                        const draftDoc = await db.collection('draft_submissions').doc(targetId).get();
                        if (draftDoc.exists) {
                            const d = draftDoc.data();
                            if (
                                d.ownerUid === uid ||
                                d.activeSessionUid === uid ||
                                d.uid === uid ||
                                d.linkedUid === uid ||
                                (verifiedEmail && d.ownerEmail && d.ownerEmail.toLowerCase().trim() === verifiedEmail)
                            ) {
                                authorized = true;
                            }
                        }
                    }
                }
            } else if (root === 'users') {
                if (targetId === uid) authorized = true;
            }

            authCache.set(cacheKey, authorized);
            return authorized;
        };

        const bucket = admin.storage().bucket();
        const urls = {};
        const expiresAt = Date.now() + 30 * 60 * 1000; // 30 minutes

        await Promise.all(pathsToProcess.map(async (p) => {
            if (!p || typeof p !== 'string') return;
            const cleanPath = p.trim().replace(/^\/+/, '');
            // Prevent path traversal
            if (cleanPath.includes('..')) return;

            const isAuth = await checkPathAuthorization(cleanPath);
            if (!isAuth) return;

            try {
                const file = bucket.file(cleanPath);
                const [exists] = await file.exists();
                if (!exists) return;

                const [signedUrl] = await file.getSignedUrl({
                    action: 'read',
                    expires: expiresAt
                });
                urls[p] = signedUrl;
            } catch (fileErr) {
                console.warn(`[getBatchSignedViewUrls] Could not sign path ${cleanPath}:`, fileErr.message);
            }
        }));

        return { success: true, urls };
    } catch (error) {
        console.error('[getBatchSignedViewUrls] Error:', error);
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError('internal', 'Failed to generate batch signed URLs.');
    }
});

/**
 * Moves a folder and its contents in Firebase Storage.
 * Used during onboarding approval to move files from temporary to permanent location.
 */
exports.moveStorageFolder = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'The function must be called while authenticated.');
    }
    if (request.auth.token && request.auth.token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }

    const { sourcePath, destinationPath } = request.data || {};
    if (!sourcePath || !destinationPath) {
        throw new functions.https.HttpsError('invalid-argument', 'sourcePath and destinationPath are required.');
    }
    if (sourcePath.includes('..') || destinationPath.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Path traversal is not permitted.');
    }

    try {
        const db = admin.firestore();
        const uid = request.auth.uid;
        const token = request.auth.token || {};
        const cleanSource = String(sourcePath).replace(/\\/g, '/').replace(/^\/+/, '');
        const cleanDest = String(destinationPath).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleanSource || !cleanDest || cleanSource.includes('\0') || cleanDest.includes('\0')) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid source or destination path.');
        }

        const authz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
        await assertPortalWritable(db, authz.isSuperAdmin);

        const isAdminOrStaff = authz.isActiveStaff;
        const hasGlobalScope = authz.isSuperAdmin ||
            authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
            authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
            authz.permissions.includes('MANAGE_ALL_SITES');

        if (isAdminOrStaff) {
            // Phase 7 (#2): Require explicit write permission and protect /bgv/ and /disciplinary/ subfolders
            if (!authz.isSuperAdmin) {
                const canMoveGeneral = [
                    'EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_EDIT', 'SUBMISSIONS_APPROVE',
                    'BGV_MANAGE', 'BGV_UPLOAD_CERTIFICATE', 'DISCIPLINE_MANAGE',
                    'MANAGE_SYSTEM', 'MANAGE_ALL_SITES'
                ].some(p => authz.permissions.includes(p));
                if (!canMoveGeneral) {
                    throw new functions.https.HttpsError('permission-denied', 'You do not have permission to move stored documents.');
                }
                const touchesBgv = cleanSource.split('/')[2] === 'bgv' || cleanDest.split('/')[2] === 'bgv';
                if (touchesBgv && !authz.permissions.includes('BGV_MANAGE') && !authz.permissions.includes('BGV_UPLOAD_CERTIFICATE')) {
                    throw new functions.https.HttpsError('permission-denied', 'You do not have permission to move BGV documents.');
                }
                const touchesDiscipline = cleanSource.split('/')[2] === 'disciplinary' || cleanDest.split('/')[2] === 'disciplinary';
                if (touchesDiscipline && !authz.permissions.includes('DISCIPLINE_MANAGE') && !authz.permissions.includes('MANAGE_SYSTEM')) {
                    throw new functions.https.HttpsError('permission-denied', 'You do not have permission to move disciplinary documents.');
                }
            }
            if (!hasGlobalScope) {
                const getDocSites = (d = {}) => Array.from(new Set([
                    d.currentSiteId,
                    d.siteId,
                    ...(Array.isArray(d.assignedSiteIds) ? d.assignedSiteIds : [])
                ].filter(Boolean)));
                const checkStaffPathSite = async (p) => {
                    const segs = p.split('/');
                    const root = segs[0];
                    const targetId = segs[1];
                    if (!['onboarding', 'employees', 'draft_submissions'].includes(root) || !targetId) return false;
                    const empSnap = await resolveEmployeeDocAdmin(db, targetId);
                    const subSnap = (!empSnap || !empSnap.exists) ? await resolveSubmissionDocAdmin(db, targetId, targetId) : null;
                    const docData = (empSnap && empSnap.exists) ? empSnap.data() : ((subSnap && subSnap.exists) ? subSnap.data() : null);
                    const docSites = docData ? getDocSites(docData) : [];
                    return Boolean(docData && docSites.some(s => authz.sitesManaged.includes(s)));
                };
                const [srcOk, dstOk] = await Promise.all([checkStaffPathSite(cleanSource), checkStaffPathSite(cleanDest)]);
                if (!srcOk || !dstOk) {
                    throw new functions.https.HttpsError('permission-denied', 'You do not have site management authority for the source or destination storage folder.');
                }
            }
        } else {
            // Non-admin caller: enforce strict ownership of BOTH source and destination (SEC-01 IDOR fix)
            const allowedIds = new Set([uid]);
            const [byUidSnap, byLinkedSnap, directDoc] = await Promise.all([
                db.collection('employees').where('uid', '==', uid).limit(1).get(),
                db.collection('employees').where('linkedUid', '==', uid).limit(1).get(),
                db.collection('employees').doc(uid).get()
            ]);

            if (!byUidSnap.empty) {
                const ed = byUidSnap.docs[0].data();
                if (ed.employeeId) allowedIds.add(ed.employeeId);
                allowedIds.add(byUidSnap.docs[0].id);
            }
            if (!byLinkedSnap.empty) {
                const ed = byLinkedSnap.docs[0].data();
                if (ed.employeeId) allowedIds.add(ed.employeeId);
                allowedIds.add(byLinkedSnap.docs[0].id);
            }
            if (directDoc.exists) {
                const ed = directDoc.data();
                if (ed.employeeId) allowedIds.add(ed.employeeId);
            }

            const sourceParts = cleanSource.split('/');
            const sourceId = sourceParts[1];
            const destParts = cleanDest.split('/');
            const destId = destParts[1];

            const ownsSource = ['onboarding', 'employees', 'draft_submissions'].includes(sourceParts[0]) && !!sourceId && allowedIds.has(sourceId);
            const ownsDest = ['onboarding', 'employees', 'draft_submissions'].includes(destParts[0]) && !!destId && allowedIds.has(destId);
            const touchesRestrictedSub = ['bgv', 'disciplinary'].includes(sourceParts[2] || '') || ['bgv', 'disciplinary'].includes(destParts[2] || '');

            if (!ownsSource || !ownsDest || touchesRestrictedSub) {
                console.warn(`[SECURITY] IDOR file move blocked: User ${uid} attempted moving "${sourcePath}" to "${destinationPath}"`);
                throw new functions.https.HttpsError('permission-denied', 'Access denied. You can only move files within your own employee profile.');
            }
        }

        // #507: Check exact single file first; otherwise normalize folder prefixes to end with exactly ONE '/'
        // so moving employees/EMP1 never sweeps up sibling folders like employees/EMP10 or employees/EMP100.
        const bucket = admin.storage().bucket();
        const trimmedSource = cleanSource.replace(/\/+$/, '');
        const trimmedDest = cleanDest.replace(/\/+$/, '');
        if (!trimmedSource || !trimmedDest || trimmedSource.split('/').length < 2 || trimmedDest.split('/').length < 2) {
            throw new functions.https.HttpsError('invalid-argument', 'Source and destination must include a folder and target ID.');
        }

        const singleFile = bucket.file(trimmedSource);
        const [singleExists] = await singleFile.exists();
        if (singleExists && !cleanSource.endsWith('/')) {
            await singleFile.move(trimmedDest);
            return { success: true };
        }

        const sourcePrefix = `${trimmedSource}/`;
        const destPrefix = `${trimmedDest}/`;
        const [files] = await bucket.getFiles({ prefix: sourcePrefix });

        const movePromises = files.map(file => {
            const relativeName = file.name.slice(sourcePrefix.length);
            if (!relativeName) return Promise.resolve();
            return file.move(destPrefix + relativeName);
        });

        await Promise.all(movePromises);
        return { success: true };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('Error moving storage folder:', error);
        throw new functions.https.HttpsError('internal', 'Failed to move storage folder.');
    }
});

/**
 * deleteStoragePath
 * Securely deletes a file or folder in Firebase Storage on the backend.
 * Bypasses client-side storage.rules deny-all while verifying caller permissions.
 */
exports.deleteStoragePath = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'User must be logged in.');
    }
    if (request.auth.token && request.auth.token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }

    const { storagePath, isFolder, correctionToken, correctionSessionToken, pruneSiblingProfileFiles } = request.data || {};
    if (!storagePath || typeof storagePath !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Valid storagePath is required.');
    }

    const cleanPath = storagePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanPath) {
        throw new functions.https.HttpsError('invalid-argument', 'storagePath cannot be root.');
    }

    if (cleanPath.includes('..') || cleanPath.includes('\0')) {
        throw new functions.https.HttpsError('invalid-argument', 'Path traversal is not permitted.');
    }

    // SEC-02: Protect against company-wide storage wipeout
    const pathSegments = cleanPath.split('/').filter(Boolean);
    if (pruneSiblingProfileFiles === true) {
        if (isFolder || cleanPath.endsWith('/') || pathSegments.length !== 4 || !['employees', 'staff_accounts'].includes(pathSegments[0]) || pathSegments[2] !== 'profile') {
            throw new functions.https.HttpsError('invalid-argument', 'pruneSiblingProfileFiles is only supported for /profile/ avatar files.');
        }
    }
    const forbiddenRoots = [
        'employees', 'onboarding', 'draft_submissions', 'users', 'staff',
        'staff_accounts', 'site_assets', 'blog_assets', 'public', 'temp',
        'corrections', 'portal_assets', 'documents', 'submissions', 'bgv', 'leaves'
    ];

    if (pathSegments.length < 2 || forbiddenRoots.includes(cleanPath.toLowerCase()) || forbiddenRoots.includes(cleanPath.replace(/\/+$/, '').toLowerCase())) {
        console.warn(`[SECURITY] Blocked attempt to delete root or top-level directory: "${cleanPath}" by uid=${request.auth.uid}`);
        throw new functions.https.HttpsError('permission-denied', `Deletion of root directory "${cleanPath}" is strictly forbidden.`);
    }

    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const db = admin.firestore();
    const isAnonymousCaller = token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous';
    const authz = isAnonymousCaller
        ? { isSuperAdmin: false, isActiveStaff: false, permissions: [], sitesManaged: [] }
        : await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const getDocSites = (d = {}) => Array.from(new Set([
        d.currentSiteId,
        d.siteId,
        ...(Array.isArray(d.assignedSiteIds) ? d.assignedSiteIds : [])
    ].filter(Boolean)));

    // 1. Live Firestore Admin/Staff Authorization (UDF-AUD-07 / UDF-AUD-226 / F1-C02)
    const isBgvPath = pathSegments[0] === 'employees' && pathSegments[2] === 'bgv';
    const isDisciplinaryPath = pathSegments[0] === 'employees' && (
        pathSegments[2] === 'disciplinary' ||
        (pathSegments[2] === 'requests' && pathSegments[3] === 'disciplinary')
    );
    const isRestrictedSelfSubfolder = isBgvPath || isDisciplinaryPath;
    let isAuthorized = false;
    if (authz.isSuperAdmin) {
        isAuthorized = true;
    } else if (authz.isActiveStaff) {
        // F1-C02: Never allow non-SuperAdmin staff to delete an entire employee directory (2-segment employees/<id>)
        if (pathSegments[0] === 'employees' && pathSegments.length === 2) {
            throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmin can delete an entire employee directory.');
        }
        // #499 + F1-C02: Strict per-subfolder permissions (generic profile edit cannot wipe private /bgv/ or /disciplinary/ files)
        const rootSeg = pathSegments[0];
        const canDeleteAssets = authz.permissions.includes('MANAGE_SYSTEM') || authz.permissions.includes('MANAGE_WEBSITE') || authz.permissions.includes('MANAGE_SITES') || authz.permissions.includes('SITES_MANAGE');
        const canDeleteBgv = authz.permissions.includes('BGV_UPLOAD_CERTIFICATE') || authz.permissions.includes('BGV_MANAGE');
        const canDeleteDisc = authz.permissions.includes('DISCIPLINE_CREATE') || authz.permissions.includes('DISCIPLINE_MANAGE') || authz.permissions.includes('DISCIPLINE_DELETE');
        const canDeleteEmp = isBgvPath
            ? canDeleteBgv
            : isDisciplinaryPath
                ? canDeleteDisc
                : (authz.permissions.includes('DELETE_EMPLOYEE') || authz.permissions.includes('EMPLOYEES_EDIT_PROFILE'));
        const canDeleteSub = authz.permissions.includes('DELETE_SUBMISSION') || authz.permissions.includes('SUBMISSIONS_APPROVE') || authz.permissions.includes('SUBMISSIONS_REJECT');
        const hasGlobalEmpScope = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
            (isBgvPath && authz.permissions.includes('BGV_VIEW_SCOPE_ALL')) ||
            (isDisciplinaryPath && authz.permissions.includes('DISCIPLINE_VIEW_SCOPE_ALL')) ||
            authz.permissions.includes('MANAGE_ALL_SITES');
        const hasGlobalSubScope = authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') || authz.permissions.includes('MANAGE_ALL_SITES');

        if (['public', 'site_assets', 'blog_assets', 'portal_assets'].includes(rootSeg)) {
            if (canDeleteAssets) {
                isAuthorized = true;
            }
        } else if (rootSeg === 'employees' && pathSegments[1] && canDeleteEmp) {
            if (authz.isBgvVendor && isBgvPath) {
                const bgvSnap = await db.collection('bgv_records').where('employeeId', '==', pathSegments[1]).get();
                if (bgvSnap.docs.some(d => d.data()?.vendorId === uid)) {
                    isAuthorized = true;
                }
            } else if (hasGlobalEmpScope) {
                isAuthorized = true;
            } else {
                const empSnap = await resolveEmployeeDocAdmin(db, pathSegments[1]);
                const docData = empSnap && empSnap.exists ? empSnap.data() : null;
                const docSites = docData ? getDocSites(docData) : [];
                if (docData && docSites.some(s => authz.sitesManaged.includes(s))) {
                    isAuthorized = true;
                }
            }
        } else if ((rootSeg === 'onboarding' || rootSeg === 'draft_submissions') && pathSegments[1] && canDeleteSub) {
            if (hasGlobalSubScope) {
                isAuthorized = true;
            } else {
                const subSnap = await resolveSubmissionDocAdmin(db, pathSegments[1], pathSegments[1]);
                const docData = subSnap && subSnap.exists ? subSnap.data() : null;
                const docSites = docData ? getDocSites(docData) : [];
                if (docData && docSites.some(s => authz.sitesManaged.includes(s))) {
                    isAuthorized = true;
                }
            }
        }
    }

    // 2. Candidate / Employee / Staff self-deletion or HMAC-verified Correction Session checks (UDF-AUD-05 / UDF-AUD-172 / UDF-AUD-164)
    // Phase 7 (#2) + F1-C02: Employees may never self-delete their own /bgv/, /disciplinary/, or /requests/disciplinary/ records
    const verifiedEmail = (token.email_verified && token.email) ? String(token.email).toLowerCase().trim() : '';
    if (!isAuthorized && !isRestrictedSelfSubfolder) {
        if (
            cleanPath.startsWith(`onboarding/${uid}/`) ||
            cleanPath.startsWith(`draft_submissions/${uid}/`) ||
            cleanPath.startsWith(`users/${uid}/`) ||
            cleanPath.startsWith(`employees/${uid}/`) ||
            cleanPath.startsWith(`staff_accounts/${uid}/`) ||
            cleanPath === `onboarding/${uid}` ||
            cleanPath === `draft_submissions/${uid}` ||
            cleanPath === `users/${uid}` ||
            cleanPath === `employees/${uid}` ||
            cleanPath === `staff_accounts/${uid}`
        ) {
            isAuthorized = true;
        } else if (cleanPath.startsWith('staff_accounts/') && pathSegments[2] === 'profile') {
            const staffDocId = pathSegments[1];
            if (staffDocId) {
                const staffCheck = await db.collection('staff_accounts').doc(staffDocId).get();
                if (staffCheck.exists) {
                    const sd = staffCheck.data() || {};
                    if (
                        sd.uid === uid ||
                        sd.userId === uid ||
                        (verifiedEmail && sd.email && String(sd.email).toLowerCase().trim() === verifiedEmail)
                    ) {
                        isAuthorized = true;
                    }
                }
            }
        } else if (cleanPath.startsWith('onboarding/')) {
            const folderId = pathSegments[1];
            if (folderId) {
                const [draftDoc, subDoc] = await Promise.all([
                    db.collection('draft_submissions').doc(folderId).get(),
                    db.collection('onboarding_submissions').doc(folderId).get()
                ]);
                if (draftDoc.exists) {
                    const dd = draftDoc.data();
                    if (dd.ownerUid === uid || dd.activeSessionUid === uid || dd.uid === uid || dd.linkedUid === uid) {
                        isAuthorized = true;
                    }
                }
                if (!isAuthorized && subDoc.exists) {
                    const sd = subDoc.data();
                    if (sd.linkedUid === uid || sd.uid === uid || sd.ownerUid === uid || sd.employeeId === uid) {
                        isAuthorized = true;
                    }
                }
                if (!isAuthorized && correctionToken && correctionSessionToken) {
                    const hmacRes = await verifyCorrectionSessionHmac(db, correctionToken, correctionSessionToken, [folderId]);
                    if (hmacRes.valid) {
                        isAuthorized = true;
                    }
                }
            }
        } else if (cleanPath.startsWith('employees/')) {
            const empId = pathSegments[1];
            if (empId) {
                const empDoc = await resolveEmployeeDocAdmin(db, empId);
                if (empDoc && empDoc.exists) {
                    const ed = empDoc.data();
                    if (ed.linkedUid === uid || ed.uid === uid || ed.ownerUid === uid || ed.portalId === uid || ed.employeeId === uid || empDoc.id === uid) {
                        isAuthorized = true;
                    } else if (correctionToken && correctionSessionToken) {
                        const hmacRes = await verifyCorrectionSessionHmac(
                            db,
                            correctionToken,
                            correctionSessionToken,
                            [empId, empDoc.id, ed.employeeId, ed.portalId].filter(Boolean)
                        );
                        if (hmacRes.valid) {
                            isAuthorized = true;
                        }
                    }
                } else if (correctionToken && correctionSessionToken) {
                    const hmacRes = await verifyCorrectionSessionHmac(db, correctionToken, correctionSessionToken, [empId]);
                    if (hmacRes.valid) {
                        isAuthorized = true;
                    }
                }
            }
        }
    }

    if (!isAuthorized) {
        console.warn(`[SECURITY] Unauthorized delete attempt by ${uid} on path: ${cleanPath}`);
        throw new functions.https.HttpsError('permission-denied', 'Permission denied to delete storage path.');
    }

    try {
        const bucket = admin.storage().bucket();
        if (pruneSiblingProfileFiles === true) {
            const profilePrefix = `${pathSegments[0]}/${pathSegments[1]}/profile/`;
            const [files] = await bucket.getFiles({ prefix: profilePrefix });
            await Promise.all(
                files
                    .filter(f => f && f.name && f.name !== cleanPath)
                    .map(f => f.delete().catch(() => {}))
            );
        } else if (isFolder || cleanPath.endsWith('/')) {
            const prefix = cleanPath.endsWith('/') ? cleanPath : cleanPath + '/';
            await bucket.deleteFiles({ prefix, force: true });
        } else {
            // Delete exact file only (F1-C02: never fall back to prefix-wipe when isFolder is false)
            const file = bucket.file(cleanPath);
            const [exists] = await file.exists();
            if (exists) {
                await file.delete();
            }
        }
        return { success: true };
    } catch (err) {
        console.error(`[deleteStoragePath] Error deleting ${cleanPath}:`, err);
        throw new functions.https.HttpsError('internal', 'Failed to delete storage path.');
    }
});

/**
 * F2A-02: Atomic server-side submission workflow revert.
 * Moves /joining/ files back safely (leaving /bgv/ & /disciplinary/ untouched),
 * deletes the employee stub + releases owned _employee_id_locks & _identity_locks atomically,
 * preserves approvalHistory, and writes an audit entry.
 */
exports.revertSubmissionWorkflowServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }
    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    if (!authz.isSuperAdmin && !authz.permissions.includes('SUBMISSIONS_REVERT_DECISION')) {
        throw new functions.https.HttpsError('permission-denied', 'SUBMISSIONS_REVERT_DECISION permission is required.');
    }

    const { submissionId, targetLevel, revertComments } = request.data || {};
    const cleanSubId = String(submissionId || '').trim();
    const levelNum = Number(targetLevel);
    if (!cleanSubId || !/^[a-zA-Z0-9_-]{3,128}$/.test(cleanSubId)) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid submissionId is required.');
    }
    if (!Number.isInteger(levelNum) || levelNum < 1 || levelNum > 10) {
        throw new functions.https.HttpsError('invalid-argument', 'targetLevel must be an integer between 1 and 10.');
    }

    const subRef = db.collection('onboarding_submissions').doc(cleanSubId);
    const subSnap = await subRef.get();
    if (!subSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Submission not found.');
    }

    const subData = subSnap.data() || {};
    const siteId = subData.siteId || subData.currentSiteId || '';
    if (!authz.isSuperAdmin && !authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') && !authz.permissions.includes('MANAGE_ALL_SITES')) {
        if (!siteId || !authz.sitesManaged.includes(siteId)) {
            throw new functions.https.HttpsError('permission-denied', 'You do not have authority for this submission site.');
        }
    }

    const oldEmployeeId = String(subData.employeeId || '').trim();
    const wasApproved = subData.status === 'Approved' && Boolean(oldEmployeeId);
    const applicantName = subData.applicantName || subData.name || 'Unknown';
    let empRefToDelete = null;

    if (wasApproved) {
        const directEmpSnap = await db.collection('employees').doc(cleanSubId).get();
        if (directEmpSnap.exists) {
            empRefToDelete = directEmpSnap.ref;
        } else {
            const byEmpId = await db.collection('employees').where('employeeId', '==', oldEmployeeId).limit(1).get();
            if (!byEmpId.empty) {
                empRefToDelete = byEmpId.docs[0].ref;
            }
        }

        // Move ONLY /joining/ storage files back to onboarding/${cleanSubId}/ before deleting DB records
        // (never touch /bgv/ or /disciplinary/)
        const bucket = admin.storage().bucket();
        const joiningPrefixes = Array.from(new Set([
            `employees/${cleanSubId}/joining/`,
            `employees/${oldEmployeeId}/joining/`
        ]));
        for (const prefix of joiningPrefixes) {
            const [files] = await bucket.getFiles({ prefix });
            for (const f of files) {
                if (!f || !f.name || f.name.endsWith('/')) continue;
                const rel = f.name.slice(prefix.length);
                if (!rel || rel.includes('..')) continue;
                const destName = `onboarding/${cleanSubId}/${rel}`;
                try {
                    await f.copy(bucket.file(destName));
                    await f.delete().catch(() => { });
                } catch (copyErr) {
                    console.error(`[revertSubmissionWorkflowServer] Failed copying ${f.name} -> ${destName}:`, copyErr);
                    throw new functions.https.HttpsError('internal', 'Failed to restore joining documents before reverting approval.');
                }
            }
        }
    }

    const replacePathPrefix = (raw) => {
        if (typeof raw !== 'string') return raw;
        let updated = raw;
        const prefixes = [
            `employees/${cleanSubId}/joining`,
            ...(oldEmployeeId ? [`employees/${oldEmployeeId}/joining`] : [])
        ];
        for (const p of prefixes) {
            if (updated === p || updated.startsWith(`${p}/`)) {
                updated = `onboarding/${cleanSubId}${updated.slice(p.length)}`;
                break;
            }
        }
        return updated;
    };
    const rewritePaths = (obj) => {
        if (!obj || typeof obj !== 'object') return obj;
        if (Array.isArray(obj)) return obj.map(rewritePaths);
        const out = {};
        for (const k of Object.keys(obj)) {
            const val = obj[k];
            if (val && typeof val === 'object' && typeof val.storagePath === 'string') {
                out[k] = { ...val, storagePath: replacePathPrefix(val.storagePath) };
            } else if (typeof val === 'string') {
                out[k] = replacePathPrefix(val);
            } else {
                out[k] = rewritePaths(val);
            }
        }
        return out;
    };

    const nowIso = new Date().toISOString();
    const actorName = authz.name || 'Admin';
    const actorRole = authz.roleName || authz.roleId || 'Admin';
    const idLocksQuery = db.collection('_identity_locks').where('submissionId', '==', cleanSubId);
    const empLocksBySubQuery = db.collection('_employee_id_locks').where('submissionId', '==', cleanSubId);

    await db.runTransaction(async (tx) => {
        const [freshSubSnap, freshEmpSnap, idLocksSnap, empLocksSnap, namedEmpLockSnap] = await Promise.all([
            tx.get(subRef),
            empRefToDelete ? tx.get(empRefToDelete) : Promise.resolve(null),
            tx.get(idLocksQuery),
            tx.get(empLocksBySubQuery),
            oldEmployeeId ? tx.get(db.collection('_employee_id_locks').doc(oldEmployeeId.toUpperCase())) : Promise.resolve(null)
        ]);
        if (!freshSubSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Submission no longer exists.');
        }
        const freshData = freshSubSnap.data() || {};
        const currentLevel = freshData.currentLevel || 1;
        const currentHistory = Array.isArray(freshData.approvalHistory) ? freshData.approvalHistory : [];
        const cleanComment = typeof revertComments === 'string' ? revertComments.trim() : '';
        const revertEntry = {
            level: currentLevel,
            actionBy: actorName,
            actionByRole: actorRole,
            status: 'Reverted',
            comments: cleanComment
                ? `[Reverted to Level ${levelNum}]: ${cleanComment}`
                : `Reverted from Level ${currentLevel} to Level ${levelNum}`,
            timestamp: nowIso
        };

        if (freshEmpSnap && freshEmpSnap.exists) {
            tx.delete(empRefToDelete);
        }
        const deletedLockPaths = new Set();
        for (const docSnap of [...idLocksSnap.docs, ...empLocksSnap.docs]) {
            if (!deletedLockPaths.has(docSnap.ref.path)) {
                deletedLockPaths.add(docSnap.ref.path);
                tx.delete(docSnap.ref);
            }
        }
        if (namedEmpLockSnap && namedEmpLockSnap.exists && String(namedEmpLockSnap.data()?.submissionId || '').trim() === cleanSubId) {
            if (!deletedLockPaths.has(namedEmpLockSnap.ref.path)) {
                tx.delete(namedEmpLockSnap.ref);
            }
        }

        const subUpdate = {
            status: 'Pending Review',
            currentLevel: levelNum,
            employeeId: '',
            formData: freshData.formData ? rewritePaths(freshData.formData) : freshData.formData,
            approvalHistory: [...currentHistory, revertEntry],
            lastUpdated: nowIso
        };
        if (freshData.data !== undefined) {
            subUpdate.data = rewritePaths(freshData.data);
        }
        tx.update(subRef, subUpdate);
    });

    await db.collection('audit_logs').add({
        action: 'REVERT_SUBMISSION',
        actionType: 'REVERT',
        targetModule: 'SUBMISSION',
        targetId: cleanSubId,
        details: `Reverted submission ${cleanSubId}${wasApproved ? ` (cleared approved employee ${oldEmployeeId} and locks)` : ''} to Level ${levelNum}.`,
        actorId: uid,
        actorName,
        actorEmail: authz.email || '',
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        submissionId: cleanSubId,
        wasApproved,
        oldEmployeeId,
        applicantName,
        revertedToLevel: levelNum
    };
});

const LEAVE_TYPE_KEY_MAP = {
    'Casual Leave': 'casual',
    'Sick Leave': 'sick',
    'Earned Leave': 'earned',
    'Privilege Leave': 'privilege'
};

function resolveLeaveBalanceKey(leaveType) {
    return LEAVE_TYPE_KEY_MAP[leaveType] || String(leaveType || '').trim().toLowerCase();
}

function appendLeaveLedgerEntry(txOrBatch, db, {
    employeeId,
    employeeDocId,
    siteId = '',
    leaveType,
    balanceKey,
    entryType,
    previousBalance,
    delta,
    newBalance,
    requestId = null,
    reason = '',
    actorId = 'system',
    actorName = 'System',
    actorEmail = ''
}) {
    const ledgerRef = db.collection('leave_ledger').doc();
    txOrBatch.set(ledgerRef, {
        id: ledgerRef.id,
        employeeId: String(employeeId || employeeDocId || '').trim(),
        employeeDocId: String(employeeDocId || employeeId || '').trim(),
        siteId: String(siteId || '').trim(),
        leaveType: String(leaveType || balanceKey || '').trim(),
        balanceKey: String(balanceKey || '').trim(),
        entryType,
        previousBalance: Number(previousBalance || 0),
        delta: Number(delta || 0),
        newBalance: Number(newBalance || 0),
        ...(requestId ? { requestId } : {}),
        reason: String(reason || '').trim(),
        actorId: String(actorId || 'system'),
        actorName: String(actorName || 'System'),
        actorEmail: String(actorEmail || ''),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        timestamp: new Date().toISOString()
    });
}

/**
 * getStorageFolderSizeServer
 * Computes folder storage consumption on backend using Admin SDK.
 */
exports.getStorageFolderSizeServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'User must be logged in.');
    }
    if (request.auth.token && request.auth.token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }

    const { folderPath } = request.data || {};
    if (!folderPath || typeof folderPath !== 'string') {
        return { totalBytes: 0 };
    }

    // #495: Require valid root + target ID segment and boundary-safe UID prefix checks
    const cleanPath = folderPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').trim();
    const parts = cleanPath.split('/').filter(Boolean);
    const allowedRoots = ['employees', 'onboarding', 'draft_submissions'];
    if (parts.length < 2 || !allowedRoots.includes(parts[0]) || cleanPath.includes('..') || cleanPath.includes('\0')) {
        return { totalBytes: 0 };
    }
    const uid = request.auth.uid;
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, uid, request.auth.token || {}, { allowEmployee: true, includeSupervisorSites: true });

    const matchesUidPrefix = (root) => cleanPath === `${root}/${uid}` || cleanPath.startsWith(`${root}/${uid}/`);
    let isAuthorized = matchesUidPrefix('onboarding') || matchesUidPrefix('draft_submissions') || matchesUidPrefix('employees');
    if (!isAuthorized && authz.isActiveStaff) {
        if (authz.isSuperAdmin || authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') || authz.permissions.includes('MANAGE_ALL_SITES')) {
            isAuthorized = true;
        } else {
            const targetId = cleanPath.split('/')[1];
            if (targetId) {
                const empSnap = await resolveEmployeeDocAdmin(db, targetId);
                const subSnap = (!empSnap || !empSnap.exists) ? await resolveSubmissionDocAdmin(db, targetId, targetId) : null;
                const docData = (empSnap && empSnap.exists) ? empSnap.data() : ((subSnap && subSnap.exists) ? subSnap.data() : null);
                const docSites = docData ? [docData.currentSiteId, docData.siteId, ...(Array.isArray(docData.assignedSiteIds) ? docData.assignedSiteIds : [])].filter(Boolean) : [];
                if (docData && docSites.some(s => authz.sitesManaged.includes(s))) {
                    isAuthorized = true;
                }
            }
        }
    }
    if (!isAuthorized && cleanPath.startsWith('onboarding/')) {
        const draftId = cleanPath.split('/')[1];
        if (draftId) {
            const [draftSnap, subSnap] = await Promise.all([
                db.collection('draft_submissions').doc(draftId).get(),
                db.collection('onboarding_submissions').doc(draftId).get()
            ]);
            if (draftSnap.exists) {
                const dd = draftSnap.data();
                if (dd.ownerUid === uid || dd.linkedUid === uid || dd.activeSessionUid === uid) isAuthorized = true;
            }
            if (!isAuthorized && subSnap.exists) {
                const sd = subSnap.data();
                if (sd.uid === uid || sd.linkedUid === uid || sd.ownerUid === uid) isAuthorized = true;
            }
        }
    } else if (!isAuthorized && cleanPath.startsWith('employees/')) {
        const empId = cleanPath.split('/')[1];
        if (empId) {
            let empDoc = await db.collection('employees').doc(empId).get();
            if (!empDoc.exists) {
                const byEmpId = await db.collection('employees').where('employeeId', '==', empId).limit(1).get();
                if (!byEmpId.empty) empDoc = byEmpId.docs[0];
                else {
                    const byPortalId = await db.collection('employees').where('portalId', '==', empId).limit(1).get();
                    if (!byPortalId.empty) empDoc = byPortalId.docs[0];
                }
            }
            if (empDoc && empDoc.exists) {
                const ed = empDoc.data();
                if (ed.linkedUid === uid || ed.uid === uid || ed.portalId === uid || ed.employeeId === uid || empDoc.id === uid) {
                    isAuthorized = true;
                }
            }
        }
    }

    if (!isAuthorized) {
        return { totalBytes: 0 };
    }

    try {
        const bucket = admin.storage().bucket();
        const prefix = cleanPath.endsWith('/') ? cleanPath : cleanPath + '/';
        const [files] = await bucket.getFiles({ prefix });
        let totalBytes = 0;
        for (const file of files) {
            const size = parseInt(file.metadata?.size || '0', 10);
            if (!isNaN(size)) totalBytes += size;
        }
        return { totalBytes };
    } catch (err) {
        console.warn(`[getStorageFolderSizeServer] Failed for ${cleanPath}:`, err);
        return { totalBytes: 0 };
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// RECYCLE BIN AUTOMATED CLEANUP
// ─────────────────────────────────────────────────────────────────────────────
const { onSchedule } = require("firebase-functions/v2/scheduler");

// Runs every night at midnight to permanently delete soft-deleted records older than 30 days
exports.autoDeleteRecycleBin = onSchedule({
    schedule: "0 0 * * *",
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 300 // 5 minutes just in case there are a lot of records
}, async (event) => {
    console.log('[CRON] Starting 30-day Recycle Bin cleanup job...');
    const db = admin.firestore();
    const bucket = admin.storage().bucket();
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    let deletedCount = 0;

    // Load configurable portal settings before quota computation (UDF-AUD-242)
    let portalCfg = {};
    try {
        const configDoc = await db.collection('settings').doc('portal_config').get();
        if (configDoc.exists) portalCfg = configDoc.data() || {};
    } catch (cfgErr) {
        console.warn('[CRON] Could not read portal_config:', cfgErr.message);
    }

    const configuredQuota = Number(portalCfg.firestoreDailyWriteQuota);
    const dailyWriteQuota = (!isNaN(configuredQuota) && configuredQuota > 0) ? configuredQuota : 50000;
    const configuredBuffer = Number(portalCfg.firestoreWriteSafetyBuffer);
    const writeSafetyBuffer = (!isNaN(configuredBuffer) && configuredBuffer >= 0) ? configuredBuffer : 2000;
    const configuredFallbackCap = Number(portalCfg.cronFallbackDeletes);
    const fallbackCap = (!isNaN(configuredFallbackCap) && configuredFallbackCap > 0) ? configuredFallbackCap : 2000;
    let maxAllowedDeletes = 10000;

    // Check remaining daily write quota using Google Monitoring API
    try {
        const { GoogleAuth } = require('google-auth-library');
        const auth = new GoogleAuth({
            scopes: ['https://www.googleapis.com/auth/monitoring.read']
        });
        const client = await auth.getClient();
        const projectId = await auth.getProjectId() || 'hr-portal-unique-delta';
        const tokenResponse = await client.getAccessToken();
        const accessToken = tokenResponse.token || '';

        if (accessToken) {
            const nowTime = new Date();
            const startOfToday = new Date(Date.UTC(nowTime.getUTCFullYear(), nowTime.getUTCMonth(), nowTime.getUTCDate(), 0, 0, 0));
            const startTime = startOfToday.toISOString();
            const endTime = nowTime.toISOString();

            const metricType = 'firestore.googleapis.com/document/write_count';
            const url = `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries?filter=metric.type="${metricType}"&interval.startTime=${startTime}&interval.endTime=${endTime}`;

            const res = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) });
            if (res.ok) {
                const data = await res.json();
                let todayWrites = 0;
                if (data.timeSeries) {
                    for (const ts of data.timeSeries) {
                        if (ts.points) {
                            for (const p of ts.points) {
                                if (p.value && p.value.int64Value !== undefined) {
                                    todayWrites += parseInt(p.value.int64Value, 10);
                                } else if (p.value && p.value.doubleValue !== undefined) {
                                    todayWrites += p.value.doubleValue;
                                }
                            }
                        }
                    }
                }

                const remainingWrites = dailyWriteQuota - todayWrites - writeSafetyBuffer;

                if (remainingWrites > 0) {
                    maxAllowedDeletes = Math.min(maxAllowedDeletes, remainingWrites);
                    console.log(`[CRON] Today's writes: ${todayWrites}/${dailyWriteQuota}. Max deletes this run: ${maxAllowedDeletes}.`);
                } else {
                    maxAllowedDeletes = 0;
                    console.warn(`[CRON] Daily write budget reached (${todayWrites}/${dailyWriteQuota}). Aborting cleanup.`);
                }
            } else {
                maxAllowedDeletes = fallbackCap;
                console.warn(`[CRON] Monitoring API returned HTTP ${res.status}; using fallback delete limit (${fallbackCap}).`);
            }
        }
    } catch (metricErr) {
        console.warn(`[CRON] Failed to query GCP metrics, using configurable fallback limit (${fallbackCap}):`, metricErr.message);
        maxAllowedDeletes = fallbackCap;
    }

    // F1-C06: Protect root SuperAdmin UID and any SuperAdmin role/type from scheduled auto-deletion
    const PROTECTED_ROOT_ADMIN_UIDS = new Set(['ejWsptNyinUW7cDj9nnKo2rGPNq1']);
    const isProtectedSuperAdminData = (d = {}) => {
        if (!d || typeof d !== 'object') return false;
        const roleVal = String(d.roleId || '').trim();
        const typeVal = String(d.type || '').trim().toLowerCase();
        return SUPER_ADMIN_ROLE_IDS.has(roleVal) ||
            typeVal === 'superadmin' ||
            (Array.isArray(d.roles) && d.roles.some(r => SUPER_ADMIN_ROLE_IDS.has(r)));
    };

    const performHardDelete = async (docSnap, collectionName, isAbandoned = false) => {
        try {
            const data = docSnap.data();
            if (PROTECTED_ROOT_ADMIN_UIDS.has(docSnap.id) || isProtectedSuperAdminData(data)) {
                console.warn(`[CRON][SECURITY] Skipping protected SuperAdmin record ${collectionName}/${docSnap.id}`);
                return;
            }
            if (!isAbandoned) {
                // #518: Safely normalize Firestore Timestamps, Date objects, and strings; skip deletion on NaN/invalid date
                const rawDeletedAt = data.deletedAt;
                if (!rawDeletedAt) return; // Not soft deleted

                const deletedAtTime = typeof rawDeletedAt?.toDate === 'function'
                    ? rawDeletedAt.toDate().getTime()
                    : (rawDeletedAt instanceof Date ? rawDeletedAt.getTime() : Date.parse(String(rawDeletedAt)));
                if (Number.isNaN(deletedAtTime) || now - deletedAtTime <= THIRTY_DAYS_MS) {
                    return;
                }
            }

            const uniqueId = docSnap.id;
            console.log(`[CRON] Hard deleting ${collectionName} ${uniqueId}${isAbandoned ? ' (Abandoned >30d)' : ` (deletedAt: ${data.deletedAt})`}`);

            // 1. Delete all associated Firebase Storage prefixes across docId, employeeId, portalId, and uid (UDF-AUD-56, Phase 5 #6: strict safe-ID filter)
            const isSafeCronStorageId = (val) => {
                if (typeof val !== 'string') return false;
                const clean = val.trim();
                return /^[a-zA-Z0-9_-]{3,}$/.test(clean) && clean.toLowerCase() !== 'none';
            };
            if (collectionName === 'employees') {
                const empStoragePrefixes = Array.from(new Set(
                    [docSnap.id, data.employeeId, data.portalId]
                        .filter(isSafeCronStorageId)
                        .map(id => `employees/${String(id).trim()}/`)
                ));
                await Promise.all(empStoragePrefixes.map(p => bucket.deleteFiles({ prefix: p, force: true }).catch(() => { })));
                const subPrefId = data.submissionId || data.portalId;
                if (isSafeCronStorageId(subPrefId)) {
                    await bucket.deleteFiles({ prefix: `onboarding/${String(subPrefId).trim()}/`, force: true }).catch(() => { });
                }
                console.log(`[CRON] Wiped Firebase Storage folders for employee ${docSnap.id}`);
            } else if (collectionName === 'onboarding_submissions') {
                const onbPrefixes = Array.from(new Set(
                    [docSnap.id, data.linkedUid, data.uid]
                        .filter(isSafeCronStorageId)
                        .map(id => `onboarding/${String(id).trim()}/`)
                ));
                await Promise.all(onbPrefixes.map(p => bucket.deleteFiles({ prefix: p, force: true }).catch(() => { })));
                console.log(`[CRON] Wiped Firebase Storage folder for ${docSnap.id} and associated applicant folders`);
            }

            // 2. Cascade delete requests across doc ID, employeeId, submissionId, portalId, uid (UDF-AUD-56)
            const deleteAssociated = async (id) => {
                if (!id) return;
                const reqCollections = ['leave_requests', 'account_updates', 'resignations', 'disciplinary_actions', '_auth_attempts', 'daily_quiz_logs', 'gamification_logs'];
                for (const reqCol of reqCollections) {
                    const fieldName = (reqCol === 'daily_quiz_logs' || reqCol === 'gamification_logs') ? 'userId' : 'employeeId';
                    const q = db.collection(reqCol).where(fieldName, '==', id);
                    const snaps = await q.get();
                    if (!snaps.empty) {
                        await Promise.all(snaps.docs.map(d => d.ref.delete()));
                        deletedCount += snaps.size;
                    }
                }
            };

            await deleteAssociated(uniqueId);
            if (data.employeeId && data.employeeId !== uniqueId) {
                await deleteAssociated(data.employeeId);
            }
            if (data.submissionId && data.submissionId !== uniqueId) {
                await deleteAssociated(data.submissionId);
            }
            if (data.portalId && data.portalId !== uniqueId) {
                await deleteAssociated(data.portalId);
            }

            // Cascade delete Firebase Auth account to prevent orphaned logins (excluding staff/SuperAdmin accounts)
            const authUid = data.linkedUid || data.uid || data.ownerUid || data.portalId;
            if (authUid && authUid !== 'none' && authUid.length > 5 && !PROTECTED_ROOT_ADMIN_UIDS.has(authUid)) {
                try {
                    const [staffChk, userChk] = await Promise.all([
                        db.collection('staff_accounts').doc(authUid).get(),
                        db.collection('users').doc(authUid).get()
                    ]);
                    if (!staffChk.exists && !userChk.exists) {
                        await admin.auth().deleteUser(authUid);
                        console.log(`[CRON] Deleted Firebase Auth user ${authUid} for ${uniqueId}`);
                    }
                } catch (authErr) {
                    // Non-fatal if user already deleted
                }
            }

            // 3. Delete the main document
            await docSnap.ref.delete();
            deletedCount++;
        } catch (err) {
            console.error(`[CRON] Error hard deleting ${docSnap.id}:`, err);
        }
    };

    try {
        const thirtyDaysAgoIso = new Date(now - THIRTY_DAYS_MS).toISOString();

        // Query deleted employees directly by deletedAt age index
        const empSnap = await db.collection('employees').where('deletedAt', '<=', thirtyDaysAgoIso).get();
        for (const doc of empSnap.docs) {
            if (deletedCount >= maxAllowedDeletes) {
                console.log(`[CRON] Capped cleanup at ${deletedCount} deletes.`);
                break;
            }
            await performHardDelete(doc, 'employees');
        }

        // Query deleted submissions directly by deletedAt age index
        if (deletedCount < maxAllowedDeletes) {
            const subSnap = await db.collection('onboarding_submissions').where('deletedAt', '<=', thirtyDaysAgoIso).get();
            for (const doc of subSnap.docs) {
                if (deletedCount >= maxAllowedDeletes) {
                    console.log(`[CRON] Capped cleanup at ${deletedCount} deletes.`);
                    break;
                }
                await performHardDelete(doc, 'onboarding_submissions');
            }
        }

        // Query expired items in /recycle_bin and purge underlying entities + Storage + Auth (UDF-AUD-56 / UDF-AUD-227)
        if (deletedCount < maxAllowedDeletes) {
            const expiredBinSnap = await db.collection('recycle_bin').where('deletedAt', '<=', thirtyDaysAgoIso).get();
            for (const binDoc of expiredBinSnap.docs) {
                if (deletedCount >= maxAllowedDeletes) break;
                const binData = binDoc.data() || {};
                const iType = String(binData.itemType || '').toUpperCase();
                const origId = binData.originalId;
                const innerData = binData.data || {};
                try {
                    const isSafePrefixToken = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{3,}$/.test(v.trim()) && v.trim().toLowerCase() !== 'none';
                    if (iType === 'EMPLOYEE' && origId) {
                        const empTarget = isSafePrefixToken(origId) ? await db.collection('employees').doc(origId).get() : null;
                        if (empTarget && empTarget.exists) {
                            await performHardDelete(empTarget, 'employees', true);
                        } else {
                            const empIdVal = innerData.employeeId;
                            if (isSafePrefixToken(origId)) await bucket.deleteFiles({ prefix: `employees/${origId.trim()}/`, force: true }).catch(() => { });
                            if (isSafePrefixToken(empIdVal)) await bucket.deleteFiles({ prefix: `employees/${empIdVal.trim()}/`, force: true }).catch(() => { });
                        }
                    } else if (iType === 'SUBMISSION' && origId) {
                        const subTarget = isSafePrefixToken(origId) ? await db.collection('onboarding_submissions').doc(origId).get() : null;
                        if (subTarget && subTarget.exists) {
                            await performHardDelete(subTarget, 'onboarding_submissions', true);
                        } else if (isSafePrefixToken(origId)) {
                            await bucket.deleteFiles({ prefix: `onboarding/${origId.trim()}/`, force: true }).catch(() => { });
                        }
                    } else if (iType === 'STAFF' && origId) {
                        const cleanOrigId = String(origId).trim();
                        if (PROTECTED_ROOT_ADMIN_UIDS.has(cleanOrigId)) {
                            console.warn(`[CRON][SECURITY] Skipping protected root SuperAdmin recycle_bin entry ${cleanOrigId}`);
                            continue;
                        }
                        const [saSnap, uSnap] = await Promise.all([
                            db.collection('staff_accounts').doc(cleanOrigId).get(),
                            db.collection('users').doc(cleanOrigId).get()
                        ]);
                        const isProtectedStaff =
                            isProtectedSuperAdminData(innerData) ||
                            (saSnap.exists && isProtectedSuperAdminData(saSnap.data())) ||
                            (uSnap.exists && isProtectedSuperAdminData(uSnap.data()));
                        if (isProtectedStaff) {
                            console.warn(`[CRON][SECURITY] Skipping protected SuperAdmin recycle_bin entry ${cleanOrigId}`);
                            continue;
                        }
                        await admin.auth().deleteUser(cleanOrigId).catch(() => { });
                        if (saSnap.exists) await saSnap.ref.delete().catch(() => { });
                        if (uSnap.exists) await uSnap.ref.delete().catch(() => { });
                    } else if (iType === 'VACANCY' && origId) {
                        await db.collection('vacancies').doc(origId).delete().catch(() => { });
                    } else if (iType === 'INVITE' && origId) {
                        await db.collection('referral_invites').doc(origId).delete().catch(() => { });
                    } else if (iType === 'SITE' && origId) {
                        const vacSnap = await db.collection('vacancies').where('siteId', '==', origId).where('isDeleted', '==', true).get();
                        await Promise.all(vacSnap.docs.map(v => v.ref.delete().catch(() => { })));
                        if (isSafePrefixToken(origId)) {
                            await bucket.deleteFiles({ prefix: `site_assets/${origId.trim()}/`, force: true }).catch(() => { });
                        }
                    }
                } catch (purgeErr) {
                    console.warn(`[CRON] Non-fatal error purging recycle_bin item ${binDoc.id} (${iType}):`, purgeErr.message);
                }
                await binDoc.ref.delete().catch(() => { });
                deletedCount++;
            }
        }

        // Check portal config setting: autoDeleteAbandonedSubmissions
        const isAbandonedCleanupEnabled = portalCfg.autoDeleteAbandonedSubmissions === true;

        // Query abandoned pending onboarding submissions (>30 days inactive) if enabled in settings
        if (isAbandonedCleanupEnabled && deletedCount < maxAllowedDeletes) {
            const abandonedSnap1 = await db.collection('onboarding_submissions')
                .where('status', '==', 'Pending Review')
                .where('timestamp', '<=', thirtyDaysAgoIso)
                .get();
            for (const doc of abandonedSnap1.docs) {
                if (deletedCount >= maxAllowedDeletes) break;
                console.log(`[CRON] Cleaning up abandoned onboarding submission (Pending Review) ${doc.id}`);
                await performHardDelete(doc, 'onboarding_submissions', true);
            }

            if (deletedCount < maxAllowedDeletes) {
                const abandonedSnap2 = await db.collection('onboarding_submissions')
                    .where('status', '==', 'Pending')
                    .where('submittedAt', '<=', thirtyDaysAgoIso)
                    .get();
                for (const doc of abandonedSnap2.docs) {
                    if (deletedCount >= maxAllowedDeletes) break;
                    console.log(`[CRON] Cleaning up abandoned onboarding submission (Pending) ${doc.id}`);
                    await performHardDelete(doc, 'onboarding_submissions', true);
                }
            }
        } else if (!isAbandonedCleanupEnabled) {
            console.log('[CRON] Abandoned submissions cleanup is disabled in Portal Settings.');
        }

        console.log(`[CRON] Finished cleanup. Hard deleted ${deletedCount} records.`);
    } catch (globalErr) {
        console.error('[CRON] Global error during cleanup:', globalErr);
    }
    return null;
});

// Runs every night at 00:30 IST to automatically relieve employees whose notice period has concluded (IMP-9)
exports.processNoticePeriodExitsCron = onSchedule({
    schedule: "30 0 * * *",
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 300
}, async (event) => {
    console.log('[CRON: processNoticePeriodExitsCron] Starting notice period exit check...');
    const db = admin.firestore();
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

    // #535: Parse Firestore Timestamps, Date objects, ISO strings (with or without TZ offset), and DD/MM/YYYY strictly in IST (Asia/Kolkata)
    const toIstYmd = (raw) => {
        if (!raw) return null;
        if (typeof raw?.toDate === 'function') {
            const d = raw.toDate();
            return isNaN(d.getTime()) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
        }
        if (raw instanceof Date) {
            return isNaN(raw.getTime()) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(raw);
        }
        const str = String(raw).trim();
        if (!str) return null;

        // Date-only YYYY-MM-DD
        const isoDateOnly = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (isoDateOnly) {
            const [, y, m, d] = isoDateOnly;
            const mm = m.padStart(2, '0');
            const dd = d.padStart(2, '0');
            const parsed = new Date(`${y}-${mm}-${dd}T00:00:00+05:30`);
            if (!isNaN(parsed.getTime()) &&
                new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed) === `${y}-${mm}-${dd}`) {
                return `${y}-${mm}-${dd}`;
            }
            return null;
        }

        // DD/MM/YYYY or DD-MM-YYYY
        const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
        if (dmyMatch) {
            const [, d, m, y] = dmyMatch;
            const mm = m.padStart(2, '0');
            const dd = d.padStart(2, '0');
            const parsed = new Date(`${y}-${mm}-${dd}T00:00:00+05:30`);
            if (!isNaN(parsed.getTime()) &&
                new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed) === `${y}-${mm}-${dd}`) {
                return `${y}-${mm}-${dd}`;
            }
            return null;
        }

        // Full ISO datetime (e.g. UTC 'Z' or '+05:30') converted strictly in Asia/Kolkata
        const parsed = new Date(str);
        if (!isNaN(parsed.getTime())) {
            return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed);
        }
        return null;
    };

    try {
        const snap = await db.collection('employees')
            .where('resignationStatus', '==', 'Notice Period')
            .get();

        if (snap.empty) {
            console.log('[CRON: processNoticePeriodExitsCron] No employees on Notice Period.');
            return null;
        }

        let processedCount = 0;
        for (const doc of snap.docs) {
            try {
                const data = doc.data() || {};
                const relievingDate = data.pendingRelievingDate || data.relievingDate;
                if (!relievingDate) continue;

                const relDateStr = toIstYmd(relievingDate);
                if (!relDateStr) {
                    console.warn(`[CRON: processNoticePeriodExitsCron] Skipping ${doc.id} due to unparseable relievingDate:`, relievingDate);
                    continue;
                }
                if (relDateStr <= todayStr) {
                    console.log(`[CRON: processNoticePeriodExitsCron] Notice period completed for ${data.applicantName || doc.id} (Relieving Date: ${relDateStr}). Relieving...`);

                    const batch = db.batch();
                    const prevSiteId = data.currentSiteId || data.siteId || data.lastSiteId || '';
                    batch.update(doc.ref, {
                        isActive: false,
                        status: 'Relieved',
                        isRelieved: true,
                        ...(prevSiteId ? { lastSiteId: prevSiteId } : {}),
                        currentSiteId: null,
                        assignedSiteIds: [],
                        activeAssignments: [],
                        resignationStatus: 'Relieved',
                        relievingDate: relDateStr,
                        relievingReason: data.relievingReason || 'Notice Period Completed',
                        relievingRemarks: 'Automated midnight exit upon notice period completion',
                        relievedAt: admin.firestore.FieldValue.serverTimestamp()
                    });

                    // Sync to onboarding_submissions
                    const subSnap = await resolveSubmissionDocAdmin(db, data.employeeId, doc.id);
                    if (subSnap && subSnap.exists) {
                        batch.update(subSnap.ref, {
                            isActive: false,
                            status: 'Relieved',
                            isRelieved: true,
                            ...(prevSiteId ? { lastSiteId: prevSiteId } : {}),
                            currentSiteId: null,
                            assignedSiteIds: [],
                            activeAssignments: [],
                            relievingDate: relDateStr,
                            relievingReason: data.relievingReason || 'Notice Period Completed',
                            relievingRemarks: 'Automated midnight exit upon notice period completion'
                        });
                    }

                    // Sync corresponding resignation record to isProcessed: true
                    try {
                        const lookupIds = [data.employeeId, doc.id].filter(Boolean);
                        if (lookupIds.length > 0) {
                            const resSnap = await db.collection('resignations')
                                .where('employeeId', 'in', lookupIds)
                                .where('status', '==', 'Approved')
                                .where('isProcessed', '==', false)
                                .get();
                            resSnap.forEach(rDoc => {
                                batch.update(rDoc.ref, {
                                    isProcessed: true,
                                    updatedAt: admin.firestore.FieldValue.serverTimestamp()
                                });
                            });
                        }
                    } catch (resErr) {
                        console.warn(`[CRON: processNoticePeriodExitsCron] Could not mark resignation processed:`, resErr.message);
                    }

                    // Append audit log
                    const auditRef = db.collection('audit_logs').doc();
                    batch.set(auditRef, {
                        action: 'RESIGNATION_NOTICE_EXIT',
                        actionType: 'STATUS_CHANGE',
                        module: 'RESIGNATIONS',
                        targetModule: 'RESIGNATIONS',
                        targetId: doc.id,
                        actorId: 'system_cron',
                        actorName: 'System (processNoticePeriodExitsCron)',
                        details: `Notice period completed on ${relDateStr}. Auto-relieved employee ${data.applicantName || data.employeeId} (${doc.id}).`,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });

                    await batch.commit();

                    // #535: Disable Firebase Auth account and revoke refresh tokens ONLY AFTER Firestore commit succeeds
                    const linkedUid = data.linkedUid || data.uid;
                    if (linkedUid && linkedUid !== 'none' && linkedUid.length > 5) {
                        try {
                            await admin.auth().updateUser(linkedUid, { disabled: true });
                            await admin.auth().revokeRefreshTokens(linkedUid);
                        } catch (authErr) {
                            console.warn(`[CRON: processNoticePeriodExitsCron] Could not disable auth for ${linkedUid}:`, authErr.message);
                        }
                    }

                    processedCount++;
                }
            } catch (empErr) {
                console.error(`[CRON: processNoticePeriodExitsCron] Failed processing employee ${doc.id}:`, empErr);
            }
        }

        console.log(`[CRON: processNoticePeriodExitsCron] Successfully auto-relieved ${processedCount} employees.`);
    } catch (err) {
        console.error('[CRON: processNoticePeriodExitsCron] Error processing notice period exits:', err);
    }
    return null;
});

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY PROFILE CLAIM (AUTOMATED)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * claimEmployeeProfile
 * Authenticated callable that verifies a legacy employee's identity
 * and links their current Google account (UID) to the legacy record.
 * 
 * Input: { employeeId: string, verificationData: object }
 * Returns: { success: true, submissionId?: string, employeeName: string, legacyData: object }
 */
exports.claimEmployeeProfile = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication session is required to claim an employee profile.');
    }
    const { employeeId, verificationData } = request.data || {};
    const db = admin.firestore();

    const currentUid = request.auth.uid;
    const token = request.auth.token || {};
    const isGoogleSession = token.firebase?.sign_in_provider === 'google.com';
    const currentEmail = (token.email_verified === true && token.email) ? token.email : '';

    if (!employeeId || !verificationData) {
        throw new functions.https.HttpsError('invalid-argument', 'Employee ID and verification data are required.');
    }

    const trimmedId = String(employeeId).trim();

    try {
        await assertPortalWritable(db, false);

        // 1. Load admin's legacy claim configuration BEFORE incrementing rate-limit attempts (UDF-AUD-192)
        const configSnap = await db.collection('settings').doc('legacy_claim_config').get();
        if (!configSnap.exists || !configSnap.data().enabled) {
            throw new functions.https.HttpsError('failed-precondition', 'Profile claim feature is currently disabled. Please contact HR.');
        }
        const config = configSnap.data();
        let metrics = config.verificationMetrics;
        if (!Array.isArray(metrics) || metrics.length === 0) {
            metrics = ['aadhaar', 'dob', 'phone']; // Fallback safe metrics
        }

        // 2. SECURITY CHECK: Is this verified Google account already linked to ANY employee or submission?
        if (isGoogleSession && currentUid) {
            const [empSnap, subSnap] = await Promise.all([
                db.collection('employees').where('linkedUid', '==', currentUid).limit(1).get(),
                db.collection('onboarding_submissions').where('linkedUid', '==', currentUid).limit(1).get()
            ]);

            if (!empSnap.empty || !subSnap.empty) {
                throw new functions.https.HttpsError('already-exists', 'This Google account is already associated with an employee profile. Please login to the Main Portal instead.');
            }
        }

        const normalize = (s) => String(s || '').replace(/[\s\-\/\.]/g, '').toLowerCase();
        const parseDateToYMD = (dateStr) => {
            if (!dateStr) return null;
            const clean = String(dateStr).trim();
            if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
            const dmyMatch = clean.match(/^(\d{1,2})[-/\.](\d{1,2})[-/\.](\d{4})$/);
            if (dmyMatch) {
                const [_, d, m, y] = dmyMatch;
                return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
            }
            const ymdMatch = clean.match(/^(\d{4})[-/\.](\d{1,2})[-/\.](\d{1,2})$/);
            if (ymdMatch) {
                const [_, y, m, d] = ymdMatch;
                return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
            }
            return null;
        };

        // 3. Enforce IP rate limit BEFORE querying legacy_employee_imports to prevent ID enumeration (UDF-F10)
        const claimIp = resolveClientIp(request);
        const claimRl = await checkDistributedRateLimit(db, `claim_ip_${claimIp}`, 10, 60 * 1000);
        if (!claimRl.allowed) {
            throw new functions.https.HttpsError('resource-exhausted', 'Too many claim attempts from this network. Please wait a minute.');
        }

        const normalizedEmpId = trimmedId.toUpperCase();
        let legacySnap = await db.collection('legacy_employee_imports')
            .where('employeeId', '==', normalizedEmpId)
            .limit(1)
            .get();

        if (legacySnap.empty && normalizedEmpId !== trimmedId) {
            legacySnap = await db.collection('legacy_employee_imports')
                .where('employeeId', '==', trimmedId)
                .limit(1)
                .get();
        }

        if (legacySnap.empty) {
            throw new functions.https.HttpsError('not-found', 'No profile found with this Employee ID. Please check the ID or contact HR.');
        }

        const legacyDoc = legacySnap.docs[0];
        const legacyData = legacyDoc.data();

        // Check existing claim lock status
        if (legacyData.claimed === true && legacyData.claimedByUid && legacyData.claimedByUid !== currentUid) {
            throw new functions.https.HttpsError('already-exists', 'This profile has already been claimed by another account. Please contact HR.');
        }

        // Check daily attempt lock (allows up to 3 failed attempts; 4th is locked — UDF-AUD-17)
        const attemptsSnap = await db.collection('_auth_attempts').doc(`claim_${normalizedEmpId}`).get();
        if (attemptsSnap.exists) {
            const ad = attemptsSnap.data() || {};
            const nowMs = Date.now();
            if (ad.lockedUntil && ad.lockedUntil > nowMs) {
                throw new functions.https.HttpsError('resource-exhausted', 'Maximum claim attempts (3) exceeded for this ID today. Please try again tomorrow or contact HR.');
            }
        }

        // 4. Verify ALL enabled metrics without leaking which single metric failed (no field oracle — UDF-AUD-17)
        let allMetricsMatch = true;
        for (const metric of metrics) {
            let storedValue = '';
            if (metric === 'phone') storedValue = legacyData.phoneNumber;
            else if (metric === 'aadhaar') storedValue = legacyData.aadhaarNumber;
            else if (metric === 'pan') storedValue = legacyData.panNumber;
            else if (metric === 'bankAccount') storedValue = legacyData.bankAccountNumber;
            else if (metric === 'fatherName') storedValue = legacyData.fatherName;
            else if (metric === 'dob') storedValue = legacyData.dateOfBirth;

            const providedValue = verificationData[metric];

            if (!storedValue) {
                console.warn(`[LEGACY] Missing metric ${metric} in stored record for ${trimmedId}. Failing closed for security (Finding 42).`);
                throw new functions.https.HttpsError(
                    'failed-precondition',
                    'Your legacy profile record is missing required verification data. For your security, please contact HR to claim your account.'
                );
            }

            if (metric === 'dob') {
                const sYMD = parseDateToYMD(storedValue);
                const pYMD = parseDateToYMD(providedValue);
                if (!sYMD || !pYMD || sYMD !== pYMD) {
                    allMetricsMatch = false;
                }
            } else if (metric === 'bankAccount') {
                const normStored = normalize(storedValue);
                const normProvided = normalize(providedValue);
                const isMatch = normStored === normProvided || (normProvided.length >= 4 && normStored.endsWith(normProvided));
                if (!isMatch) {
                    allMetricsMatch = false;
                }
            } else if (!providedValue || normalize(storedValue) !== normalize(providedValue)) {
                allMetricsMatch = false;
            }
        }

        if (!allMetricsMatch) {
            const isLockedNow = await checkClaimDailyAttempts(db, normalizedEmpId);
            if (isLockedNow) {
                throw new functions.https.HttpsError('resource-exhausted', 'Maximum claim attempts (3) exceeded for this ID today. Please try again tomorrow or contact HR.');
            }
            throw new functions.https.HttpsError('permission-denied', 'Verification failed. One or more entered details do not match our records.');
        }

        // Clear daily failed attempts counter upon successful verification
        await clearClaimDailyAttempts(db, normalizedEmpId);

        // 5. Record claim initiation WITHOUT marking claimed: true prematurely before /join submission (UDF-AUD-51)
        const existingSubSnap = await db.collection('onboarding_submissions')
            .where('employeeId', '==', normalizedEmpId)
            .limit(1)
            .get();
        const submissionId = existingSubSnap.empty ? null : existingSubSnap.docs[0].id;
        const tokenUid = submissionId || normalizedEmpId;

        await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(legacyDoc.ref);
            const freshData = freshSnap.exists ? (freshSnap.data() || {}) : {};
            if (freshData.claimed === true && freshData.claimedByUid && freshData.claimedByUid !== currentUid) {
                throw new functions.https.HttpsError('already-exists', 'This profile has already been claimed by another account. Please contact HR.');
            }
            tx.update(legacyDoc.ref, {
                claimInitiatedAt: new Date().toISOString(),
                claimSessionUid: tokenUid,
                claimedByUid: currentUid || '',
                linkedEmail: currentEmail || ''
            });
        });

        console.log(`[LEGACY] Profile ${trimmedId} identity verified for UID ${currentUid}`);

        // Mint custom token without spoofing authProvider: 'google' for non-Google callers (UDF-AUD-17)
        const customToken = await admin.auth().createCustomToken(tokenUid, {
            portal: 'employee',
            portalType: 'employee',
            portalId: tokenUid,
            authProvider: isGoogleSession ? 'google' : 'legacy_claim',
            isLegacyClaim: true,
            ...(isGoogleSession && currentEmail ? { verifiedGoogleEmail: currentEmail } : {})
        });

        return {
            success: true,
            id: legacyDoc.id,
            legacyImportId: legacyDoc.id,
            token: customToken,
            submissionId: submissionId,
            employeeName: legacyData.fullName || '',
            legacyData: {
                ...legacyData,
                // Ensure rawData or flat fields are returned for auto-fill
                fullName: legacyData.fullName,
                phoneNumber: legacyData.phoneNumber,
                aadhaarNumber: legacyData.aadhaarNumber,
                panNumber: legacyData.panNumber,
                dateOfBirth: legacyData.dateOfBirth,
                fatherName: legacyData.fatherName,
                designation: legacyData.designation,
                location: legacyData.location,
            }
        };
    } catch (err) {
        if (err.code) throw err; // Re-throw HttpsErrors
        console.error('[LEGACY] Claim error:', err);
        throw new functions.https.HttpsError('internal', 'Internal error during profile claim.');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// SYSTEM USAGE & MONITORING API
// ─────────────────────────────────────────────────────────────────────────────

exports.getSystemMetrics = secureOnCall(async (request) => {
    // Only allow authenticated users
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Access denied.');
    }
    if (request.auth.token && request.auth.token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }

    const db = admin.firestore();
    const callerUid = request.auth.uid;
    const token = request.auth.token || {};

    try {
        // Strictly SuperAdmin via live Firestore authorization (remove type === 'Admin')
        const authz = await resolveStaffAuthz(db, callerUid, token);
        if (!authz.isSuperAdmin) {
            throw new functions.https.HttpsError('permission-denied', 'Access denied. Super Administrator privileges required.');
        }

        // Obtain GCP Google Auth client for Stackdriver Monitoring
        const { GoogleAuth } = require('google-auth-library');
        const auth = new GoogleAuth({
            scopes: ['https://www.googleapis.com/auth/monitoring.read']
        });

        let client;
        let projectId = 'hr-portal-unique-delta';
        let accessToken = '';

        try {
            client = await auth.getClient();
            projectId = await auth.getProjectId() || projectId;
            const tokenResponse = await client.getAccessToken();
            accessToken = tokenResponse.token || '';
        } catch (authErr) {
            console.warn('[METRICS] Failed to obtain GCP credentials, returning mock/fallback data for development:', authErr.message);
            // Graceful fallback for local emulator development
            return {
                isMock: true,
                reads: 1845,
                writes: 232,
                deletes: 12,
                storageBytes: 154 * 1024 * 1024,
                storageUploads: 45,
                storageDownloads: 112,
                storageEgress: 24 * 1024 * 1024,
                invocations: 850,
                buildMinutes: 12.5,
                containerStorage: 310 * 1024 * 1024
            };
        }

        const now = new Date();
        const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0));
        const startTime = startOfToday.toISOString();
        const endTime = now.toISOString();

        // Helper function for sum queries
        const getMetricCount = async (metricType) => {
            const url = `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries?filter=metric.type="${metricType}"&interval.startTime=${startTime}&interval.endTime=${endTime}`;
            try {
                const res = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) });
                if (!res.ok) return 0;
                const data = await res.json();
                let sum = 0;
                if (data.timeSeries) {
                    for (const ts of data.timeSeries) {
                        if (ts.points) {
                            for (const p of ts.points) {
                                if (p.value && p.value.int64Value !== undefined) {
                                    sum += parseInt(p.value.int64Value, 10);
                                } else if (p.value && p.value.doubleValue !== undefined) {
                                    sum += p.value.doubleValue;
                                }
                            }
                        }
                    }
                }
                return sum;
            } catch (e) {
                console.error(`Error querying metric ${metricType}:`, e);
                return 0;
            }
        };

        // Helper for latest value gauge queries (e.g. storage size)
        const getLatestMetricValue = async (metricType) => {
            const url = `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries?filter=metric.type="${metricType}"&interval.startTime=${startTime}&interval.endTime=${endTime}`;
            try {
                const res = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15000) });
                if (!res.ok) return 0;
                const data = await res.json();
                if (data.timeSeries && data.timeSeries[0] && data.timeSeries[0].points && data.timeSeries[0].points[0]) {
                    const val = data.timeSeries[0].points[0].value;
                    if (val.int64Value !== undefined) return parseInt(val.int64Value, 10);
                    if (val.doubleValue !== undefined) return val.doubleValue;
                }
                return 0;
            } catch (e) {
                console.error(`Error querying gauge ${metricType}:`, e);
                return 0;
            }
        };

        const [reads, writes, deletes, storageBytes, executions, egress] = await Promise.all([
            getMetricCount('firestore.googleapis.com/document/read_count'),
            getMetricCount('firestore.googleapis.com/document/write_count'),
            getMetricCount('firestore.googleapis.com/document/delete_count'),
            getLatestMetricValue('storage.googleapis.com/storage/total_bytes'),
            getMetricCount('cloudfunctions.googleapis.com/function/execution_count'),
            getMetricCount('storage.googleapis.com/storage/sent_bytes_count')
        ]);

        return {
            isMock: false,
            reads: reads || 0,
            writes: writes || 0,
            deletes: deletes || 0,
            storageBytes: storageBytes || 0,
            storageUploads: null,
            storageDownloads: null,
            storageEgress: egress || 0,
            invocations: executions || 0,
            buildMinutes: null,
            containerStorage: null
        };

    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('getSystemMetrics failed:', error);
        throw new functions.https.HttpsError('internal', 'Failed to retrieve system metrics.');
    }
});

// Secure check for employee status during Forgot Password flow with distributed Firestore rate-limiting (Finding 3 / UDF-AUD-331)
exports.checkForgotPasswordEmployeeStatus = secureOnCall(async (request) => {
    const db = admin.firestore();
    const cleanIp = resolveClientIp(request);

    const rl = await checkDistributedRateLimit(db, `forgot_${cleanIp}`, 10, 60 * 1000);
    if (!rl.allowed) {
        console.warn(`[checkForgotPasswordEmployeeStatus] Rate limit exceeded for IP: ${cleanIp}`);
        throw new functions.https.HttpsError('resource-exhausted', 'Too many lookup requests. Please wait a minute before trying again.');
    }

    const { employeeId } = request.data || {};
    if (!employeeId || typeof employeeId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Missing employeeId');
    }

    try {
        const trimmedId = employeeId.trim().toUpperCase();
        // #548: Normalize status check and return generic non-enumerating response so callers cannot probe Employee ID existence/status
        const empDoc = await resolveEmployeeDocAdmin(db, trimmedId);
        if (empDoc && empDoc.exists) {
            const data = empDoc.data() || {};
            const statusLower = String(data.status || '').toLowerCase().trim();
            const isEligible = data.isActive !== false &&
                data.isRelieved !== true &&
                data.isDisabled !== true &&
                data.isBlocked !== true &&
                statusLower !== 'relieved' &&
                statusLower !== 'terminated' &&
                statusLower !== 'rejected' &&
                !data.deletedAt;
            if (!isEligible) {
                console.log(`[checkForgotPasswordEmployeeStatus] Non-eligible ID checked: ${trimmedId}`);
            }
        }
        return {
            exists: true,
            isActive: true
        };
    } catch (error) {
        console.error('checkForgotPasswordEmployeeStatus failed:', error);
        throw new functions.https.HttpsError('internal', 'Internal error occurred.');
    }
});

exports.resolveUsernameToEmail = secureOnCall(async (request) => {
    const db = admin.firestore();
    const cleanIp = resolveClientIp(request);

    const rl = await checkDistributedRateLimit(db, `resolve_${cleanIp}`, 10, 60 * 1000);
    if (!rl.allowed) {
        console.warn(`[resolveUsernameToEmail] Rate limit exceeded for IP: ${cleanIp}`);
        throw new functions.https.HttpsError('resource-exhausted', 'Too many lookup requests. Please wait a minute before trying again.');
    }

    const { username, portalType } = request.data || {};
    if (!username || typeof username !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Missing or invalid username');
    }

    const cleanUsername = username.trim();
    const lowerUsername = cleanUsername.toLowerCase();

    const isStaffEnabled = (data = {}) => data.isDisabled !== true && data.isActive !== false;

    try {
        let foundEmail = null;

        if (portalType === 'management') {
            for (const colName of ['staff_accounts', 'users']) {
                if (foundEmail) break;
                let snap = await db.collection(colName).where('usernameLower', '==', lowerUsername).limit(1).get();
                if (snap.empty) {
                    snap = await db.collection(colName).where('username', 'in', [cleanUsername, lowerUsername]).limit(1).get();
                }
                if (!snap.empty) {
                    const data = snap.docs[0].data() || {};
                    if (isStaffEnabled(data)) {
                        foundEmail = data.email;
                    }
                }
            }
            // #546: Removed 5,000-read unindexed collection scan fallback to prevent read-amplification DoS
        } else if (portalType === 'employee') {
            let empSnap = await db.collection('employees')
                .where('usernameLower', '==', lowerUsername)
                .limit(1).get();
            if (empSnap.empty) {
                empSnap = await db.collection('employees')
                    .where('username', 'in', [cleanUsername, lowerUsername])
                    .limit(1).get();
            }
            if (!empSnap.empty) {
                const data = empSnap.docs[0].data() || {};
                if (data.isActive !== false && data.isRelieved !== true && data.isDisabled !== true) {
                    foundEmail = data.email;
                }
            }
        }

        return { email: foundEmail || null };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) {
            throw error;
        }
        console.error('Error in resolveUsernameToEmail:', error);
        throw new functions.https.HttpsError('internal', 'Internal error resolving username.');
    }
});

// Secure server-side referral counter increments with distributed IP rate-limiting (Finding 2 / UDF-AUD-12)
exports.recordReferralMetricServer = secureOnCall(async (request) => {
    const { refId, metric, submissionId } = request.data || {};
    if (!refId || typeof refId !== 'string' || !metric || typeof metric !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Missing refId or metric.');
    }

    const cleanRefId = refId.trim();
    if (!/^[a-zA-Z0-9_-]{3,128}$/.test(cleanRefId)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid refId format.');
    }

    const allowedMetrics = ['clicks', 'starts', 'joined'];
    if (!allowedMetrics.includes(metric)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid referral metric.');
    }

    // #496: joined metric requires authentication AND a real, uncounted submission owned by the caller
    if (metric === 'joined') {
        if (!request.auth) {
            throw new functions.https.HttpsError('unauthenticated', 'Authentication required to record referral join.');
        }
        if (!submissionId || typeof submissionId !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(submissionId.trim())) {
            throw new functions.https.HttpsError('invalid-argument', 'A valid submissionId is required to record referral join.');
        }
    }

    const db = admin.firestore();
    await assertPortalWritable(db, Boolean(request.auth?.token?.isSuperAdmin));
    const cleanIp = resolveClientIp(request);

    const rl = await checkDistributedRateLimit(db, `ref_${cleanIp}_${metric}`, 20, 60 * 1000);
    if (!rl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Rate limit exceeded. Please wait a moment.');
    }

    try {
        const docRef = db.collection('referral_invites').doc(cleanRefId);

        if (metric === 'joined') {
            const cleanSubId = submissionId.trim();
            const subRef = db.collection('onboarding_submissions').doc(cleanSubId);
            const receiptRef = db.collection('_referral_join_receipts').doc(cleanSubId);
            const callerUid = request.auth.uid;

            await db.runTransaction(async (tx) => {
                const [docSnap, subSnap, receiptSnap] = await Promise.all([
                    tx.get(docRef),
                    tx.get(subRef),
                    tx.get(receiptRef)
                ]);
                if (!docSnap.exists) {
                    throw new functions.https.HttpsError('not-found', 'Referral invite not found.');
                }
                const invData = docSnap.data() || {};
                if (invData.isDeleted === true || invData.status !== 'Active') {
                    throw new functions.https.HttpsError('failed-precondition', 'Referral invite is no longer active.');
                }
                if (!subSnap.exists) {
                    throw new functions.https.HttpsError('not-found', 'Referenced submission not found.');
                }
                const subData = subSnap.data() || {};
                if (subData.inviteId !== cleanRefId) {
                    throw new functions.https.HttpsError('failed-precondition', 'Submission is not linked to this referral invite.');
                }
                const ownsSubmission = subData.ownerUid === callerUid || subData.linkedUid === callerUid || subData.uid === callerUid;
                if (!ownsSubmission) {
                    throw new functions.https.HttpsError('permission-denied', 'You are not the owner of this submission.');
                }
                if (receiptSnap.exists) {
                    return; // Already counted — idempotent no-op
                }
                tx.set(receiptRef, {
                    refId: cleanRefId,
                    submissionId: cleanSubId,
                    uid: callerUid,
                    createdAt: admin.firestore.FieldValue.serverTimestamp()
                });
                tx.update(docRef, { joined: admin.firestore.FieldValue.increment(1) });
            });
            return { success: true };
        }

        const docSnap = await docRef.get();
        if (!docSnap.exists) {
            throw new functions.https.HttpsError('not-found', 'Referral invite not found.');
        }

        const invData = docSnap.data() || {};
        if (invData.isDeleted === true || invData.status !== 'Active') {
            throw new functions.https.HttpsError('failed-precondition', 'Referral invite is no longer active.');
        }

        let updateData = {};
        if (metric === 'clicks') {
            updateData.clicks = admin.firestore.FieldValue.increment(1);
        } else if (metric === 'starts') {
            updateData.starts = admin.firestore.FieldValue.increment(1);
            updateData.started = admin.firestore.FieldValue.increment(1);
        }

        await docRef.update(updateData);
        return { success: true };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('[recordReferralMetricServer] Error:', error);
        throw new functions.https.HttpsError('internal', 'Failed to update referral metric.');
    }
});

// Sync staff Google Login UID to Firestore staff_accounts collection (Finding 10)
exports.syncStaffGoogleLogin = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated');
    }
    const uid = request.auth.uid;
    const email = (request.auth.token.email || '').toLowerCase().trim();
    if (!email) {
        throw new functions.https.HttpsError('invalid-argument', 'No email associated with auth token');
    }

    // #500: Enforce verified Google sign-in provider
    if (request.auth.token?.firebase?.sign_in_provider !== 'google.com') {
        throw new functions.https.HttpsError('permission-denied', 'A valid Google sign-in session is required.');
    }
    if (request.auth.token.email_verified !== true) {
        throw new functions.https.HttpsError('failed-precondition', 'Google account email must be verified.');
    }

    try {
        const db = admin.firestore();
        const staffRef = db.collection('staff_accounts').doc(uid);
        const directSnap = await staffRef.get();
        if (directSnap.exists) {
            return { success: true, message: 'Already synced' };
        }

        // Look for staff account matching this email and migrate atomically inside a transaction (#500)
        const staffQuery = await db.collection('staff_accounts').where('email', '==', email).limit(1).get();
        if (!staffQuery.empty) {
            const origRef = staffQuery.docs[0].ref;
            const origId = staffQuery.docs[0].id;
            let didMigrate = false;
            await db.runTransaction(async (tx) => {
                const [freshNew, freshOrig] = await Promise.all([tx.get(staffRef), tx.get(origRef)]);
                if (freshNew.exists || !freshOrig.exists) return;
                const originalData = freshOrig.data() || {};
                if (originalData.isDisabled === true || originalData.isActive === false || !!originalData.deletedAt) {
                    throw new functions.https.HttpsError('permission-denied', 'Account is disabled');
                }
                tx.set(staffRef, {
                    ...originalData,
                    id: uid,
                    googleUid: uid,
                    originalDocId: origId,
                    syncedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                if (origId !== uid) {
                    tx.delete(origRef);
                }
                didMigrate = true;
            });
            if (didMigrate && origId !== uid) {
                // M-13 / LOW-02: Swap migrated origId -> uid inside settings/sites only when migration committed
                const sitesRef = db.collection('settings').doc('sites');
                await db.runTransaction(async (tx) => {
                    const sitesSnap = await tx.get(sitesRef);
                    if (!sitesSnap.exists) return;
                    const siteList = Array.isArray(sitesSnap.data()?.sites) ? sitesSnap.data().sites : [];
                    let modified = false;
                    const updatedSites = siteList.map(s => {
                        if (!s) return s;
                        let supIds = Array.isArray(s.supervisorIds) ? s.supervisorIds.map(id => id === origId ? uid : id) : s.supervisorIds;
                        if (Array.isArray(supIds)) supIds = Array.from(new Set(supIds));
                        const supId = s.supervisorId === origId ? uid : s.supervisorId;
                        if (supId !== s.supervisorId || JSON.stringify(supIds) !== JSON.stringify(s.supervisorIds)) {
                            modified = true;
                            return { ...s, supervisorId: supId, ...(supIds !== undefined ? { supervisorIds: supIds } : {}) };
                        }
                        return s;
                    });
                    if (modified) tx.update(sitesRef, { sites: updatedSites });
                }).catch(() => { });
                invalidateServerCache('doc:settings/sites');
                await admin.auth().revokeRefreshTokens(origId).catch(() => { });
            }
            return { success: true, syncedUid: uid };
        }

        // Also check users collection for SuperAdmins
        const userQuery = await db.collection('users').where('email', '==', email).limit(1).get();
        if (!userQuery.empty) {
            const origRef = userQuery.docs[0].ref;
            const origId = userQuery.docs[0].id;
            const newRef = db.collection('users').doc(uid);
            let didMigrate = false;
            await db.runTransaction(async (tx) => {
                const [freshNew, freshOrig] = await Promise.all([tx.get(newRef), tx.get(origRef)]);
                if (freshNew.exists || !freshOrig.exists) return;
                const userData = freshOrig.data() || {};
                if (userData.isDisabled === true || userData.isActive === false || !!userData.deletedAt) {
                    throw new functions.https.HttpsError('permission-denied', 'Account is disabled');
                }
                tx.set(newRef, {
                    ...userData,
                    googleUid: uid,
                    originalDocId: origId,
                    syncedAt: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                if (origId !== uid) {
                    tx.delete(origRef);
                }
                didMigrate = true;
            });
            if (didMigrate && origId !== uid) {
                // M-13: Swap migrated origId -> uid inside settings/sites supervisorId/supervisorIds
                const sitesRef = db.collection('settings').doc('sites');
                await db.runTransaction(async (tx) => {
                    const sitesSnap = await tx.get(sitesRef);
                    if (!sitesSnap.exists) return;
                    const siteList = Array.isArray(sitesSnap.data()?.sites) ? sitesSnap.data().sites : [];
                    let modified = false;
                    const updatedSites = siteList.map(s => {
                        if (!s) return s;
                        let supIds = Array.isArray(s.supervisorIds) ? s.supervisorIds.map(id => id === origId ? uid : id) : s.supervisorIds;
                        if (Array.isArray(supIds)) supIds = Array.from(new Set(supIds));
                        const supId = s.supervisorId === origId ? uid : s.supervisorId;
                        if (supId !== s.supervisorId || JSON.stringify(supIds) !== JSON.stringify(s.supervisorIds)) {
                            modified = true;
                            return { ...s, supervisorId: supId, ...(supIds !== undefined ? { supervisorIds: supIds } : {}) };
                        }
                        return s;
                    });
                    if (modified) tx.update(sitesRef, { sites: updatedSites });
                }).catch(() => { });
                invalidateServerCache('doc:settings/sites');
                await admin.auth().revokeRefreshTokens(origId).catch(() => { });
            }
            return { success: true, syncedUid: uid };
        }

        return { success: false, message: 'No matching staff account found by email' };
    } catch (err) {
        if (err instanceof functions.https.HttpsError) throw err;
        console.error('Error in syncStaffGoogleLogin:', err);
        throw new functions.https.HttpsError('internal', err.message || 'Error syncing staff Google account');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// STORAGE — SIGNED UPLOAD URL (Replaces complex storage.rules ownership checks)
// Context-aware: checks only what is relevant to the caller's page/context.
// No 2-query limit — this runs in Node.js with full Firestore access.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * getUploadUrl
 * Called by the client BEFORE uploading a file. Validates ownership based on
 * context, then returns a short-lived (15 min) signed upload URL.
 *
 * Request data:
 *   context      — "onboarding" | "employee" | "admin" | "profile"
 *   storagePath  — full path where file will be stored e.g. "onboarding/UDF-202410-0042/aadhaar/1234_file.jpg"
 *   contentType  — MIME type e.g. "image/jpeg" or "application/pdf"
 *   fileSize     — size in bytes (must be <= 10MB)
 */
exports.getUploadUrl = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to upload files.');
    }

    const { context, storagePath, contentType, fileSize, correctionToken, correctionSessionToken } = request.data || {};
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const verifiedEmail = (token.email_verified === true && token.email) ? token.email.toLowerCase().trim() : '';

    const db = admin.firestore();
    // M-11: Always check live Firestore SuperAdmin status instead of trusting stale JWT claim during portal lock
    let isSuperAdminCaller = false;
    const pcSnap = await getCachedServerDoc(db, 'settings/portal_config', 15000);
    const pc = pcSnap.exists ? (pcSnap.data() || {}) : {};
    if (pc.manualEmergencyLock === true || pc.manualReadOnly === true || pc.blockUploadsOnLimit === true) {
        const staffAuthz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true }).catch(() => null);
        if (!staffAuthz?.isSuperAdmin) {
            throw new functions.https.HttpsError('failed-precondition', 'File uploads are temporarily paused by portal safeguards.');
        }
        isSuperAdminCaller = true;
    } else if (token.isSuperAdmin === true) {
        const staffAuthz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true }).catch(() => null);
        isSuperAdminCaller = Boolean(staffAuthz?.isSuperAdmin);
    }

    // ── Input Validation ──────────────────────────────────────────────────────
    if (!context || !storagePath || !contentType) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing required fields: context, storagePath, contentType.');
    }

    // 1. Enforce MIME Whitelist (strictly PDF and images, excluding SVG/HTML)
    let normalizedContentType = (contentType || '').toLowerCase().trim();
    if (normalizedContentType === 'image/jpg') normalizedContentType = 'image/jpeg';
    const ALLOWED_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];
    if (!ALLOWED_TYPES.includes(normalizedContentType)) {
        throw new functions.https.HttpsError('invalid-argument', 'File type not allowed. Permitted types: PDF, JPEG, PNG, WEBP.');
    }

    // 2. Enforce File Size Ceiling (Max 10MB, Min 1 byte)
    const MAX_SIZE = 10 * 1024 * 1024;
    if (!fileSize || typeof fileSize !== 'number' || fileSize <= 0 || fileSize > MAX_SIZE) {
        throw new functions.https.HttpsError('invalid-argument', 'File size must be specified and must not exceed 10MB.');
    }

    // 3. Prevent Path Traversal and Relative Traversal Attacks + #502/#506/#F1-C04 strict normalization
    const path = require('path');
    if (typeof storagePath !== 'string' || storagePath.includes('\\') || storagePath !== storagePath.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid storage path: backslashes and outer whitespace are prohibited.');
    }
    const normalizedPath = storagePath;
    if (
        !normalizedPath ||
        normalizedPath.includes('..') ||
        normalizedPath.includes('\0') ||
        normalizedPath.startsWith('/') ||
        normalizedPath.includes('//') ||
        path.normalize(normalizedPath).replace(/\\/g, '/') !== normalizedPath
    ) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid storage path: Path traversal is strictly prohibited.');
    }
    const fileExt = path.extname(normalizedPath).toLowerCase();
    const ALLOWED_EXTS_BY_MIME = {
        'application/pdf': ['.pdf'],
        'image/jpeg': ['.jpg', '.jpeg'],
        'image/png': ['.png'],
        'image/webp': ['.webp']
    };
    if (!fileExt || !(ALLOWED_EXTS_BY_MIME[normalizedContentType] || []).includes(fileExt)) {
        throw new functions.https.HttpsError('invalid-argument', 'File extension does not match the allowed content type (.pdf, .jpg, .jpeg, .png, .webp).');
    }

    // 4. Enforce Context-Specific Root Folder Namespacing & Block Disabled Accounts (preserving anonymous guest onboarding)
    const isAnonCaller = token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous';
    if (!isAnonCaller && token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }
    const pathParts = normalizedPath.split('/');
    const firstSegment = pathParts[0];
    const isBgvPath = firstSegment === 'employees' && pathParts[2] === 'bgv';
    const isDisciplinaryPath = firstSegment === 'employees' && (
        pathParts[2] === 'disciplinary' ||
        (pathParts[2] === 'requests' && pathParts[3] === 'disciplinary')
    );
    if (context === 'onboarding' && firstSegment !== 'onboarding') {
        throw new functions.https.HttpsError('invalid-argument', 'Onboarding uploads must reside under onboarding/.');
    }
    if (context === 'employee') {
        if (firstSegment !== 'employees') {
            throw new functions.https.HttpsError('invalid-argument', 'Employee uploads must reside under employees/.');
        }
        // F1-C03: Private /bgv/ and /disciplinary/ folders are strictly off-limits to employee context uploads
        if (isBgvPath || isDisciplinaryPath) {
            throw new functions.https.HttpsError('permission-denied', 'You do not have permission to upload to private BGV or disciplinary folders.');
        }
    }
    if (context === 'profile') {
        if (firstSegment !== 'profile' && firstSegment !== 'employees' && firstSegment !== 'staff_accounts') {
            throw new functions.https.HttpsError('invalid-argument', 'Profile uploads must reside under profile/, employees/, or staff_accounts/.');
        }
        // F1-C03: Lock profile uploads under employees/ or staff_accounts/ strictly to the /profile/ subfolder
        if ((firstSegment === 'employees' || firstSegment === 'staff_accounts') && (pathParts.length < 4 || pathParts[2] !== 'profile')) {
            throw new functions.https.HttpsError('permission-denied', 'Profile photo uploads must reside inside the /profile/ subfolder.');
        }
    }

    let isAuthorized = false;

    const getDocSites = (d = {}) => Array.from(new Set([
        d.currentSiteId,
        d.siteId,
        ...(Array.isArray(d.assignedSiteIds) ? d.assignedSiteIds : [])
    ].filter(Boolean)));

    try {
        // ── CONTEXT: onboarding ───────────────────────────────────────────────
        // Applicant uploading their own joining form documents
        if (context === 'onboarding') {
            const pathParts = normalizedPath.split('/');
            const folderName = pathParts[1]; // e.g. "UDF-202410-0042" or a UID

            if (!folderName) throw new functions.https.HttpsError('invalid-argument', 'Invalid onboarding path.');

            // Check 1: Folder name directly matches caller's UID
            if (folderName === uid) {
                isAuthorized = true;
            } else {
                // Check 2: Draft ownership — draft_submissions/{folderName}
                const draftDoc = await db.collection('draft_submissions').doc(folderName).get();
                if (draftDoc.exists) {
                    const d = draftDoc.data();
                    if (
                        d.ownerUid === uid ||
                        d.activeSessionUid === uid ||
                        d.uid === uid ||
                        d.linkedUid === uid ||
                        (verifiedEmail && d.ownerEmail && d.ownerEmail.toLowerCase().trim() === verifiedEmail)
                    ) {
                        isAuthorized = true;
                    }
                }

                // Check 3: Submitted onboarding ownership — onboarding_submissions/{folderName}
                if (!isAuthorized) {
                    const subDoc = await db.collection('onboarding_submissions').doc(folderName).get();
                    if (subDoc.exists) {
                        const s = subDoc.data();
                        if (
                            s.ownerUid === uid ||
                            s.linkedUid === uid ||
                            s.uid === uid ||
                            (verifiedEmail && s.linkedGoogleEmail && s.linkedGoogleEmail.toLowerCase().trim() === verifiedEmail)
                        ) {
                            isAuthorized = true;
                        }
                    }
                }

                // Check 4: Verified HMAC Data Correction Session (UDF-AUD-05 / UDF-AUD-172)
                if (!isAuthorized && correctionToken && correctionSessionToken) {
                    const hmacRes = await verifyCorrectionSessionHmac(db, correctionToken, correctionSessionToken, [folderName]);
                    if (hmacRes.valid) {
                        isAuthorized = true;
                    }
                }
            }
        }

        // ── CONTEXT: employee ─────────────────────────────────────────────────
        // Logged-in employee uploading their own documents or authorized branch staff
        else if (context === 'employee') {
            const pathParts = normalizedPath.split('/');
            const employeeId = pathParts[1]; // e.g. employees/{employeeId}/...

            if (!employeeId) throw new functions.https.HttpsError('invalid-argument', 'Invalid employee path.');

            if (employeeId === uid) {
                isAuthorized = true;
            } else {
                const empDoc = await resolveEmployeeDocAdmin(db, employeeId);
                if (empDoc && empDoc.exists) {
                    const e = empDoc.data();
                    if (e.linkedUid === uid || e.uid === uid || e.ownerUid === uid || e.portalId === uid || e.employeeId === uid || empDoc.id === uid) {
                        isAuthorized = true;
                    } else if (correctionToken && correctionSessionToken) {
                        const hmacRes = await verifyCorrectionSessionHmac(
                            db,
                            correctionToken,
                            correctionSessionToken,
                            [employeeId, empDoc.id, e.employeeId, e.portalId].filter(Boolean)
                        );
                        if (hmacRes.valid) {
                            isAuthorized = true;
                        }
                    }
                } else if (correctionToken && correctionSessionToken) {
                    const hmacRes = await verifyCorrectionSessionHmac(db, correctionToken, correctionSessionToken, [employeeId]);
                    if (hmacRes.valid) {
                        isAuthorized = true;
                    }
                }

                // Authorized active staff fallback using live Firestore authorization & site scoping (UDF-AUD-462)
                if (!isAuthorized) {
                    const authz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
                    if (authz.isSuperAdmin) {
                        isAuthorized = true;
                    } else if (authz.isActiveStaff) {
                        // Phase 7 (#1): Remove unrelated SUBMISSIONS_VIEW_SCOPE_ALL and MANAGE_SITES bypasses
                        const hasGlobal = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                            authz.permissions.includes('MANAGE_ALL_SITES');
                        if (hasGlobal) {
                            isAuthorized = true;
                        } else if (empDoc && empDoc.exists) {
                            const docSites = getDocSites(empDoc.data());
                            if (docSites.some(sid => authz.sitesManaged.includes(sid))) {
                                isAuthorized = true;
                            }
                        } else {
                            const subSnap = await resolveSubmissionDocAdmin(db, employeeId, employeeId);
                            if (subSnap && subSnap.exists) {
                                const docSites = getDocSites(subSnap.data());
                                if (docSites.some(sid => authz.sitesManaged.includes(sid))) {
                                    isAuthorized = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        // ── CONTEXT: profile ──────────────────────────────────────────────────
        // Employee or staff uploading their profile photo (UDF-AUD-462)
        else if (context === 'profile') {
            const pathParts = normalizedPath.split('/');
            const employeeId = pathParts[1];

            if (!employeeId) throw new functions.https.HttpsError('invalid-argument', 'Invalid profile path.');

            if (employeeId === uid) {
                isAuthorized = true;
            } else {
                // Check active staff_accounts ownership with verified email (UDF-AUD-462)
                const staffCheck = await db.collection('staff_accounts').doc(employeeId).get();
                if (staffCheck.exists) {
                    const sData = staffCheck.data() || {};
                    if (
                        sData.isDisabled !== true &&
                        sData.isActive !== false &&
                        (
                            (verifiedEmail && sData.email && sData.email.toLowerCase().trim() === verifiedEmail) ||
                            sData.uid === uid ||
                            sData.userId === uid ||
                            staffCheck.id === uid
                        )
                    ) {
                        isAuthorized = true;
                    }
                }

                const empDoc = !isAuthorized ? await resolveEmployeeDocAdmin(db, employeeId) : null;
                if (!isAuthorized && empDoc && empDoc.exists) {
                    const e = empDoc.data();
                    if (e.linkedUid === uid || e.uid === uid || e.portalId === uid || e.employeeId === uid || empDoc.id === uid) {
                        isAuthorized = true;
                    }
                }

                // Live Firestore admin/branch-staff check (UDF-AUD-462)
                if (!isAuthorized) {
                    const authz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
                    if (authz.isSuperAdmin) {
                        isAuthorized = true;
                    } else if (authz.isActiveStaff) {
                        const hasGlobal = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                            authz.permissions.includes('MANAGE_STAFF') ||
                            authz.permissions.includes('MANAGE_ALL_SITES');
                        if (hasGlobal) {
                            isAuthorized = true;
                        } else if (empDoc && empDoc.exists) {
                            const docSites = getDocSites(empDoc.data());
                            if (docSites.some(sid => authz.sitesManaged.includes(sid))) {
                                isAuthorized = true;
                            }
                        }
                    }
                }
            }
        }

        // ── CONTEXT: admin ────────────────────────────────────────────────────
        // Admin uploading documents (BGV certs, employee docs, public assets) (UDF-AUD-234 / UDF-AUD-07)
        else if (context === 'admin') {
            const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
            const isSuperAdmin = authz.isSuperAdmin;
            const permissions = authz.permissions;

            if (isSuperAdmin) {
                isAuthorized = true;
            } else if (normalizedPath.startsWith('public/')) {
                if (permissions.includes('MANAGE_SYSTEM') || permissions.includes('MANAGE_WEBSITE')) {
                    isAuthorized = true;
                }
            } else if (normalizedPath.startsWith('employees/')) {
                const pathParts = normalizedPath.split('/');
                const targetEmpId = pathParts[1];
                const subFolder = pathParts[2] || '';

                if (authz.isBgvVendor) {
                    // Vendors may only upload to /bgv/ subfolder for their strictly assigned BGV cases (Phase 7 #1 + F1-C03: no .limit(5) truncation)
                    if (isBgvPath) {
                        const bgvSnap = await db.collection('bgv_records').where('employeeId', '==', targetEmpId).get();
                        for (const d of bgvSnap.docs) {
                            const bgvData = d.data() || {};
                            if (bgvData.vendorId && bgvData.vendorId === uid) {
                                isAuthorized = true;
                                break;
                            }
                        }
                    }
                } else if (authz.isActiveStaff) {
                    // F1-C03: Enforce explicit write permission per subfolder (no view-only staff uploads)
                    const canUploadBgv = permissions.includes('BGV_UPLOAD_CERTIFICATE') || permissions.includes('BGV_MANAGE');
                    const canUploadDisc = permissions.includes('DISCIPLINE_CREATE') || permissions.includes('DISCIPLINE_MANAGE');
                    const canUploadEmpDoc = permissions.includes('EMPLOYEES_EDIT_PROFILE') || permissions.includes('SUBMISSIONS_APPROVE') || permissions.includes('SUBMISSIONS_CREATE_CORRECTION_LINK');
                    const hasRequiredWritePerm = isBgvPath ? canUploadBgv : (isDisciplinaryPath ? canUploadDisc : canUploadEmpDoc);
                    const hasGlobal = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                        (isBgvPath && permissions.includes('BGV_VIEW_SCOPE_ALL')) ||
                        (isDisciplinaryPath && permissions.includes('DISCIPLINE_VIEW_SCOPE_ALL')) ||
                        permissions.includes('MANAGE_ALL_SITES');
                    if (hasRequiredWritePerm) {
                        if (hasGlobal) {
                            isAuthorized = true;
                        } else {
                            const empSnap = await resolveEmployeeDocAdmin(db, targetEmpId);
                            if (empSnap && empSnap.exists) {
                                const docSites = getDocSites(empSnap.data());
                                if (docSites.some(sid => authz.sitesManaged.includes(sid))) {
                                    isAuthorized = true;
                                }
                            } else {
                                const subSnap = await resolveSubmissionDocAdmin(db, targetEmpId, targetEmpId);
                                if (subSnap && subSnap.exists) {
                                    const docSites = getDocSites(subSnap.data());
                                    if (docSites.some(sid => authz.sitesManaged.includes(sid))) {
                                        isAuthorized = true;
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                // Other general admin assets: require explicit asset prefix AND system/website/site permission (UDF-AUD-07)
                const allowedGeneralPrefixes = ['site_assets/', 'blog_assets/', 'portal_assets/'];
                const isAllowedPrefix = allowedGeneralPrefixes.some(p => normalizedPath.startsWith(p));
                if (
                    isAllowedPrefix &&
                    authz.isActiveStaff &&
                    (permissions.includes('MANAGE_SYSTEM') || permissions.includes('MANAGE_WEBSITE') || permissions.includes('MANAGE_SITES') || permissions.includes('SITES_MANAGE'))
                ) {
                    isAuthorized = true;
                }
            }
        }

        else {
            throw new functions.https.HttpsError('invalid-argument', `Unknown context: ${context}`);
        }

        if (!isAuthorized) {
            console.warn(`[SECURITY] Upload denied for uid=${uid}, context=${context}, path=${storagePath}`);
            throw new functions.https.HttpsError('permission-denied', 'You do not have permission to upload to this location.');
        }

        // ── Generate Signed Upload URL (F1-C04: sign strictly normalizedPath + enforce size range header in GCS) ──
        const bucket = admin.storage().bucket();
        const file = bucket.file(normalizedPath);
        const contentLengthRange = `1,${MAX_SIZE}`;

        const [signedUrl] = await file.getSignedUrl({
            version: 'v4',
            action: 'write',
            expires: Date.now() + 15 * 60 * 1000, // 15 minutes
            contentType: normalizedContentType,
            extensionHeaders: {
                'x-goog-content-length-range': contentLengthRange
            }
        });

        console.log(`[STORAGE] Signed upload URL issued for uid=${uid}, context=${context}, path=${normalizedPath}`);
        return {
            success: true,
            uploadUrl: signedUrl,
            storagePath: normalizedPath,
            requiredHeaders: {
                'x-goog-content-length-range': contentLengthRange
            }
        };

    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('[getUploadUrl] Error:', error);
        throw new functions.https.HttpsError('internal', 'Failed to generate upload URL.');
    }
});


// ─────────────────────────────────────────────────────────────────────────────
// AUTH CLAIMS — SET ADMIN CUSTOM CLAIMS (Replaces Firestore lookups in rules)
// Stamps role, permissions, and admin status into the user's JWT token.
// After this, Firestore rules read from the token — zero Firestore lookups.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * computeAndApplyUserClaims (Shared helper for setAdminClaims, refreshAdminClaims & triggers)
 * Resolves permissions, roles, and site scopes, then stamps Firebase custom claims.
 */
const computeAndApplyUserClaims = async (uid, resolvedDocId = null, explicitDoc = null) => {
    const db = admin.firestore();
    let doc = explicitDoc;
    let userDoc = null;
    let finalDocId = resolvedDocId || uid;

    if (!doc) {
        const [staffAccSnap, userSnap] = await Promise.all([
            db.collection('staff_accounts').doc(uid).get(),
            db.collection('users').doc(uid).get()
        ]);
        const staffDoc = staffAccSnap.exists ? staffAccSnap.data() : null;
        userDoc = userSnap.exists ? userSnap.data() : null;
        doc = staffDoc || userDoc;

        if (!doc) {
            const authUser = await admin.auth().getUser(uid).catch(() => null);
            const email = authUser && authUser.email ? authUser.email.trim() : '';
            if (email) {
                for (const colName of ['staff_accounts', 'users']) {
                    const qSnap = await db.collection(colName).where('email', '==', email).limit(1).get();
                    if (!qSnap.empty) {
                        finalDocId = qSnap.docs[0].id;
                        doc = qSnap.docs[0].data();
                        if (colName === 'users') userDoc = doc;
                        break;
                    }
                }
            }
        }
    }

    // #519: Clear all elevated claims on missing, disabled, inactive, or deleted staff records
    if (!doc || doc.isDisabled === true || doc.isActive === false || !!doc.deletedAt) {
        await admin.auth().setCustomUserClaims(uid, {
            isAdmin: false,
            isSuperAdmin: false,
            isDisabled: true,
            roleId: 'none',
            sitesManaged: [],
            permissions: []
        });
        await admin.auth().revokeRefreshTokens(uid).catch(() => { });
        return { success: true, isAdmin: false, isDisabled: true };
    }

    const roleId = doc.roleId || 'none';
    const isSuperAdmin = roleId === 'role-super-admin' || roleId === 'super-admin' || (Array.isArray(doc.roles) && doc.roles.includes('super-admin'));

    // Resolve all sites managed
    const sitesManagedSet = new Set(Array.isArray(doc.sitesManaged) ? doc.sitesManaged.filter(Boolean) : []);
    try {
        const sitesSnap = await db.collection('settings').doc('sites').get();
        if (sitesSnap.exists) {
            const data = sitesSnap.data() || {};
            const list = Array.isArray(data.sites) ? data.sites : (Array.isArray(data.sitesList) ? data.sitesList : []);
            const adminIdentifiers = new Set([uid, finalDocId, doc.id, doc.username, doc.usernameLower, doc.employeeId].filter(Boolean));
            const adminLower = new Set(Array.from(adminIdentifiers).map(v => String(v).trim().toLowerCase()));
            for (const s of list) {
                if (!s || !s.id) continue;
                const supIds = Array.isArray(s.supervisorIds) ? s.supervisorIds : [];
                const matched = (s.supervisorId && adminLower.has(String(s.supervisorId).trim().toLowerCase())) ||
                    supIds.some(id => adminLower.has(String(id).trim().toLowerCase()));
                if (matched) {
                    sitesManagedSet.add(s.id);
                }
            }
        }
    } catch (sitesErr) {
        console.warn('[computeAndApplyUserClaims] Error reading settings/sites:', sitesErr);
    }
    const sitesManaged = Array.from(sitesManagedSet);

    // F1-C01: Fetch role and fail closed if roleId is missing, deleted, disabled, or inactive
    let permissions = [];
    const permissionOverrides = doc.permissionOverrides || {};
    let roleActive = false;
    if (roleId && roleId !== 'none') {
        const roleSnap = await db.collection('roles').doc(roleId).get();
        if (roleSnap.exists) {
            const roleData = roleSnap.data() || {};
            if (roleData.isDisabled !== true && roleData.isActive !== false && !roleData.deletedAt) {
                roleActive = true;
                permissions = Array.isArray(roleData.permissions) ? roleData.permissions : [];
            }
        }
    }
    if (!roleActive) {
        await admin.auth().setCustomUserClaims(uid, {
            isAdmin: false,
            isSuperAdmin: false,
            isDisabled: true,
            roleId: 'none',
            sitesManaged: [],
            permissions: []
        });
        await admin.auth().revokeRefreshTokens(uid).catch(() => { });
        return { success: true, isAdmin: false, isSuperAdmin: false, isDisabled: true, roleDisabled: true };
    }

    const finalPermissions = [...new Set([
        ...permissions.filter(p => permissionOverrides[p] !== false),
        ...Object.keys(permissionOverrides).filter(p => permissionOverrides[p] === true)
    ])];

    // Master permission set checked by firestore.rules (UDF-AUD-30 / UDF-AUD-90 / UDF-AUD-464)
    // Ordered so high-criticality security/submission/invite permissions come first if claims budget nears 1000 bytes
    const FIRESTORE_RULES_PERMS = new Set([
        'EMPLOYEES_VIEW_SCOPE_ALL', 'SUBMISSIONS_VIEW_SCOPE_ALL', 'LEAVES_VIEW_SCOPE_ALL',
        'ACCOUNT_UPDATES_VIEW_SCOPE_ALL', 'RESIGNATIONS_VIEW_SCOPE_ALL', 'DISCIPLINE_VIEW_SCOPE_ALL',
        'BGV_VIEW_SCOPE_ALL', 'GRIEVANCES_VIEW_SCOPE_ALL',
        'MANAGE_ROLES', 'MANAGE_STAFF', 'MANAGE_SYSTEM', 'MANAGE_WORKFLOWS', 'MANAGE_FORMS', 'MANAGE_FORM_SECTIONS', 'SYSTEM_SYNC_DRIVE_SHEETS',
        'MANAGE_ALL_SITES', 'MANAGE_SITES', 'SITES_MANAGE', 'SITES_EDIT_INFO', 'SITES_DELETE',
        'SUBMISSIONS_VIEW', 'SUBMISSIONS_PREVIEW_DOCS', 'SUBMISSIONS_APPROVE', 'SUBMISSIONS_REJECT',
        'SUBMISSIONS_ADD_COMMENTS', 'SUBMISSIONS_EDIT_COMMENTS', 'SUBMISSIONS_REVERT_DECISION',
        'SUBMISSIONS_CREATE_CORRECTION_LINK', 'SUBMISSIONS_VIEW_CORRECTION_LINKS', 'SUBMISSIONS_ASSIGN_EMPLOYEE_ID',
        'DELETE_SUBMISSION', 'DELETE_EMPLOYEE', 'EMPLOYEES_IMPORT',
        'EMPLOYEES_MANAGE_DEPLOYMENTS', 'EMPLOYEES_MANAGE_CLIENT_IDS', 'EMPLOYEES_REQUEST_CORRECTION', 'EMPLOYEES_CREATE_CORRECTION_LINK',
        'EMPLOYEES_MARK_PROFILE_COMPLETE', 'EMPLOYEES_TAB_RECYCLE_BIN', 'EMPLOYEES_CORRECT_ID',
        'EMPLOYEES_ACTION_RELIEVE', 'EMPLOYEES_ACTION_REJOIN', 'EMPLOYEES_ACTION_RESTORE', 'EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_MANAGE_SECURITY',
        'INVITES_CREATE', 'INVITES_MANAGE', 'INVITES_EDIT', 'INVITES_SET_EXPIRY', 'INVITES_REACTIVATE', 'INVITES_DELETE', 'INVITES_VIEW_ALL', 'INVITES_VIEW_SCOPE_ALL',
        'LEAVES_VIEW', 'LEAVES_APPROVE', 'LEAVES_DELETE', 'LEAVES_MANAGE_BALANCES', 'MANAGE_LEAVE_TYPES',
        'ACCOUNT_UPDATES_APPROVE', 'ACCOUNT_UPDATES_DELETE', 'RESIGNATIONS_APPROVE', 'RESIGNATIONS_DELETE',
        'VIEW_AUDIT_LOGS', 'BGV_VIEW', 'BGV_VIEW_DOSSIER', 'BGV_MANAGE', 'BGV_DISPATCH_VENDOR',
        'BGV_UPLOAD_CERTIFICATE', 'BGV_APPROVE_REJECT', 'BGV_VENDOR', 'BGV_CONFIGURE_FIELDS',
        'VACANCIES_MANAGE', 'VACANCIES_POST', 'DISCIPLINE_MANAGE', 'DISCIPLINE_CREATE',
        'DISCIPLINE_ISSUE', 'DISCIPLINE_DELETE', 'GAMIFICATION_MANAGE',
        'GRIEVANCES_VIEW', 'GRIEVANCES_RESOLVE', 'GRIEVANCES_DELETE',
        'REWARDS_VIEW', 'REWARDS_MANAGE'
    ]);

    // SuperAdmin already bypasses all rules (isSuperAdmin: true), so permissions array can be empty in claims
    const rulePermissions = isSuperAdmin
        ? []
        : Array.from(FIRESTORE_RULES_PERMS).filter(p => finalPermissions.includes(p));

    const isRestrictedNonAdmin = NON_ADMIN_ROLE_IDS.has(roleId);
    let claims = {
        isAdmin: !isRestrictedNonAdmin,
        isSuperAdmin,
        isDisabled: false,
        roleId,
        sitesManaged: (sitesManaged || []).slice(0, 20),
        permissions: rulePermissions
    };

    // Fits within Firebase 1,000-byte limit without losing critical permissions: trim sitesManaged excess first if needed (UDF-AUD-90)
    if (JSON.stringify(claims).length > 980 && claims.sitesManaged.length > 5) {
        console.warn(`[AUTH CLAIMS] Claims size ${JSON.stringify(claims).length} > 980 bytes for uid=${uid}; capping sitesManaged slice before permissions.`);
        while (JSON.stringify(claims).length > 980 && claims.sitesManaged.length > 5) {
            claims.sitesManaged.pop();
        }
    }
    if (JSON.stringify(claims).length > 980) {
        console.error(`[AUTH CLAIMS CRITICAL] Claims still exceed 980 bytes for uid=${uid}; trimming lowest-priority permissions and marking claimsTruncated=true.`);
        claims.claimsTruncated = true;
        while (JSON.stringify(claims).length > 980 && claims.permissions.length > 0) {
            claims.permissions.pop();
        }
    }

    try {
        await admin.auth().setCustomUserClaims(uid, claims);
        console.log(`[AUTH CLAIMS] Stamped claims (${JSON.stringify(claims).length} bytes) for uid=${uid}, role=${roleId}, isSuperAdmin=${isSuperAdmin}`);
    } catch (claimsErr) {
        console.error('[AUTH CLAIMS] setCustomUserClaims failed, attempting minimal fallback:', claimsErr);
        const minimalClaims = { isAdmin: !isRestrictedNonAdmin, isSuperAdmin, roleId };
        await admin.auth().setCustomUserClaims(uid, minimalClaims).catch(e => console.error('[AUTH CLAIMS] Minimal fallback failed:', e));
    }
    return { success: true, isAdmin: !isRestrictedNonAdmin, isSuperAdmin, roleId, sitesManaged, permissions: finalPermissions };
};

/**
 * setAdminClaims
 * Called after any staff/admin login. Fetches user permissions and stamps them as custom claims.
 */
exports.setAdminClaims = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated.');
    }
    const uid = request.auth.uid;
    const email = (request.auth.token && request.auth.token.email && request.auth.token.email_verified === true) ? request.auth.token.email.toLowerCase().trim() : '';
    const db = admin.firestore();

    // 1. Strict Server-Side Verification: Verify caller against staff_accounts or users
    const [staffDocSnap, userDocSnap, staffEmailSnap] = await Promise.all([
        db.collection('staff_accounts').doc(uid).get(),
        db.collection('users').doc(uid).get(),
        email ? db.collection('staff_accounts').where('email', '==', email).limit(1).get() : Promise.resolve(null)
    ]);

    const staffData = staffDocSnap.exists ? staffDocSnap.data() : (staffEmailSnap && !staffEmailSnap.empty ? staffEmailSnap.docs[0].data() : null);
    const userData = userDocSnap.exists ? userDocSnap.data() : null;
    const profile = staffData || userData;

    // #544: Never mutate or disable non-staff callers' Auth claims — simply reject with permission-denied
    if (!profile) {
        throw new functions.https.HttpsError('permission-denied', 'Unauthorized: Caller is not a registered staff member.');
    }

    if (profile.isDisabled === true || profile.isActive === false || !!profile.deletedAt) {
        await admin.auth().setCustomUserClaims(uid, {
            isAdmin: false,
            isSuperAdmin: false,
            isDisabled: true,
            roleId: 'none',
            sitesManaged: [],
            permissions: []
        });
        await admin.auth().revokeRefreshTokens(uid).catch(() => { });
        throw new functions.https.HttpsError('permission-denied', 'Unauthorized: Account is inactive or disabled.');
    }

    try {
        const resolvedDocId = staffDocSnap.exists ? uid : (staffEmailSnap && !staffEmailSnap.empty ? staffEmailSnap.docs[0].id : uid);
        const res = await computeAndApplyUserClaims(uid, resolvedDocId, null);
        if (!res.isAdmin) {
            await admin.auth().revokeRefreshTokens(uid).catch(() => { });
            throw new functions.https.HttpsError('permission-denied', 'Unauthorized to receive admin claims.');
        }
        return res;
    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('[setAdminClaims] Error:', error);
        throw new functions.https.HttpsError('internal', 'Failed to set admin claims.');
    }
});

/**
 * refreshAdminClaims
 * Called by SuperAdmin after changing another staff member's role or permissions.
 */
exports.refreshAdminClaims = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated.');
    }
    const db = admin.firestore();
    const callerUid = request.auth.uid;
    const { targetUid } = request.data || {};

    // #543: Strictly validate targetUid format before using it as a Firestore document ID
    if (!targetUid || typeof targetUid !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(targetUid)) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid targetUid is required.');
    }

    const authz = await resolveStaffAuthz(db, callerUid, request.auth.token || {});
    const canManageStaffClaims = authz.isSuperAdmin || (
        authz.isActiveStaff &&
        (authz.permissions.includes('MANAGE_STAFF') || authz.permissions.includes('MANAGE_ROLES'))
    );
    if (!canManageStaffClaims && callerUid !== targetUid) {
        throw new functions.https.HttpsError('permission-denied', 'Insufficient permissions to refresh another user\'s claims.');
    }

    try {
        const priorUser = await admin.auth().getUser(targetUid).catch(() => null);
        const priorClaims = (priorUser && priorUser.customClaims) || {};
        if (!authz.isSuperAdmin && callerUid !== targetUid && priorClaims.isSuperAdmin === true) {
            throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmins can refresh a SuperAdmin\'s claims.');
        }
        const res = await computeAndApplyUserClaims(targetUid);
        // Revoke refresh tokens whenever privileges are revoked, disabled, or downgraded (UDF-AUD-334)
        if (hasStaffAccessDowngraded({ priorClaims, newClaimsRes: res })) {
            await admin.auth().revokeRefreshTokens(targetUid).catch(() => { });
        }
        // #543: Never create an empty ghost staff_accounts stub with set(..., { merge: true }); only update existing staff docs
        const targetStaffRef = db.collection('staff_accounts').doc(targetUid);
        const targetStaffSnap = await targetStaffRef.get();
        if (targetStaffSnap.exists) {
            await targetStaffRef.update({ claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp() });
        }
        return { success: true, ...res };
    } catch (error) {
        if (error instanceof functions.https.HttpsError) throw error;
        console.error('[refreshAdminClaims] Error:', error);
        throw new functions.https.HttpsError('internal', 'Failed to refresh claims.');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-3: AUTOMATIC CUSTOM CLAIMS REAL-TIME SYNC TRIGGERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * onRoleWritten
 * Triggered whenever a role in /roles/{roleId} is created, updated, or deleted.
 * Automatically recalculates and stamps custom claims for all staff accounts with this role.
 */
exports.onRoleWritten = onDocumentWritten("roles/{roleId}", async (event) => {
    const roleId = event.params.roleId;
    invalidateServerCache(`doc:roles/${roleId}`);
    invalidateServerCache('col:roles');
    const beforeData = event.data?.before?.data() || {};
    const afterData = event.data?.after?.data() || null;
    const beforePerms = Array.isArray(beforeData.permissions) ? beforeData.permissions : [];
    const afterPerms = afterData && Array.isArray(afterData.permissions) ? afterData.permissions : [];
    // M-18: Revoke tokens on disabled, inactive, deleted, or newly soft-deleted roles
    const shouldRevokeTokens =
        !afterData ||
        afterData.isDisabled === true ||
        afterData.isActive === false ||
        (Boolean(afterData.deletedAt) && !beforeData.deletedAt) ||
        beforePerms.some(p => !afterPerms.includes(p));

    const db = admin.firestore();
    console.log(`[TRIGGER: onRoleWritten] Role ${roleId} changed, recomputing claims for affected staff...`);

    try {
        const [staffAccSnap, usersSnap] = await Promise.all([
            db.collection('staff_accounts').where('roleId', '==', roleId).get(),
            db.collection('users').where('roleId', '==', roleId).get()
        ]);

        const processedUids = new Set();
        const updates = [];

        const handleStaffDoc = async (docSnap) => {
            const data = docSnap.data();
            let authUid = data.uid || docSnap.id;
            let authUser = await admin.auth().getUser(authUid).catch(() => null);
            if (!authUser && data.email) {
                authUser = await admin.auth().getUserByEmail(data.email).catch(() => null);
                if (authUser) authUid = authUser.uid;
            }
            if (authUser && !processedUids.has(authUid)) {
                processedUids.add(authUid);
                await computeAndApplyUserClaims(authUid, docSnap.id, data);
                if (shouldRevokeTokens) {
                    await admin.auth().revokeRefreshTokens(authUid).catch(() => { });
                }
                updates.push(docSnap.ref.update({
                    claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
                }));
            }
        };

        for (const d of staffAccSnap.docs) await handleStaffDoc(d);
        for (const d of usersSnap.docs) await handleStaffDoc(d);

        await Promise.all(updates);
        console.log(`[TRIGGER: onRoleWritten] Successfully refreshed claims for ${processedUids.size} staff members.`);
    } catch (err) {
        console.error('[TRIGGER: onRoleWritten] Error:', err);
    }
});

/**
 * Determines whether a staff, role, or claims update revoked, disabled, or downgraded access.
 * Pure additions (granting overrides, adding sites, or expanding role permissions) return false
 * so active staff are not kicked out of their current session.
 */
function hasStaffAccessDowngraded({
    priorClaims = null,
    newClaimsRes = null,
    beforeData = null,
    afterData = null,
    beforeRoleData = null,
    afterRoleData = null
} = {}) {
    if (!afterData && beforeData) return true;
    if (afterData && (afterData.isDisabled === true || afterData.isActive === false)) return true;

    if (newClaimsRes) {
        if (newClaimsRes.isDisabled || !newClaimsRes.isAdmin) return true;
        if (priorClaims) {
            if ((priorClaims.isSuperAdmin && !newClaimsRes.isSuperAdmin) || (priorClaims.isAdmin && !newClaimsRes.isAdmin)) {
                return true;
            }
            const priorPerms = Array.isArray(priorClaims.permissions) ? priorClaims.permissions : [];
            const newPerms = Array.isArray(newClaimsRes.permissions) ? newClaimsRes.permissions : [];
            if (priorPerms.some(p => !newPerms.includes(p))) return true;

            const priorSites = Array.isArray(priorClaims.sitesManaged) ? priorClaims.sitesManaged : [];
            const newSites = Array.isArray(newClaimsRes.sitesManaged) ? newClaimsRes.sitesManaged : [];
            if (priorSites.some(s => !newSites.includes(s))) return true;
        }
    }

    if (beforeData && afterData) {
        const beforeSites = Array.isArray(beforeData.sitesManaged) ? beforeData.sitesManaged.filter(Boolean) : [];
        const afterSites = Array.isArray(afterData.sitesManaged) ? afterData.sitesManaged.filter(Boolean) : [];
        if (beforeSites.some(s => !afterSites.includes(s))) return true;

        const beforeOvr = beforeData.permissionOverrides && typeof beforeData.permissionOverrides === 'object' ? beforeData.permissionOverrides : {};
        const afterOvr = afterData.permissionOverrides && typeof afterData.permissionOverrides === 'object' ? afterData.permissionOverrides : {};
        for (const key of Object.keys(beforeOvr)) {
            if (beforeOvr[key] === true && afterOvr[key] !== true) return true;
        }
        for (const key of Object.keys(afterOvr)) {
            if (afterOvr[key] === false && beforeOvr[key] !== false) return true;
        }

        if (beforeData.roleId !== afterData.roleId) {
            if (SUPER_ADMIN_ROLE_IDS.has(beforeData.roleId) && !SUPER_ADMIN_ROLE_IDS.has(afterData.roleId)) {
                return true;
            }
            if (!afterRoleData || afterRoleData.isDisabled === true) return true;
            const bRolePerms = Array.isArray(beforeRoleData?.permissions) ? beforeRoleData.permissions : [];
            const aRolePerms = Array.isArray(afterRoleData?.permissions) ? afterRoleData.permissions : [];
            if (bRolePerms.some(p => !aRolePerms.includes(p))) return true;
        }
    }

    return false;
}

/**
 * handleStaffOrUserWritten
 * Helper to recompute custom claims whenever staff_accounts, users, or staff document is updated.
 */
async function handleStaffOrUserWritten(event, collectionName) {
    const staffId = event.params.staffId;
    const afterData = event.data?.after?.data();
    const beforeData = event.data?.before?.data();

    // Prevent infinite loop if only claimsUpdatedAt was touched
    if (beforeData && afterData) {
        const bKeys = Object.keys(beforeData).filter(k => k !== 'claimsUpdatedAt');
        const aKeys = Object.keys(afterData).filter(k => k !== 'claimsUpdatedAt');
        if (bKeys.length === aKeys.length && bKeys.every(k => JSON.stringify(beforeData[k]) === JSON.stringify(afterData[k]))) {
            return;
        }
    }

    console.log(`[TRIGGER: handleStaffOrUserWritten] ${collectionName}/${staffId} updated, recomputing claims...`);
    try {
        let authUid = afterData?.uid || staffId;
        let authUser = await admin.auth().getUser(authUid).catch(() => null);
        if (!authUser && (afterData?.email || beforeData?.email)) {
            const email = afterData?.email || beforeData?.email;
            authUser = await admin.auth().getUserByEmail(email).catch(() => null);
            if (authUser) authUid = authUser.uid;
        }

        if (authUser) {
            if (!event.data?.after?.exists) {
                // #520: Check BOTH staff_accounts and users before clearing claims/revoking tokens
                // so deleting a duplicate or legacy doc never kicks out an active staff login.
                const [saActiveSnap, uActiveSnap] = await Promise.all([
                    admin.firestore().collection('staff_accounts').doc(authUid).get(),
                    admin.firestore().collection('users').doc(authUid).get()
                ]);
                const isDocActive = (snap) => {
                    if (!snap || !snap.exists) return false;
                    const d = snap.data() || {};
                    return d.isDisabled !== true && d.isActive !== false && !d.deletedAt;
                };
                if (isDocActive(saActiveSnap) || isDocActive(uActiveSnap)) {
                    console.log(`[TRIGGER: handleStaffOrUserWritten] Skipping claim clear for deleted doc ${collectionName}/${staffId}; active record still exists for ${authUid}`);
                } else {
                    await admin.auth().setCustomUserClaims(authUid, {
                        isAdmin: false,
                        isSuperAdmin: false,
                        isDisabled: true,
                        roleId: 'none',
                        sitesManaged: [],
                        permissions: []
                    });
                    await admin.auth().revokeRefreshTokens(authUid).catch(() => { });
                    console.log(`[TRIGGER: handleStaffOrUserWritten] Cleared claims & revoked tokens for deleted doc ${collectionName}/${authUid}`);
                }
            } else {
                const priorClaims = (authUser && authUser.customClaims) || null;
                const claimsRes = await computeAndApplyUserClaims(authUid, staffId, afterData);
                let beforeRoleData = null;
                let afterRoleData = null;
                if (beforeData && afterData && beforeData.roleId !== afterData.roleId) {
                    const db = admin.firestore();
                    const [bSnap, aSnap] = await Promise.all([
                        beforeData.roleId && beforeData.roleId !== 'none' ? db.collection('roles').doc(beforeData.roleId).get() : Promise.resolve(null),
                        afterData.roleId && afterData.roleId !== 'none' ? db.collection('roles').doc(afterData.roleId).get() : Promise.resolve(null)
                    ]);
                    beforeRoleData = bSnap && bSnap.exists ? bSnap.data() : null;
                    afterRoleData = aSnap && aSnap.exists ? aSnap.data() : null;
                }
                if (hasStaffAccessDowngraded({
                    priorClaims,
                    newClaimsRes: claimsRes,
                    beforeData,
                    afterData,
                    beforeRoleData,
                    afterRoleData
                })) {
                    await admin.auth().revokeRefreshTokens(authUid).catch(() => { });
                }
                await event.data.after.ref.update({
                    claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
                });
                console.log(`[TRIGGER: handleStaffOrUserWritten] Updated claims for ${authUid} via ${collectionName}`);
            }
        }
    } catch (err) {
        console.error(`[TRIGGER: handleStaffOrUserWritten] Error for ${collectionName}/${staffId}:`, err);
    }
}

exports.onStaffAccountWritten = onDocumentWritten("staff_accounts/{staffId}", async (event) => {
    invalidateServerCache('col:staff_accounts');
    return handleStaffOrUserWritten(event, "staff_accounts");
});

exports.onUserAccountWritten = onDocumentWritten("users/{staffId}", async (event) => {
    return handleStaffOrUserWritten(event, "users");
});

exports.onPortalConfigWritten = onDocumentWritten("settings/portal_config", async () => {
    invalidateServerCache('doc:settings/portal_config');
});

/**
 * onSettingsSitesWritten
 * Triggered whenever /settings/sites is updated.
 * Automatically recalculates custom claims for any supervisors whose site assignments changed.
 */
exports.onSettingsSitesWritten = onDocumentWritten("settings/sites", async (event) => {
    invalidateServerCache('doc:settings/sites');
    if (!event.data?.after?.exists) return;
    const afterSites = event.data.after.data()?.sites || event.data.after.data()?.sitesList || [];
    const beforeSites = event.data?.before?.exists ? (event.data.before.data()?.sites || event.data.before.data()?.sitesList || []) : [];

    const extractSupSiteMap = (sites) => {
        const m = new Map();
        for (const s of sites) {
            const siteId = s?.id || s?.siteId || '';
            const sups = new Set([s?.supervisorId, ...(Array.isArray(s?.supervisorIds) ? s.supervisorIds : [])].filter(Boolean));
            for (const id of sups) {
                if (!m.has(id)) m.set(id, new Set());
                if (siteId) m.get(id).add(siteId);
            }
        }
        return m;
    };

    const beforeMap = extractSupSiteMap(beforeSites);
    const afterMap = extractSupSiteMap(afterSites);

    const changedSups = new Set();
    const allSupIds = new Set([...beforeMap.keys(), ...afterMap.keys()]);
    for (const supId of allSupIds) {
        const beforeSet = beforeMap.get(supId) || new Set();
        const afterSet = afterMap.get(supId) || new Set();
        if (beforeSet.size !== afterSet.size) {
            changedSups.add(supId);
        } else {
            for (const sId of beforeSet) {
                if (!afterSet.has(sId)) {
                    changedSups.add(supId);
                    break;
                }
            }
        }
    }

    if (changedSups.size === 0) return;

    console.log(`[TRIGGER: onSettingsSitesWritten] Supervisor changes detected for: ${Array.from(changedSups).join(', ')}`);
    const db = admin.firestore();

    // Resolve supId across doc ID, username, usernameLower, and employeeId across staff_accounts, users, and staff (UDF-AUD-180)
    const resolveSupervisorStaffDoc = async (supId) => {
        const collections = ['staff_accounts', 'users'];
        for (const col of collections) {
            const directSnap = await db.collection(col).doc(supId).get();
            if (directSnap.exists) return directSnap;
        }
        const supLower = String(supId).trim().toLowerCase();
        for (const col of collections) {
            const [byUserLower, byUser, byEmpId] = await Promise.all([
                db.collection(col).where('usernameLower', '==', supLower).limit(1).get(),
                db.collection(col).where('username', '==', supId).limit(1).get(),
                db.collection(col).where('employeeId', '==', supId).limit(1).get()
            ]);
            if (!byUserLower.empty) return byUserLower.docs[0];
            if (!byUser.empty) return byUser.docs[0];
            if (!byEmpId.empty) return byEmpId.docs[0];
        }
        return null;
    };

    for (const supId of changedSups) {
        try {
            const matchedSnap = await resolveSupervisorStaffDoc(supId);
            let targetDocId = matchedSnap ? matchedSnap.id : null;
            let targetDocData = matchedSnap ? matchedSnap.data() : null;
            let authUid = targetDocData?.uid || targetDocId || supId;
            let authUser = await admin.auth().getUser(authUid).catch(() => null);
            if (!authUser && targetDocData?.email) {
                authUser = await admin.auth().getUserByEmail(targetDocData.email).catch(() => null);
                if (authUser) authUid = authUser.uid;
            }
            if (authUser) {
                await computeAndApplyUserClaims(authUser.uid, targetDocId, targetDocData);
                // M-17: Revoke refresh tokens whenever a supervisor loses access to any site
                const beforeSet = beforeMap.get(supId) || new Set();
                const afterSet = afterMap.get(supId) || new Set();
                const lostSite = Array.from(beforeSet).some(sId => !afterSet.has(sId));
                if (lostSite) {
                    await admin.auth().revokeRefreshTokens(authUser.uid).catch(() => { });
                }
                if (matchedSnap) {
                    await matchedSnap.ref.update({
                        claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
                    }).catch(() => { });
                }
                console.log(`[TRIGGER: onSettingsSitesWritten] Recomputed claims for supervisor ${authUser.uid}`);
            }
        } catch (supErr) {
            console.warn(`[TRIGGER: onSettingsSitesWritten] Error updating supervisor ${supId}:`, supErr);
        }
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-1: DATA CORRECTION SECURE PIPELINE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * createCorrectionRequestServer (#573)
 * Server-enforced creation of Data Correction Links.
 * Derives siteId, authProvider, linkedGoogleEmail, verificationDob, and verificationPhone
 * strictly from the authoritative target document so callers cannot spoof targets or PII.
 */
exports.createCorrectionRequestServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to create correction requests.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const hasCreatePerm = authz.isSuperAdmin || (
        authz.isActiveStaff && (
            authz.permissions.includes('SUBMISSIONS_APPROVE') ||
            authz.permissions.includes('SUBMISSIONS_CREATE_CORRECTION_LINK') ||
            authz.permissions.includes('EMPLOYEES_CREATE_CORRECTION_LINK') ||
            authz.permissions.includes('EMPLOYEES_REQUEST_CORRECTION')
        )
    );
    if (!hasCreatePerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to create data correction links.');
    }

    const {
        targetId,
        targetType,
        requestedFields,
        fieldReasons,
        expiresAt,
        deleteOldFiles,
        instructions
    } = request.data || {};

    const cleanTargetId = String(targetId || '').trim();
    if (!cleanTargetId || cleanTargetId.includes('/') || cleanTargetId.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Valid targetId is required.');
    }
    const cleanTargetType = targetType === 'employee' ? 'employee' : 'submission';
    if (!Array.isArray(requestedFields) || requestedFields.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'At least one requested field is required.');
    }
    const cleanFields = Array.from(new Set(requestedFields.map(f => String(f || '').trim()).filter(Boolean)));
    if (cleanFields.length === 0 || cleanFields.length > 50) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid requestedFields list.');
    }

    const expiryDate = expiresAt ? new Date(expiresAt) : new Date(Date.now() + 24 * 60 * 60 * 1000);
    if (Number.isNaN(expiryDate.getTime()) || expiryDate <= new Date()) {
        throw new functions.https.HttpsError('invalid-argument', 'Expiry date must be in the future.');
    }

    const targetCollection = cleanTargetType === 'employee' ? 'employees' : 'onboarding_submissions';
    let targetRef = db.collection(targetCollection).doc(cleanTargetId);
    let targetSnap = await targetRef.get();
    if (!targetSnap.exists && cleanTargetType === 'employee') {
        const qSnap = await db.collection('employees').where('employeeId', '==', cleanTargetId).limit(1).get();
        if (!qSnap.empty) {
            targetRef = qSnap.docs[0].ref;
            targetSnap = qSnap.docs[0];
        }
    }
    if (!targetSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Target ${cleanTargetType} record not found.`);
    }

    const targetData = targetSnap.data() || {};
    const targetSiteId = String(targetData.currentSiteId || targetData.siteId || '').trim();

    if (!authz.isSuperAdmin) {
        const hasGlobalScope = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
            authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
            authz.permissions.includes('MANAGE_ALL_SITES');
        if (!hasGlobalScope && (!targetSiteId || !authz.sitesManaged.includes(targetSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${targetSiteId || 'Unassigned'}".`);
        }
    }

    const authProvider = targetData.authProvider === 'google' || (Boolean(targetData.linkedGoogleEmail) && targetData.authProvider !== 'manual')
        ? 'google'
        : (targetData.authProvider || 'manual');
    const linkedGoogleEmail = targetData.linkedGoogleEmail || null;

    const rawData = targetData.formData || targetData.profileData || targetData.data || {};
    const candidateSections = Array.isArray(targetData.originalFormSections) ? targetData.originalFormSections : [];

    let verificationDob = null;
    const dobField = candidateSections.flatMap(s => (s && s.fields) || []).find(f =>
        (f && f.label && String(f.label).toLowerCase().includes('birth')) || (f && f.id === '6e570a01-14e0-4e18-b112-97ddc51d0778')
    );
    if (dobField && rawData[dobField.id]) {
        verificationDob = String(rawData[dobField.id]).trim();
    } else if (targetData.dob) {
        verificationDob = String(targetData.dob).trim();
    }

    let verificationPhone = null;
    const phoneField = candidateSections.flatMap(s => (s && s.fields) || []).find(f =>
        (f && f.label && (String(f.label).toLowerCase().includes('phone') || String(f.label).toLowerCase().includes('mobile'))) ||
        (f && f.id === 'eb3617dc-9f1d-475d-a2db-005b6bc2500c')
    );
    if (phoneField && rawData[phoneField.id]) {
        verificationPhone = String(rawData[phoneField.id]).replace(/\D/g, '');
    } else if (targetData.phoneNumber) {
        verificationPhone = String(targetData.phoneNumber).replace(/\D/g, '');
    }

    const requestedFieldValues = {};
    const requestedFieldDefinitions = [];
    cleanFields.forEach(fieldId => {
        requestedFieldValues[fieldId] = rawData[fieldId] !== undefined ? rawData[fieldId] : '';
        for (const sec of candidateSections) {
            const foundField = sec && Array.isArray(sec.fields) ? sec.fields.find(f => f && f.id === fieldId) : null;
            if (foundField) {
                requestedFieldDefinitions.push(foundField);
                break;
            }
        }
    });

    const crypto = require('crypto');
    const requestId = crypto.randomUUID();
    const applicantName = String(targetData.applicantName || targetData.fullName || 'Applicant').trim();
    const safeReasons = (fieldReasons && typeof fieldReasons === 'object') ? fieldReasons : {};

    const requestDoc = {
        id: requestId,
        targetId: targetRef.id,
        targetType: cleanTargetType,
        employeeId: cleanTargetType === 'employee' ? String(targetData.employeeId || '').trim() : '',
        siteId: targetSiteId,
        applicantName,
        requestedFields: cleanFields,
        fieldReasons: safeReasons,
        deleteOldFiles: Boolean(deleteOldFiles),
        instructions: typeof instructions === 'string' ? instructions.slice(0, 1000) : '',
        createdBy: authz.name || token.name || authz.email || uid,
        createdByUid: uid,
        authProvider,
        linkedGoogleEmail,
        verificationDob,
        verificationPhone,
        failedAttempts: 0,
        requestedFieldValues,
        requestedFieldDefinitions,
        originalFormSections: candidateSections,
        expiresAt: admin.firestore.Timestamp.fromDate(expiryDate),
        status: 'pending',
        createdAt: admin.firestore.Timestamp.now()
    };

    const batch = db.batch();
    batch.set(db.collection('correction_requests').doc(requestId), requestDoc);
    batch.update(targetRef, { activeCorrectionToken: requestId });
    batch.set(db.collection('audit_logs').doc(), {
        action: 'CREATE',
        actionType: 'CREATE',
        module: 'EMPLOYEES',
        targetModule: 'EMPLOYEES',
        targetId: targetRef.id,
        actorId: uid,
        actorEmail: authz.email || token.email || 'Admin',
        actorName: authz.name || 'Admin',
        details: `Issued data correction link (${requestId}) for ${applicantName} (${targetRef.id})`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    });
    await batch.commit();

    return { success: true, requestId };
});

/**
 * getCorrectionChallenge
 * Public callable: Returns safe, sanitized challenge metadata for a correction link
 * WITHOUT leaking plaintext verificationDob, verificationPhone, or requestedFieldValues.
 */
exports.getCorrectionChallenge = secureOnCall(async (request) => {
    const { token } = request.data || {};
    if (!token || typeof token !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Correction token is required.');
    }

    const cleanToken = token.trim();
    if (!cleanToken || cleanToken.includes('/') || cleanToken.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid correction token format.');
    }
    const db = admin.firestore();
    const rl = await checkDistributedRateLimit(db, `corr_challenge_${resolveClientIp(request)}`, 20, 60 * 1000);
    if (!rl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many requests. Please wait a minute and try again.');
    }
    const docSnap = await db.collection('correction_requests').doc(cleanToken).get();

    if (!docSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Invalid correction link. This link does not exist.');
    }

    const data = docSnap.data();
    const failedAttempts = data.failedAttempts || 0;
    const isLocked = data.status === 'locked' || failedAttempts >= 5;

    // Check expiry
    let isExpired = false;
    if (data.expiresAt) {
        const expiryDate = data.expiresAt.toDate ? data.expiresAt.toDate() : new Date(data.expiresAt);
        if (expiryDate < new Date()) {
            isExpired = true;
        }
    }

    // Mask phone helper
    const rawPhone = String(data.verificationPhone || '');
    const maskedPhone = rawPhone.length >= 4 ? `XXXXXX${rawPhone.slice(-4)}` : null;

    // Mask email helper
    let maskedEmail = null;
    const rawEmail = String(data.linkedGoogleEmail || '');
    if (rawEmail && rawEmail.includes('@')) {
        const [local, domain] = rawEmail.split('@');
        const first = local.slice(0, 2);
        const last = local.slice(-1);
        maskedEmail = `${first}****${last}@${domain}`;
    }

    return {
        success: true,
        applicantName: data.applicantName || 'Applicant',
        status: isLocked ? 'locked' : (isExpired ? 'expired' : data.status),
        authProvider: data.authProvider || 'manual',
        linkedGoogleEmail: maskedEmail,
        maskedPhone,
        requiresVerification: data.authProvider !== 'google',
        failedAttempts,
        maxAttempts: 5,
        targetType: data.targetType || 'submission',
        expiresAt: data.expiresAt ? (data.expiresAt.toDate ? data.expiresAt.toDate().toISOString() : data.expiresAt) : null
    };
});

/**
 * verifyCorrectionIdentity
 * Verifies candidate's DOB and Phone on the backend.
 * Enforces rate limiting (max 5 attempts).
 * On success, issues an HMAC-signed session token and releases requestedFieldDefinitions/Values.
 */
exports.verifyCorrectionIdentity = secureOnCall(async (request) => {
    const { token, dob, phone } = request.data || {};
    if (!token || typeof token !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Correction token is required.');
    }

    const cleanToken = token.trim();
    if (!cleanToken || cleanToken.includes('/') || cleanToken.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid correction token format.');
    }
    const db = admin.firestore();
    const verifyRl = await checkDistributedRateLimit(db, `corr_verify_${resolveClientIp(request)}`, 20, 60 * 1000);
    if (!verifyRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many verification attempts. Please wait a minute.');
    }
    const docRef = db.collection('correction_requests').doc(cleanToken);
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Correction link does not exist.');
    }

    const data = docSnap.data();

    // Check status
    if (data.status === 'completed') {
        throw new functions.https.HttpsError('failed-precondition', 'This correction link has already been used.');
    }
    if (data.status === 'locked' || (data.failedAttempts || 0) >= 5) {
        throw new functions.https.HttpsError('permission-denied', 'This correction link is locked due to too many failed attempts.');
    }

    // Check expiry (UDF-AUD-87)
    if (data.expiresAt) {
        const expiryDate = data.expiresAt.toDate ? data.expiresAt.toDate() : new Date(data.expiresAt);
        if (expiryDate < new Date()) {
            throw new functions.https.HttpsError('deadline-exceeded', 'This correction link has expired.');
        }
    }

    // Check if Google-linked or authenticated Active Employee owner
    let isGoogleVerified = false;
    if (data.authProvider === 'google' || data.linkedGoogleEmail) {
        if (request.auth && request.auth.token && request.auth.token.email && request.auth.token.email_verified === true) {
            const callerEmail = request.auth.token.email.toLowerCase().trim();
            const targetEmail = (data.linkedGoogleEmail || '').toLowerCase().trim();
            if (callerEmail && targetEmail && callerEmail === targetEmail) {
                isGoogleVerified = true;
            }
        }
    }

    let isAuthenticatedOwner = false;
    if (data.targetType === 'employee' && request.auth && request.auth.token?.firebase?.sign_in_provider !== 'anonymous') {
        const authUid = String(request.auth.uid || '').trim().toLowerCase();
        const authEmpId = String(request.auth.token?.employeeId || '').trim().toLowerCase();
        const authPortalId = String(request.auth.token?.portalId || '').trim().toLowerCase();
        const targetIdLower = String(data.targetId || '').trim().toLowerCase();
        const dataEmpIdLower = String(data.employeeId || '').trim().toLowerCase();
        if (
            (authUid && authUid === targetIdLower) ||
            (authEmpId && (authEmpId === targetIdLower || (dataEmpIdLower && authEmpId === dataEmpIdLower))) ||
            (authPortalId && authPortalId === targetIdLower)
        ) {
            isAuthenticatedOwner = true;
        } else if (data.targetId) {
            // S4-BUG-3: Legacy/issued correction docs may omit employeeId; resolve authoritative employees/{targetId} doc
            const empSnap = await resolveEmployeeDocAdmin(db, String(data.targetId)).catch(() => null);
            if (empSnap && empSnap.exists) {
                const ed = empSnap.data() || {};
                const empDocIdLower = String(empSnap.id || '').trim().toLowerCase();
                const empIdLower = String(ed.employeeId || '').trim().toLowerCase();
                const empPortalIdLower = String(ed.portalId || '').trim().toLowerCase();
                const empUidLower = String(ed.uid || '').trim().toLowerCase();
                const empLinkedUidLower = String(ed.linkedUid || '').trim().toLowerCase();
                if (
                    (authUid && (authUid === empUidLower || authUid === empLinkedUidLower)) ||
                    (authEmpId && (authEmpId === empIdLower || authEmpId === empDocIdLower || authEmpId === empPortalIdLower)) ||
                    (authPortalId && (authPortalId === empPortalIdLower || authPortalId === empDocIdLower))
                ) {
                    isAuthenticatedOwner = true;
                }
            }
        }
    }

    if (!isGoogleVerified && !isAuthenticatedOwner) {
        if (!dob || !phone) {
            throw new functions.https.HttpsError('invalid-argument', 'Date of birth and mobile number are required.');
        }

        // Normalize DOB (YYYY-MM-DD)
        const normalizeDob = (d) => {
            if (!d) return '';
            const clean = String(d).trim().replace(/[/\s]/g, '-');
            const parts = clean.split('-');
            if (parts.length === 3) {
                if (parts[0].length === 4) return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
                if (parts[2].length === 4) return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
            }
            return clean;
        };

        const inputDobNorm = normalizeDob(dob);
        const storedDobNorm = normalizeDob(data.verificationDob);

        // Normalize Phone (last 10 digits)
        const inputPhone10 = String(phone).replace(/\D/g, '').slice(-10);
        const storedPhone10 = String(data.verificationPhone || '').replace(/\D/g, '').slice(-10);

        const dobMatch = Boolean(inputDobNorm && storedDobNorm && inputDobNorm === storedDobNorm);
        const phoneMatch = Boolean(inputPhone10 && storedPhone10 && inputPhone10 === storedPhone10);

        if (!dobMatch || !phoneMatch) {
            const newAttempts = await db.runTransaction(async (tx) => {
                const s = await tx.get(docRef);
                const n = (s.data()?.failedAttempts || 0) + 1;
                tx.update(docRef, {
                    failedAttempts: n,
                    ...(n >= 5 ? { status: 'locked' } : {})
                });
                return n;
            });

            if (newAttempts >= 5) {
                throw new functions.https.HttpsError('permission-denied', 'Verification failed. Link is now locked due to 5 failed attempts.');
            }
            throw new functions.https.HttpsError('unauthenticated', `Verification details do not match. Attempts remaining: ${Math.max(0, 5 - newAttempts)}`);
        }
    }

    // Success! Generate HMAC session token
    const crypto = require('crypto');
    const timestamp = Date.now();
    const sessionPayload = `${cleanToken}:${timestamp}:${data.targetId}`;
    const hmacSecret = process.env.CORRECTION_HMAC_SECRET;
    if (!hmacSecret) {
        console.error('[SECURITY FATAL] CORRECTION_HMAC_SECRET environment variable is missing.');
        throw new functions.https.HttpsError('internal', 'Server security configuration error.');
    }
    const sessionToken = crypto.createHmac('sha256', hmacSecret).update(sessionPayload).digest('hex') + `.${timestamp}`;

    // Store active session token on doc for validation
    await docRef.update({
        activeSessionToken: sessionToken,
        sessionCreatedAt: admin.firestore.FieldValue.serverTimestamp(),
        failedAttempts: 0
    });

    return {
        success: true,
        sessionToken,
        targetId: data.targetId,
        targetType: data.targetType || 'submission',
        requestedFields: data.requestedFields || [],
        requestedFieldValues: data.requestedFieldValues || {},
        requestedFieldDefinitions: data.requestedFieldDefinitions || [],
        originalFormSections: data.originalFormSections || [],
        instructions: data.instructions || '',
        fieldReasons: data.fieldReasons || {},
        applicantName: data.applicantName || ''
    };
});

/**
 * submitCorrectionServer
 * Submits the updated fields directly from the server.
 * Validates the HMAC session token, updates /employees or /onboarding_submissions,
 * recalculates identifiers and duplicate checks, marks correction request completed,
 * and clears activeCorrectionToken.
 */
exports.submitCorrectionServer = secureOnCall(async (request) => {
    const { token, sessionToken, updatedFields } = request.data || {};
    if (!token || !updatedFields || typeof updatedFields !== 'object') {
        throw new functions.https.HttpsError('invalid-argument', 'Token and updatedFields are required.');
    }

    const cleanToken = token.trim();
    if (!cleanToken || cleanToken.includes('/') || cleanToken.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid correction token format.');
    }
    const db = admin.firestore();
    await assertPortalWritable(db, Boolean(request.auth?.token?.isSuperAdmin));
    const docRef = db.collection('correction_requests').doc(cleanToken);
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Correction link does not exist.');
    }

    const reqData = docSnap.data();

    if (reqData.status !== 'pending') {
        throw new functions.https.HttpsError('failed-precondition', 'Correction request is no longer pending.');
    }

    // Check expiry (UDF-AUD-87)
    if (reqData.expiresAt) {
        const expiryDate = reqData.expiresAt.toDate ? reqData.expiresAt.toDate() : new Date(reqData.expiresAt);
        if (expiryDate < new Date()) {
            throw new functions.https.HttpsError('deadline-exceeded', 'Correction link has expired.');
        }
    }

    // Resolve target record first
    const targetCollection = reqData.targetType === 'employee' ? 'employees' : 'onboarding_submissions';
    let targetRef = db.collection(targetCollection).doc(reqData.targetId);
    let targetSnap = await targetRef.get();

    if (!targetSnap.exists && reqData.targetType === 'employee') {
        const qSnap = await db.collection('employees').where('employeeId', '==', reqData.targetId).limit(1).get();
        if (!qSnap.empty) {
            targetRef = qSnap.docs[0].ref;
            targetSnap = qSnap.docs[0];
        }
    }

    if (!targetSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Target ${reqData.targetType} record not found.`);
    }

    const targetData = targetSnap.data();
    // Cross-site tampering guard (#516 / #573): reject if request siteId mismatches target record's authoritative site
    const reqSiteId = String(reqData.siteId || '').trim();
    const targetSiteId = String(targetData.currentSiteId || targetData.siteId || '').trim();
    if (reqSiteId && targetSiteId && reqSiteId !== targetSiteId) {
        throw new functions.https.HttpsError('permission-denied', 'Correction request site does not match the target record.');
    }

    // Authorization: Constant-time HMAC sessionToken OR verified live owner/authorized staff (UDF-AUD-87 / UDF-AUD-436)
    let isAuthorized = false;
    let callerIsSuperAdmin = false;
    let actorId = 'DATA_CORRECTION_SESSION';
    let actorName = 'Candidate / Correction Session';
    let actorRole = 'Candidate';

    if (sessionToken) {
        const hmacCheck = await verifyCorrectionSessionHmac(db, cleanToken, sessionToken, [reqData.targetId, targetSnap.id]);
        if (!hmacCheck.valid) {
            if (hmacCheck.reason === 'superseded') {
                throw new functions.https.HttpsError('permission-denied', 'Correction session has been superseded by a newer session.');
            }
            if (hmacCheck.reason === 'server_config') {
                throw new functions.https.HttpsError('internal', 'Server security configuration error.');
            }
        } else {
            isAuthorized = true;
        }
    }

    if (!isAuthorized && request.auth) {
        const callerUid = request.auth.uid;
        const callerToken = request.auth.token || {};
        const emailVerified = callerToken.email_verified === true;
        const callerEmail = emailVerified ? (callerToken.email || '').toLowerCase().trim() : '';
        const targetEmail = (targetData.linkedGoogleEmail || targetData.email || reqData.linkedGoogleEmail || '').toLowerCase().trim();
        const isOwner = callerUid === targetData.uid || callerUid === targetData.linkedUid || (callerEmail && callerEmail === targetEmail);

        if (isOwner && callerToken.isDisabled !== true) {
            isAuthorized = true;
            actorId = callerUid;
            actorName = callerToken.name || callerEmail || 'Candidate';
        } else {
            const authz = await resolveStaffAuthz(db, callerUid, callerToken, { allowEmployee: true, includeSupervisorSites: true });
            callerIsSuperAdmin = authz.isSuperAdmin;
            const targetSite = targetData.currentSiteId || targetData.siteId || reqData.siteId || '';
            const hasGlobalScope = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('MANAGE_ALL_SITES');
            const hasCorrectionPerm = authz.isSuperAdmin || (authz.isActiveStaff && (
                authz.permissions.includes('SUBMISSIONS_CREATE_CORRECTION_LINK') ||
                authz.permissions.includes('EMPLOYEES_REQUEST_CORRECTION')
            ) && (hasGlobalScope || (targetSite && authz.sitesManaged.includes(targetSite))));

            if (hasCorrectionPerm) {
                isAuthorized = true;
                actorId = callerUid;
                actorName = authz.name || 'Admin';
                actorRole = authz.roleName || 'Staff';
            }
        }
    }

    if (!isAuthorized) {
        throw new functions.https.HttpsError('permission-denied', 'Correction session expired or invalid. Please verify again.');
    }

    await assertPortalWritable(db, callerIsSuperAdmin);

    // Strictly enforce requestedFields whitelist — NEVER fall back to null/allow-all (UDF-AUD-191)
    if (!Array.isArray(reqData.requestedFields) || reqData.requestedFields.length === 0) {
        throw new functions.https.HttpsError('failed-precondition', 'Correction request has no authorized editable fields configured.');
    }
    const allowedFields = new Set(reqData.requestedFields);
    const processedData = {};
    for (const [k, v] of Object.entries(updatedFields)) {
        if (allowedFields.has(k)) {
            processedData[k] = v;
        }
    }
    if (Object.keys(processedData).length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'No permitted correction fields were supplied.');
    }

    const nowIso = new Date().toISOString();
    const updates = {
        updatedAt: nowIso,
        lastUpdated: nowIso,
        activeCorrectionToken: admin.firestore.FieldValue.delete()
    };
    const subSyncUpdates = {
        updatedAt: nowIso,
        lastUpdated: nowIso,
        activeCorrectionToken: admin.firestore.FieldValue.delete()
    };

    if (reqData.targetType === 'employee') {
        for (const [key, value] of Object.entries(processedData)) {
            updates[`profileData.${key}`] = value;
            updates[`data.${key}`] = value;
            if (targetData.formData) {
                updates[`formData.${key}`] = value;
            }
            subSyncUpdates[`formData.${key}`] = value;
            subSyncUpdates[`data.${key}`] = value;
        }
    } else {
        // Reset status back to 'Pending' so submission reappears in HR Review queue (UDF-AUD-87)
        if (targetData.status === 'Correction Requested' || targetData.status === 'Correction Submitted' || targetData.status === 'Rejected') {
            updates.status = 'Pending';
        }
        for (const [key, value] of Object.entries(processedData)) {
            updates[`formData.${key}`] = value;
            if (targetData.data) {
                updates[`data.${key}`] = value;
            }
        }
    }

    // Sync top-level identifiers if modified, enforcing strict server-side validation + Full Name UUID (UDF-AUD-191)
    for (const [fieldKey, fieldVal] of Object.entries(processedData)) {
        const strVal = typeof fieldVal === 'string' ? fieldVal.trim() : (fieldVal?.value || '');
        if (!strVal) continue;
        const keyLower = fieldKey.toLowerCase();
        if (/pan/i.test(keyLower) || fieldKey === 'da8edb18-4bed-41ca-8233-2280b97dac8d') {
            const cleanPan = strVal.toUpperCase();
            if (!/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(cleanPan)) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid PAN format. Must be 10 characters (e.g. ABCDE1234F).');
            }
            updates.panNumber = cleanPan;
            subSyncUpdates.panNumber = cleanPan;
        }
        if (/aadhaar|aadhar/i.test(keyLower) || fieldKey === '18855ee9-0d66-41d6-988b-128b776a8c5b') {
            const cleanAadhaar = strVal.replace(/\D/g, '');
            if (cleanAadhaar.length !== 12) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid Aadhaar format. Must be 12 digits.');
            }
            updates.aadhaarNumber = cleanAadhaar;
            subSyncUpdates.aadhaarNumber = cleanAadhaar;
        }
        if (/uan/i.test(keyLower) || fieldKey === 'f6665f3e-98f4-4d92-8b53-adcaa1993bbe') {
            const cleanUan = strVal.replace(/\D/g, '');
            if (cleanUan.length !== 12) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid UAN format. Must be 12 digits.');
            }
            updates.uanNumber = cleanUan;
            subSyncUpdates.uanNumber = cleanUan;
        }
        if (/phone|mobile|contact/i.test(keyLower) || fieldKey === 'eb3617dc-9f1d-475d-a2db-005b6bc2500c') {
            const cleanPhone = strVal.replace(/\D/g, '').slice(-10);
            if (cleanPhone.length !== 10) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid mobile phone number. Must be 10 digits.');
            }
            updates.phoneNumber = cleanPhone;
            subSyncUpdates.phoneNumber = cleanPhone;
        }
        if (fieldKey === '7debf274-baee-4bac-a137-4b4b46719874' || ((/\bname\b|applicant_?name/i.test(keyLower)) && !/father|mother|spouse|reference|bank/i.test(keyLower))) {
            updates.applicantName = strVal;
            updates.fullName = strVal;
            subSyncUpdates.applicantName = strVal;
            subSyncUpdates.fullName = strVal;
        }
    }

    // Re-run duplicate detection after correction (UDF-AUD-87)
    const mergedForm = {
        ...(targetData.formData || targetData.profileData || targetData.data || {}),
        ...processedData
    };
    const nextAadhaar = String(updates.aadhaarNumber || targetData.aadhaarNumber || targetData.aadhaar || mergedForm['18855ee9-0d66-41d6-988b-128b776a8c5b'] || '').replace(/\D/g, '');
    const nextPan = String(updates.panNumber || targetData.panNumber || targetData.pan || mergedForm['da8edb18-4bed-41ca-8233-2280b97dac8d'] || '').toUpperCase().trim();
    const nextPhone = String(updates.phoneNumber || targetData.phoneNumber || targetData.phone || targetData.contactNumber || mergedForm['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] || '').replace(/\D/g, '').slice(-10);
    const nextEmail = String(targetData.linkedGoogleEmail || targetData.email || mergedForm.email || '').toLowerCase().trim();

    const dupChecks = [
        { field: 'Aadhaar Card', value: nextAadhaar, empFields: ['aadhaar', 'aadhaarNumber'], subFields: ['aadhaar', 'aadhaarNumber'] },
        { field: 'PAN Card', value: nextPan, empFields: ['pan', 'panNumber'], subFields: ['pan', 'panNumber'] },
        { field: 'Contact Number', value: nextPhone, empFields: ['phone', 'phoneNumber', 'contactNumber'], subFields: ['phone', 'phoneNumber', 'contactNumber'] },
        { field: 'Email', value: nextEmail, empFields: ['email', 'linkedGoogleEmail'], subFields: ['email', 'linkedGoogleEmail'] }
    ].filter(c => c.value && c.value.length >= 5);

    const pairedSubSnap = reqData.targetType === 'employee'
        ? await resolveSubmissionDocAdmin(db, targetData.employeeId, targetSnap.id)
        : null;
    const selfDocIds = new Set([targetSnap.id, pairedSubSnap?.id, targetData.submissionId, targetData.portalId].filter(Boolean));
    const recomputedDupMatches = [];

    for (const chk of dupChecks) {
        for (const qf of chk.empFields) {
            const qSnap = await db.collection('employees').where(qf, '==', chk.value).limit(3).get();
            for (const d of qSnap.docs) {
                if (selfDocIds.has(d.id)) continue;
                const ed = d.data() || {};
                if (ed.deletedAt || ed.isDeleted) continue;
                const isRelieved = ed.isRelieved === true || ed.isActive === false;
                recomputedDupMatches.push({
                    matchType: !isRelieved ? 'EXISTING_ACTIVE_EMPLOYEE' : 'EX_EMPLOYEE_REHIRE',
                    matchedField: chk.field,
                    matchedValue: chk.value,
                    matchedId: ed.employeeId || ed.portalId || d.id,
                    matchedName: ed.applicantName || 'Employee',
                    matchedSite: ed.siteName || ed.currentSiteId || 'N/A',
                    details: `${!isRelieved ? 'Active employee' : 'Ex-employee'} matches updated ${chk.field}.`
                });
            }
        }
        for (const sf of chk.subFields) {
            const qSnap = await db.collection('onboarding_submissions').where(sf, '==', chk.value).limit(3).get();
            for (const d of qSnap.docs) {
                if (selfDocIds.has(d.id)) continue;
                const sd = d.data() || {};
                if (sd.deletedAt || sd.isDeleted || sd.status === 'Archived' || sd.status === 'Rejected') continue;
                recomputedDupMatches.push({
                    matchType: 'DUPLICATE_SUBMISSION',
                    matchedField: chk.field,
                    matchedValue: chk.value,
                    matchedId: sd.employeeId || d.id,
                    submissionId: d.id,
                    matchedName: sd.applicantName || 'Candidate',
                    matchedSite: sd.siteName || sd.siteId || 'N/A',
                    details: `Submission (${d.id}) matches updated ${chk.field}.`
                });
            }
        }
    }

    const dupSummary = recomputedDupMatches.length > 0
        ? {
            isDuplicate: true,
            matchType: recomputedDupMatches[0].matchType,
            matchedField: recomputedDupMatches[0].matchedField,
            matchedValue: recomputedDupMatches[0].matchedValue,
            matchedId: recomputedDupMatches[0].matchedId,
            submissionId: recomputedDupMatches[0].submissionId || null,
            matchedName: recomputedDupMatches[0].matchedName,
            matchedSite: recomputedDupMatches[0].matchedSite,
            matches: recomputedDupMatches
        }
        : { isDuplicate: false, matches: [] };
    updates.duplicateMatches = recomputedDupMatches;
    updates.duplicateCheck = dupSummary;
    subSyncUpdates.duplicateMatches = recomputedDupMatches;
    subSyncUpdates.duplicateCheck = dupSummary;

    // Atomic transaction committing target doc, paired submission doc (if employee), request completion, and audit log (UDF-AUD-436 / UDF-AUD-87)
    const auditRef = db.collection('audit_logs').doc();
    await db.runTransaction(async (tx) => {
        const freshReqSnap = await tx.get(docRef);
        if (!freshReqSnap.exists || freshReqSnap.data()?.status !== 'pending') {
            throw new functions.https.HttpsError('failed-precondition', 'Correction request is no longer pending.');
        }

        tx.update(targetRef, updates);
        if (pairedSubSnap && pairedSubSnap.exists) {
            tx.update(pairedSubSnap.ref, subSyncUpdates);
        }
        tx.update(docRef, {
            status: 'completed',
            completedAt: nowIso,
            submittedUpdates: processedData
        });

        tx.set(auditRef, {
            action: 'UPDATE',
            actionType: 'UPDATE',
            category: 'EMPLOYEES',
            targetModule: 'EMPLOYEES',
            details: `Data correction completed for ${reqData.targetType} ${reqData.targetId} via token ${cleanToken}`,
            description: `Data correction completed for ${reqData.targetType} ${reqData.targetId} via token ${cleanToken}`,
            targetId: reqData.targetId,
            actorId,
            actorName,
            actorRole,
            timestamp: admin.firestore.FieldValue.serverTimestamp(),
            performedBy: actorId,
            metadata: {
                requestId: cleanToken,
                targetType: reqData.targetType,
                modifiedFields: Object.keys(processedData)
            }
        });
    });

    console.log(`[submitCorrectionServer] Successfully processed correction ${cleanToken} for ${reqData.targetId}`);
    return { success: true };
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-2: ONBOARDING SUBMISSION SERVER TRIGGER & PIPELINE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * onSubmissionCreated (CLOUD-2)
 * Triggered on Firestore when a new document is created in /onboarding_submissions/{submissionId}.
 * Executes guaranteed server-side duplicate detection, audit logging, and draft cleanup.
 */
exports.onSubmissionCreated = onDocumentCreated({
    document: "onboarding_submissions/{submissionId}",
    timeoutSeconds: 300,
    memory: "1GiB"
}, async (event) => {
    const submissionId = event.params.submissionId;
    const snap = event.data;
    if (!snap) return;

    const data = snap.data() || {};
    const db = admin.firestore();
    console.log(`[TRIGGER: onSubmissionCreated] Processing new submission ${submissionId}...`);

    try {
        const formData = data.formData || data.data || {};

        // 1. Extract candidate identifiers
        const candidateAadhaar = String(
            data.aadhaar || data.aadhaarNumber || formData.aadhaar || formData.aadhaarNumber ||
            formData['18855ee9-0d66-41d6-988b-128b776a8c5b'] || formData['Aadhar Card No'] || ''
        ).replace(/\s+/g, '').trim();

        const candidatePan = String(
            data.pan || data.panNumber || formData.pan || formData.panNumber ||
            formData['da8edb18-4bed-41ca-8233-2280b97dac8d'] || formData['PAN Card No'] || ''
        ).toUpperCase().trim();

        const candidatePhone = String(
            data.phone || data.phoneNumber || data.contactNumber || formData.phone || formData.phoneNumber || formData.contactNumber ||
            formData['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] || formData['Contact Number'] || ''
        ).replace(/[^\d]/g, '').slice(-10);

        let candidateEmail = String(
            data.linkedGoogleEmail || data.email || formData.email || formData.applicantEmail || ''
        ).toLowerCase().trim();

        const checks = [
            {
                field: 'Aadhaar Card',
                value: candidateAadhaar,
                empFields: ['aadhaar', 'aadhaarNumber', 'data.18855ee9-0d66-41d6-988b-128b776a8c5b', 'profileData.18855ee9-0d66-41d6-988b-128b776a8c5b'],
                subFields: ['aadhaar', 'aadhaarNumber', 'formData.18855ee9-0d66-41d6-988b-128b776a8c5b', 'data.18855ee9-0d66-41d6-988b-128b776a8c5b']
            },
            {
                field: 'PAN Card',
                value: candidatePan,
                empFields: ['pan', 'panNumber', 'data.da8edb18-4bed-41ca-8233-2280b97dac8d', 'profileData.da8edb18-4bed-41ca-8233-2280b97dac8d'],
                subFields: ['pan', 'panNumber', 'formData.da8edb18-4bed-41ca-8233-2280b97dac8d', 'data.da8edb18-4bed-41ca-8233-2280b97dac8d']
            },
            {
                field: 'Contact Number',
                value: candidatePhone,
                empFields: ['phone', 'phoneNumber', 'contactNumber', 'data.eb3617dc-9f1d-475d-a2db-005b6bc2500c', 'profileData.eb3617dc-9f1d-475d-a2db-005b6bc2500c'],
                subFields: ['phone', 'phoneNumber', 'contactNumber', 'formData.eb3617dc-9f1d-475d-a2db-005b6bc2500c', 'data.eb3617dc-9f1d-475d-a2db-005b6bc2500c']
            },
            {
                field: 'Email',
                value: candidateEmail,
                empFields: ['email', 'linkedGoogleEmail', 'applicantEmail'],
                subFields: ['email', 'linkedGoogleEmail', 'applicantEmail', 'formData.email']
            }
        ].filter(c => c.value && c.value.length >= 5);

        // 2. Server-side Duplicate Checks across BOTH employees AND onboarding_submissions (UDF-AUD-173)
        const duplicateMatches = [];
        for (const check of checks) {
            let matchedEmp = false;
            for (const qf of check.empFields) {
                const empSnap = await db.collection('employees').where(qf, '==', check.value).limit(3).get();
                for (const empDoc of empSnap.docs) {
                    const emp = empDoc.data();
                    if (!emp.deletedAt && !emp.isDeleted) {
                        const isRelieved = emp.isRelieved === true || emp.isActive === false;
                        const empId = emp.employeeId || emp.portalId || empDoc.id;
                        const empName = emp.applicantName || 'Employee';
                        const siteName = emp.siteName || emp.currentSiteId || 'N/A';

                        duplicateMatches.push({
                            matchType: !isRelieved ? 'EXISTING_ACTIVE_EMPLOYEE' : 'EX_EMPLOYEE_REHIRE',
                            matchedField: check.field,
                            matchedValue: check.value,
                            matchedId: empId,
                            matchedName: empName,
                            matchedSite: siteName,
                            ...(isRelieved ? { relievingDate: emp.relievingDate || 'N/A' } : {}),
                            details: !isRelieved
                                ? `Active employee (${empId} - ${empName}) already exists with this ${check.field}.`
                                : `Ex-employee (${empId} - ${empName}) relieved on ${emp.relievingDate || 'N/A'}.`
                        });
                        matchedEmp = true;
                        break;
                    }
                }
                if (matchedEmp) break;
            }

            let matchedSub = false;
            for (const sf of check.subFields) {
                const subSnap = await db.collection('onboarding_submissions').where(sf, '==', check.value).limit(5).get();
                for (const sDoc of subSnap.docs) {
                    if (sDoc.id === submissionId) continue;
                    const sd = sDoc.data() || {};
                    if (sd.deletedAt || sd.isDeleted || sd.status === 'Archived' || sd.status === 'Rejected') continue;
                    duplicateMatches.push({
                        matchType: 'DUPLICATE_SUBMISSION',
                        matchedField: check.field,
                        matchedValue: check.value,
                        matchedId: sd.employeeId || sDoc.id,
                        submissionId: sDoc.id,
                        matchedName: sd.applicantName || 'Candidate',
                        matchedSite: sd.siteName || sd.siteId || 'N/A',
                        details: `Duplicate submission (${sDoc.id} - ${sd.applicantName || 'Candidate'}) already exists with this ${check.field}.`
                    });
                    matchedSub = true;
                    break;
                }
                if (matchedSub) break;
            }
        }

        // 3. Stamp BOTH duplicateMatches AND structured duplicateCheck (UDF-AUD-173)
        const updates = {};
        if (duplicateMatches.length > 0) {
            const priorityOrder = { EXISTING_ACTIVE_EMPLOYEE: 0, DUPLICATE_SUBMISSION: 1, EX_EMPLOYEE_REHIRE: 2 };
            const sorted = [...duplicateMatches].sort((a, b) => (priorityOrder[a.matchType] ?? 9) - (priorityOrder[b.matchType] ?? 9));
            const primary = sorted[0];
            updates.duplicateMatches = duplicateMatches;
            updates.duplicateCheck = {
                isDuplicate: true,
                matchType: primary.matchType,
                matchedField: primary.matchedField,
                matchedValue: primary.matchedValue,
                matchedId: primary.matchedId,
                submissionId: primary.submissionId || null,
                matchedName: primary.matchedName,
                matchedSite: primary.matchedSite,
                details: primary.details,
                matches: duplicateMatches
            };
            console.log(`[TRIGGER: onSubmissionCreated] Stamped ${duplicateMatches.length} duplicate matches on ${submissionId}`);
        }

        // 4. Server-Side Draft Cleanup (M-16: never delete drafts by unverified email string)
        const draftsToDelete = new Set([submissionId]);
        if (data.isGoogleDraft === true && data.linkedGoogleEmail) {
            const verifiedEmail = String(data.linkedGoogleEmail).toLowerCase().trim();
            const draftsSnap = await db.collection('draft_submissions').where('ownerEmail', '==', verifiedEmail).limit(10).get();
            draftsSnap.docs.forEach(d => {
                if (!data.ownerUid || d.data()?.ownerUid === data.ownerUid) {
                    draftsToDelete.add(d.id);
                }
            });
        }
        if (data.ownerUid) {
            const draftsSnap2 = await db.collection('draft_submissions').where('ownerUid', '==', data.ownerUid).limit(10).get();
            draftsSnap2.docs.forEach(d => draftsToDelete.add(d.id));
        }

        for (const dId of draftsToDelete) {
            try {
                await db.collection('draft_submissions').doc(dId).delete();
                console.log(`[TRIGGER: onSubmissionCreated] Cleaned up draft ${dId}`);
            } catch (delErr) {
                // Non-fatal
            }
        }

        // 5. Append-only server audit log (L-12: do not trust spoofable formData ownerUid/linkedUid as verified actorId)
        await db.collection('audit_logs').add({
            action: 'SUBMIT',
            actionType: 'CREATE',
            module: 'ONBOARDING',
            targetModule: 'ONBOARDING',
            targetId: submissionId,
            actorId: 'onboarding_submission',
            actorName: data.applicantName || 'Candidate',
            details: `New onboarding application submitted for ${data.applicantName || 'Candidate'} (${submissionId})`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        // 5b. Server-side recruiter attribution backfill (applicants cannot read referral_invites directly)
        if (data.inviteId && (!data.recruitedBy || !data.recruitedByName)) {
            try {
                const invSnap = await db.collection('referral_invites').doc(data.inviteId).get();
                if (invSnap.exists) {
                    const invData = invSnap.data() || {};
                    if (!data.recruitedBy && invData.createdBy) updates.recruitedBy = invData.createdBy;
                    if (!data.recruitedByName && invData.createdByName) updates.recruitedByName = invData.createdByName;
                }
            } catch (invErr) {
                console.warn(`[TRIGGER: onSubmissionCreated] Invite recruiter backfill warning for ${submissionId}:`, invErr.message);
            }
        }

        if (Object.keys(updates).length > 0) {
            await snap.ref.update(updates);
        }

        // 6. Automated Server-Side Drive & Sheets Sync (CLOUD-7)
        try {
            console.log(`[TRIGGER: onSubmissionCreated] Initiating automated server-side Drive & Sheets sync for ${submissionId}...`);
            await syncRecordToDriveAndSheetsCore(submissionId, 'submission');
            console.log(`[TRIGGER: onSubmissionCreated] ✅ Automated Drive & Sheets sync completed for ${submissionId}`);
        } catch (syncErr) {
            console.warn(`[TRIGGER: onSubmissionCreated] Background Drive/Sheets sync encountered non-fatal error:`, syncErr.message);
        }

        console.log(`[TRIGGER: onSubmissionCreated] Successfully processed ${submissionId}`);
    } catch (err) {
        console.error(`[TRIGGER: onSubmissionCreated] Error processing ${submissionId}:`, err);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-4: Multi-Level Approval Engine for Leave, Resignation & Account Updates
// ─────────────────────────────────────────────────────────────────────────────

async function resolveEmployeeDocAdmin(db, empId) {
    if (!empId) return null;
    let snap = await db.collection('employees').doc(empId).get();
    if (snap.exists) return snap;
    const byEmpId = await db.collection('employees').where('employeeId', '==', empId).limit(1).get();
    if (!byEmpId.empty) return byEmpId.docs[0];
    const byPortalId = await db.collection('employees').where('portalId', '==', empId).limit(1).get();
    if (!byPortalId.empty) return byPortalId.docs[0];
    return null;
}

async function resolveSubmissionDocAdmin(db, empId, subDocId) {
    if (subDocId) {
        const snap = await db.collection('onboarding_submissions').doc(subDocId).get();
        if (snap.exists) return snap;
    }
    if (!empId) return null;
    const byEmpId = await db.collection('onboarding_submissions').where('employeeId', '==', empId).limit(1).get();
    if (!byEmpId.empty) return byEmpId.docs[0];
    const byId = await db.collection('onboarding_submissions').doc(empId).get();
    if (byId.exists) return byId;
    return null;
}

exports.processRequestReviewServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to review requests.');
    }

    const {
        requestType,
        requestId,
        action,
        comment,
        isBypass,
        updatedRelievingDate,
        targetLevel
    } = request.data || {};

    const typeMap = {
        'LEAVES': 'leave_requests',
        'leave_requests': 'leave_requests',
        'ACCOUNT_UPDATES': 'account_updates',
        'account_updates': 'account_updates',
        'RESIGNATIONS': 'resignations',
        'resignations': 'resignations'
    };
    const collectionName = typeMap[requestType];
    if (!collectionName) {
        throw new functions.https.HttpsError('invalid-argument', `Invalid requestType: "${requestType}". Expected LEAVES, ACCOUNT_UPDATES, or RESIGNATIONS.`);
    }

    if (!requestId || typeof requestId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'requestId is required.');
    }

    const normalizedAction = String(action || '').toUpperCase();
    if (!['APPROVE', 'REJECT', 'REVERT'].includes(normalizedAction)) {
        throw new functions.https.HttpsError('invalid-argument', `Invalid action: "${action}". Expected APPROVE, REJECT, or REVERT.`);
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};

    // 1. Resolve live Firestore caller details, permissions, and sites (UDF-AUD-10 / UDF-AUD-55)
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const callerName = authz.name;
    const callerRoleId = authz.roleId;
    const callerRoleName = authz.roleName;
    const permissions = authz.permissions;

    // SEC: Only SuperAdmin can execute an approval bypass (UDF-AUD-29)
    if (Boolean(isBypass) && !isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmin can execute an approval bypass.');
    }
    const effectiveBypass = Boolean(isBypass) && isSuperAdmin;

    // 2. Permission check
    const moduleMap = {
        'leave_requests': 'LEAVES',
        'account_updates': 'ACCOUNT_UPDATES',
        'resignations': 'RESIGNATIONS'
    };
    const modId = moduleMap[collectionName];

    let hasPerm = isSuperAdmin;
    if (!hasPerm) {
        if (normalizedAction === 'APPROVE') {
            hasPerm = permissions.includes(`${modId}_APPROVE`);
        } else if (normalizedAction === 'REJECT') {
            hasPerm = permissions.includes(`${modId}_REJECT`) || permissions.includes(`${modId}_APPROVE`);
        } else if (normalizedAction === 'REVERT') {
            hasPerm = permissions.includes(`${modId}_REVERT_DECISION`) || permissions.includes(`${modId}_APPROVE`);
        }
    }

    if (!hasPerm) {
        throw new functions.https.HttpsError('permission-denied', `Missing permission to ${normalizedAction.toLowerCase()} ${modId} requests.`);
    }

    // 3. Fetch request document
    const reqRef = db.collection(collectionName).doc(requestId);
    const reqSnap = await reqRef.get();
    if (!reqSnap.exists) {
        throw new functions.https.HttpsError('not-found', `${modId} request "${requestId}" not found.`);
    }
    const reqData = reqSnap.data();

    // Reject duplicate APPROVE / REJECT replays on already-finalized requests (UDF-AUD-466)
    if ((normalizedAction === 'APPROVE' || normalizedAction === 'REJECT') && (reqData.status === 'Approved' || reqData.status === 'Rejected')) {
        throw new functions.https.HttpsError('failed-precondition', `Request is already ${reqData.status}. Revert before re-processing.`);
    }

    const siteId = reqData.siteId || '';

    // 4. Site authorization check (H-08: module-specific global scope only)
    if (!isSuperAdmin) {
        const hasGlobalScope = permissions.includes(`${modId}_VIEW_SCOPE_ALL`);

        if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${siteId || 'Unassigned'}".`);
        }
    }

    // 5. Workflow level progression (synchronized with workflowHelper.ts isRoleAssignedToSite — UDF-AUD-55)
    // COST-05 + COST-06: Use short-TTL server cache + field-projected staff lookup for routing.
    const [wfSnap, sitesSnap, rolesSnap, staffSnap] = await Promise.all([
        getCachedServerDoc(db, 'settings/workflows', 30000),
        getCachedServerDoc(db, 'settings/sites', 30000),
        getCachedServerCollection(db, 'roles', 30000),
        getCachedServerCollection(db, 'staff_accounts', 15000, ['roleId', 'sitesManaged', 'isDisabled', 'isActive'])
    ]);

    const wfConfigs = wfSnap.exists ? (wfSnap.data().configs || []) : [];
    const wfConfig = wfConfigs.find(c => c && c.moduleId === modId);
    const levels = wfConfig && Array.isArray(wfConfig.levels) ? wfConfig.levels : [];
    const maxLevels = levels.length > 0 ? Math.max(...levels.map(l => l.level)) : 1;
    const currentLevel = Number(reqData.currentLevel) || 1;

    const siteList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
    const targetSite = siteId ? siteList.find(s => s && s.id === siteId) : null;
    const rolesMap = new Map();
    rolesSnap.forEach(d => rolesMap.set(d.id, d.data()));
    const activeStaffList = [];
    staffSnap.forEach(d => {
        const s = d.data();
        if (s && s.isDisabled !== true && s.isActive !== false) {
            activeStaffList.push({ id: d.id, uid: d.id, ...s });
        }
    });

    // SEC: Verify caller is authorized for the effective active workflow level for this site (UDF-AUD-55)
    if (!isSuperAdmin && levels.length > 0) {
        let effectiveLvl = currentLevel;
        let currentLevelConfig = levels.find(l => l.level === effectiveLvl);
        while (
            effectiveLvl < maxLevels &&
            currentLevelConfig &&
            currentLevelConfig.roleId &&
            !isRoleAssignedToSiteServer(currentLevelConfig.roleId, targetSite, activeStaffList, rolesMap, modId)
        ) {
            effectiveLvl++;
            currentLevelConfig = levels.find(l => l.level === effectiveLvl);
        }
        if (
            currentLevelConfig &&
            currentLevelConfig.roleId &&
            isRoleAssignedToSiteServer(currentLevelConfig.roleId, targetSite, activeStaffList, rolesMap, modId) &&
            callerRoleId !== currentLevelConfig.roleId
        ) {
            throw new functions.https.HttpsError(
                'permission-denied',
                `Your role (${callerRoleName || callerRoleId}) is not authorized to act on Level ${effectiveLvl} of this request.`
            );
        }
    }

    let newStatus = reqData.status;
    let newLevel = currentLevel;
    let nextLevelRoleId = null;
    let isProcessed = reqData.isProcessed;

    if (normalizedAction === 'REJECT') {
        newStatus = 'Rejected';
    } else if (normalizedAction === 'REVERT') {
        // Clamp REVERT targetLevel strictly backwards to prevent forward level jumping (UDF-AUD-466)
        const requestedTarget = Number(targetLevel) || 1;
        if (reqData.status === 'Pending') {
            if (currentLevel <= 1) {
                throw new functions.https.HttpsError('failed-precondition', 'Pending request is already at Level 1 and cannot be reverted further.');
            }
            const maxAllowedRevert = currentLevel - 1;
            if (!isSuperAdmin && requestedTarget > maxAllowedRevert) {
                throw new functions.https.HttpsError('permission-denied', `Cannot jump forward to Level ${requestedTarget} during REVERT.`);
            }
            newLevel = Math.max(1, Math.min(requestedTarget, maxAllowedRevert));
        } else {
            // Reverting an Approved / Rejected request back to Pending
            newLevel = Math.max(1, Math.min(requestedTarget, currentLevel));
        }
        newStatus = 'Pending';
    } else if (normalizedAction === 'APPROVE') {
        if (!effectiveBypass && currentLevel < maxLevels) {
            // Advance to next workflow level whose role is actually assigned to this site (UDF-AUD-55)
            let nextLvl = currentLevel + 1;
            let foundNext = levels.find(l =>
                l.level === nextLvl &&
                l.roleId &&
                isRoleAssignedToSiteServer(l.roleId, targetSite, activeStaffList, rolesMap, modId)
            );
            while (!foundNext && nextLvl < maxLevels) {
                nextLvl++;
                foundNext = levels.find(l =>
                    l.level === nextLvl &&
                    l.roleId &&
                    isRoleAssignedToSiteServer(l.roleId, targetSite, activeStaffList, rolesMap, modId)
                );
            }
            if (foundNext) {
                newLevel = nextLvl;
                newStatus = 'Pending';
                nextLevelRoleId = foundNext.roleId;
            } else {
                // No higher assigned levels configured for this site -> Final Approval
                newStatus = 'Approved';
                newLevel = maxLevels;
            }
        } else {
            // Final Approval
            newStatus = 'Approved';
            newLevel = maxLevels;
        }
    }

    const historyEntry = {
        level: currentLevel,
        actionBy: callerName,
        actionByRole: callerRoleName,
        timestamp: new Date().toISOString(),
        status: normalizedAction === 'APPROVE' ? 'Approved' : (normalizedAction === 'REJECT' ? 'Rejected' : 'Reverted'),
        comments: comment || (normalizedAction === 'REVERT' ? `Reverted to Level ${newLevel}` : '')
    };

    const empSnap = await resolveEmployeeDocAdmin(db, reqData.employeeId);
    const subSnap = (empSnap && empSnap.exists)
        ? await resolveSubmissionDocAdmin(db, reqData.employeeId, empSnap.id)
        : await resolveSubmissionDocAdmin(db, reqData.employeeId, reqData.submissionId);
    const authToggleTasks = [];
    const postTxEffects = [];

    // #490: Strictly validate YYYY-MM-DD leave date range and require 1..365 valid days
    const computeStrictLeaveDays = (startStr, endStr) => {
        const parseYmd = (s) => {
            const m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (!m) return null;
            const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
            const dt = new Date(Date.UTC(y, mo - 1, d));
            if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
            return { y, mo, d, ms: dt.getTime() };
        };
        const start = parseYmd(startStr);
        const end = parseYmd(endStr);
        if (!start || !end) return null;
        const days = Math.round((end.ms - start.ms) / (1000 * 3600 * 24)) + 1;
        if (!Number.isInteger(days) || days < 1 || days > 365) return null;
        return days;
    };

    // #579: Prevent Firestore dot-path injection or prototype keys in account update fieldId
    const isValidAccountUpdateFieldId = (id) => (
        typeof id === 'string' &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
        id !== '__proto__' &&
        id !== 'constructor' &&
        id !== 'prototype'
    );

    if (normalizedAction === 'REVERT') {
        if (collectionName === 'leave_requests' && reqData.status === 'Approved') {
            const recordedDeducted = (typeof reqData.deductedDays === 'number' && Number.isFinite(reqData.deductedDays) && reqData.deductedDays >= 0)
                ? reqData.deductedDays
                : null;
            const refundDays = recordedDeducted !== null
                ? recordedDeducted
                : computeStrictLeaveDays(reqData.startDate, reqData.endDate);
            if (refundDays !== null && refundDays > 0 && empSnap && empSnap.exists) {
                const keyMap = { 'Casual Leave': 'casual', 'Sick Leave': 'sick', 'Earned Leave': 'earned', 'Privilege Leave': 'privilege' };
                const balanceKey = keyMap[reqData.leaveType] || String(reqData.leaveType || '').toLowerCase();
                postTxEffects.push({ type: 'LEAVE_REFUND', daysTaken: refundDays, balanceKey });
            }
        } else if (collectionName === 'resignations' && (reqData.status === 'Approved' || reqData.resignationStatus === 'Relieved' || reqData.resignationStatus === 'Notice Period')) {
            if (empSnap && empSnap.exists) {
                const empData = empSnap.data();
                postTxEffects.push({
                    type: 'UPDATE_EMP',
                    updates: {
                        isActive: true,
                        status: 'Active',
                        isRelieved: false,
                        resignationStatus: 'Active',
                        relievingDate: admin.firestore.FieldValue.delete(),
                        pendingRelievingDate: admin.firestore.FieldValue.delete(),
                        relievingReason: admin.firestore.FieldValue.delete(),
                        relievingRemarks: admin.firestore.FieldValue.delete()
                    }
                });
                const linkedUid = empData.linkedUid || empData.uid || empData.portalId || empData.ownerUid;
                if (linkedUid && linkedUid.length > 5) {
                    authToggleTasks.push({ uid: linkedUid, disabled: false });
                }
            }
            if (subSnap && subSnap.exists) {
                postTxEffects.push({
                    type: 'UPDATE_SUB',
                    updates: {
                        isActive: true,
                        status: 'Approved',
                        isRelieved: false,
                        resignationStatus: 'Active',
                        relievingDate: admin.firestore.FieldValue.delete()
                    }
                });
            }
        } else if (collectionName === 'account_updates' && reqData.status === 'Approved' && reqData.previousValue !== undefined && reqData.fieldId) {
            if (!isValidAccountUpdateFieldId(reqData.fieldId)) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid field identifier in account update request.');
            }
            if (empSnap && empSnap.exists) {
                postTxEffects.push({
                    type: 'UPDATE_EMP',
                    updates: {
                        [`profileData.${reqData.fieldId}`]: reqData.previousValue,
                        [`data.${reqData.fieldId}`]: reqData.previousValue,
                        lastUpdated: new Date().toISOString()
                    }
                });
            }
        }
    } else if (normalizedAction === 'APPROVE' && newStatus === 'Approved') {
        if (collectionName === 'leave_requests') {
            const daysTaken = computeStrictLeaveDays(reqData.startDate, reqData.endDate);
            if (daysTaken === null) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid leave date range. End date must be on or after start date (1–365 valid days).');
            }
            if (empSnap && empSnap.exists) {
                const keyMap = { 'Casual Leave': 'casual', 'Sick Leave': 'sick', 'Earned Leave': 'earned', 'Privilege Leave': 'privilege' };
                const balanceKey = keyMap[reqData.leaveType] || String(reqData.leaveType || '').toLowerCase();
                let defaultQuota = 12;
                try {
                    const polSnap = await db.collection('settings').doc('leave_policy').get();
                    if (polSnap.exists && Array.isArray(polSnap.data().leaveTypes)) {
                        const matchedType = polSnap.data().leaveTypes.find(lt =>
                            (lt.typeId && lt.typeId.toLowerCase() === balanceKey.toLowerCase()) ||
                            (lt.label && (lt.label.toLowerCase().includes(balanceKey) || balanceKey.includes(lt.label.toLowerCase())))
                        );
                        if (matchedType && typeof matchedType.defaultQuota === 'number') {
                            defaultQuota = matchedType.defaultQuota;
                        }
                    }
                } catch (e) {
                    console.warn('[processRequestReviewServer] Could not fetch leave policy:', e.message);
                }
                postTxEffects.push({ type: 'LEAVE_DEDUCT', daysTaken, balanceKey, defaultQuota });
            }
        } else if (collectionName === 'account_updates' && reqData.fieldId && empSnap && empSnap.exists) {
            if (!isValidAccountUpdateFieldId(reqData.fieldId)) {
                throw new functions.https.HttpsError('invalid-argument', 'Invalid field identifier in account update request.');
            }
            const fieldId = reqData.fieldId;
            const requestedValue = reqData.requestedValue;
            const empUpdates = {
                [`profileData.${fieldId}`]: requestedValue,
                [`data.${fieldId}`]: requestedValue,
                lastUpdated: new Date().toISOString()
            };
            const checkText = `${fieldId} ${reqData.fieldLabel || ''} ${reqData.fieldName || ''}`.toLowerCase();
            if (/pan/i.test(checkText)) empUpdates.panNumber = String(requestedValue).toUpperCase().trim();
            if (/aadhaar|aadhar/i.test(checkText)) empUpdates.aadhaarNumber = String(requestedValue).replace(/\s+/g, '');
            if (/uan/i.test(checkText)) empUpdates.uanNumber = String(requestedValue).replace(/\s+/g, '');
            if (/esic/i.test(checkText)) empUpdates.esicNumber = String(requestedValue).trim();
            if (/phone|mobile/i.test(checkText)) empUpdates.phoneNumber = String(requestedValue).trim();
            if (/\bname\b|applicant/i.test(checkText) && !/father|mother|spouse|guardian|nominee/i.test(checkText)) {
                empUpdates.applicantName = requestedValue;
            }
            if (/bank\s*acc|account\s*num/i.test(checkText)) empUpdates.bankAccountNumber = requestedValue;
            if (/ifsc/i.test(checkText)) empUpdates.ifscCode = String(requestedValue).toUpperCase().trim();
            postTxEffects.push({ type: 'UPDATE_EMP', updates: empUpdates });

            if (subSnap && subSnap.exists) {
                const subUpdates = {
                    [`formData.${fieldId}`]: requestedValue,
                    [`data.${fieldId}`]: requestedValue,
                    lastUpdated: new Date().toISOString()
                };
                if (empUpdates.panNumber) subUpdates.panNumber = empUpdates.panNumber;
                if (empUpdates.aadhaarNumber) subUpdates.aadhaarNumber = empUpdates.aadhaarNumber;
                if (empUpdates.uanNumber) subUpdates.uanNumber = empUpdates.uanNumber;
                if (empUpdates.esicNumber) subUpdates.esicNumber = empUpdates.esicNumber;
                if (empUpdates.phoneNumber) subUpdates.phoneNumber = empUpdates.phoneNumber;
                if (empUpdates.applicantName) subUpdates.applicantName = empUpdates.applicantName;
                postTxEffects.push({ type: 'UPDATE_SUB', updates: subUpdates });
            }
        } else if (collectionName === 'resignations' && empSnap && empSnap.exists) {
            const effectiveRelDate = updatedRelievingDate || reqData.relievingDate;
            const today = new Date();
            today.setHours(23, 59, 59, 999);
            const relDateObj = new Date(effectiveRelDate);
            const isPastOrToday = !isNaN(relDateObj.getTime()) && relDateObj <= today;
            const empData = empSnap.data();

            if (isPastOrToday) {
                const lastSite = empData.currentSiteId || empData.siteId || empData.lastSiteId || null;
                postTxEffects.push({
                    type: 'UPDATE_EMP',
                    updates: {
                        isActive: false,
                        status: 'Relieved',
                        isRelieved: true,
                        lastSiteId: lastSite,
                        previousSiteId: lastSite,
                        currentSiteId: null,
                        assignedSiteIds: [],
                        activeAssignments: [],
                        relievingDate: effectiveRelDate,
                        relievingReason: reqData.reason || 'Resignation'
                    }
                });
                isProcessed = true;
                const linkedUid = empData.linkedUid || empData.uid || empData.portalId || empData.ownerUid;
                if (linkedUid && linkedUid !== 'none' && linkedUid.length > 5) {
                    authToggleTasks.push({ uid: linkedUid, disabled: true });
                }
            } else {
                postTxEffects.push({
                    type: 'UPDATE_EMP',
                    updates: {
                        resignationStatus: 'Notice Period',
                        pendingRelievingDate: effectiveRelDate,
                        relievingDate: effectiveRelDate,
                        relievingReason: reqData.reason || 'Resignation'
                    }
                });
                isProcessed = false;
            }
            if (subSnap && subSnap.exists) {
                postTxEffects.push({
                    type: 'UPDATE_SUB',
                    updates: isPastOrToday
                        ? { isActive: false, status: 'Relieved', isRelieved: true, currentSiteId: null, assignedSiteIds: [], activeAssignments: [], relievingDate: effectiveRelDate, relievingReason: reqData.reason || 'Resignation' }
                        : { resignationStatus: 'Notice Period', pendingRelievingDate: effectiveRelDate, relievingDate: effectiveRelDate, relievingReason: reqData.reason || 'Resignation' }
                });
            }
        }
    }

    const reqUpdates = {
        status: newStatus,
        currentLevel: newLevel,
        approvalHistory: [...(reqData.approvalHistory || []), historyEntry],
        lastActionAt: admin.firestore.FieldValue.serverTimestamp()
    };
    if (comment) reqUpdates.adminComments = comment;
    if (updatedRelievingDate) reqUpdates.relievingDate = updatedRelievingDate;
    if (typeof isProcessed === 'boolean') reqUpdates.isProcessed = isProcessed;

    // 6. Execute atomic transaction preventing concurrent double approval/leave deduction (UDF-AUD-466)
    const auditRef = db.collection('audit_logs').doc();
    const notifRef = db.collection('notifications').doc();
    const nextNotifRef = nextLevelRoleId ? db.collection('notifications').doc() : null;

    await db.runTransaction(async (tx) => {
        const freshReqSnap = await tx.get(reqRef);
        if (!freshReqSnap.exists) {
            throw new functions.https.HttpsError('not-found', `${modId} request "${requestId}" not found.`);
        }
        const freshData = freshReqSnap.data() || {};
        if ((normalizedAction === 'APPROVE' || normalizedAction === 'REJECT') && (freshData.status === 'Approved' || freshData.status === 'Rejected')) {
            throw new functions.https.HttpsError('failed-precondition', `Request is already ${freshData.status}. Revert before re-processing.`);
        }
        if (freshData.status !== reqData.status || Number(freshData.currentLevel || 1) !== currentLevel) {
            throw new functions.https.HttpsError('aborted', 'Request state changed concurrently. Please refresh and retry.');
        }

        let empTxSnap = null;
        if (empSnap && empSnap.exists) {
            empTxSnap = await tx.get(empSnap.ref);
        }

        const reqTxExtra = {};
        for (const eff of postTxEffects) {
            if (eff.type === 'LEAVE_DEDUCT' && empTxSnap && empTxSnap.exists) {
                const ed = empTxSnap.data() || {};
                const curBal = (ed.leaveBalance && ed.leaveBalance[eff.balanceKey] !== undefined && !isNaN(Number(ed.leaveBalance[eff.balanceKey])))
                    ? Number(ed.leaveBalance[eff.balanceKey])
                    : eff.defaultQuota;
                const nextBal = Math.max(0, curBal - eff.daysTaken);
                const actualDeducted = Math.max(0, curBal - nextBal);
                reqTxExtra.deductedDays = actualDeducted;
                tx.update(empSnap.ref, {
                    [`leaveBalance.${eff.balanceKey}`]: nextBal
                });
                appendLeaveLedgerEntry(tx, db, {
                    employeeId: ed.employeeId || reqData.employeeId || empSnap.id,
                    employeeDocId: empSnap.id,
                    siteId: ed.currentSiteId || ed.siteId || reqData.siteId || '',
                    leaveType: reqData.leaveType || eff.balanceKey,
                    balanceKey: eff.balanceKey,
                    entryType: 'DEBIT_APPROVAL',
                    previousBalance: curBal,
                    delta: nextBal - curBal,
                    newBalance: nextBal,
                    requestId,
                    reason: `Leave approved (${reqData.startDate || ''} to ${reqData.endDate || ''})`,
                    actorId: uid,
                    actorName: callerName,
                    actorEmail: authz.email || token.email || ''
                });
            } else if (eff.type === 'LEAVE_REFUND' && empTxSnap && empTxSnap.exists) {
                const ed = empTxSnap.data() || {};
                const curBal = (ed.leaveBalance && ed.leaveBalance[eff.balanceKey] !== undefined && !isNaN(Number(ed.leaveBalance[eff.balanceKey])))
                    ? Number(ed.leaveBalance[eff.balanceKey])
                    : 0;
                const nextBal = curBal + eff.daysTaken;
                reqTxExtra.deductedDays = admin.firestore.FieldValue.delete();
                tx.update(empSnap.ref, {
                    [`leaveBalance.${eff.balanceKey}`]: nextBal
                });
                appendLeaveLedgerEntry(tx, db, {
                    employeeId: ed.employeeId || reqData.employeeId || empSnap.id,
                    employeeDocId: empSnap.id,
                    siteId: ed.currentSiteId || ed.siteId || reqData.siteId || '',
                    leaveType: reqData.leaveType || eff.balanceKey,
                    balanceKey: eff.balanceKey,
                    entryType: 'CREDIT_REVERT',
                    previousBalance: curBal,
                    delta: eff.daysTaken,
                    newBalance: nextBal,
                    requestId,
                    reason: comment || `Reverted approved leave request (${reqData.startDate || ''} to ${reqData.endDate || ''})`,
                    actorId: uid,
                    actorName: callerName,
                    actorEmail: authz.email || token.email || ''
                });
            } else if (eff.type === 'UPDATE_EMP' && empTxSnap && empTxSnap.exists) {
                tx.update(empSnap.ref, eff.updates);
            } else if (eff.type === 'UPDATE_SUB' && subSnap && subSnap.exists) {
                tx.update(subSnap.ref, eff.updates);
            }
        }

        tx.update(reqRef, {
            ...reqUpdates,
            ...reqTxExtra,
            approvalHistory: [...(freshData.approvalHistory || []), historyEntry]
        });

        tx.set(auditRef, {
            action: normalizedAction === 'APPROVE' ? 'APPROVAL' : (normalizedAction === 'REJECT' ? 'REJECTION' : 'STATUS_CHANGE'),
            actionType: normalizedAction === 'APPROVE' ? 'APPROVAL' : (normalizedAction === 'REJECT' ? 'REJECTION' : 'STATUS_CHANGE'),
            category: modId,
            module: modId,
            targetModule: modId,
            targetId: requestId,
            actorId: uid,
            actorEmail: authz.email || token.email || 'Admin',
            actorName: callerName,
            details: `${normalizedAction} on ${modId} request for ${reqData.employeeName || reqData.employeeId} (${requestId}) - Status: ${newStatus}, Level: ${newLevel}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        let empMsg = `Your ${modId.replace('_', ' ')} request status is now ${newStatus}.`;
        if (normalizedAction === 'APPROVE') {
            empMsg = newStatus === 'Approved'
                ? `Your ${reqData.leaveType || modId.replace('_', ' ')} request has been fully approved.`
                : `Your ${reqData.leaveType || modId.replace('_', ' ')} request was approved at Level ${currentLevel} (now Level ${newLevel}).`;
        } else if (normalizedAction === 'REJECT') {
            empMsg = `Your ${reqData.leaveType || modId.replace('_', ' ')} request was rejected.`;
        } else if (normalizedAction === 'REVERT') {
            empMsg = `Your ${reqData.leaveType || modId.replace('_', ' ')} request was reverted to Level ${newLevel}.`;
        }

        const notifLinks = { 'leave_requests': 'EMPLOYEE_LEAVE_REQUESTS', 'account_updates': 'EMPLOYEE_ACCOUNT_UPDATES', 'resignations': 'EMPLOYEE_RESIGNATION' };
        const adminNotifLinks = { 'leave_requests': 'ADMIN_PORTAL_LEAVE_MANAGEMENT', 'account_updates': 'ADMIN_PORTAL_ACCOUNT_UPDATE_MANAGEMENT', 'resignations': 'ADMIN_PORTAL_RESIGNATION_MANAGEMENT' };

        tx.set(notifRef, {
            targetUserId: reqData.employeeId,
            message: empMsg,
            type: newStatus === 'Approved' ? 'success' : (newStatus === 'Rejected' ? 'error' : 'info'),
            link: notifLinks[collectionName] || 'EMPLOYEE_DASHBOARD',
            read: false,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            timestamp: new Date().toISOString()
        });

        if (nextNotifRef && nextLevelRoleId) {
            tx.set(nextNotifRef, {
                targetUserId: `ROLE:${nextLevelRoleId}`,
                message: `Pending ${modId.replace('_', ' ')} Approval for ${reqData.employeeName || reqData.employeeId} (Level ${newLevel})`,
                type: 'info',
                link: adminNotifLinks[collectionName] || 'ADMIN_DASHBOARD',
                read: false,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                timestamp: new Date().toISOString()
            });
        }
    });

    for (const authTask of authToggleTasks) {
        try {
            await admin.auth().updateUser(authTask.uid, { disabled: authTask.disabled });
        } catch (authErr) {
            console.warn(`[processRequestReviewServer] Could not update Auth user ${authTask.uid}:`, authErr.message);
        }
    }

    console.log(`[processRequestReviewServer] Successfully processed ${modId}/${requestId}: ${normalizedAction} -> Status: ${newStatus}, Level: ${newLevel}`);

    return {
        success: true,
        requestId,
        status: newStatus,
        currentLevel: newLevel
    };
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-5: Atomic Employee Lifecycle State Machine
// ─────────────────────────────────────────────────────────────────────────────

exports.approveOnboardingServer = secureOnCall({ timeoutSeconds: 180, memory: '512MiB' }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to approve onboarding.');
    }

    const {
        submissionId,
        assignedEmployeeId,
        siteId,
        joiningDate,
        profileCompletionData,
        comments,
        customRecruiter,
        isBypass
    } = request.data || {};

    if (!submissionId || typeof submissionId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'submissionId is required.');
    }
    if (!assignedEmployeeId || typeof assignedEmployeeId !== 'string' || !assignedEmployeeId.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'assignedEmployeeId is required (e.g. HY123456).');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    // Verify permission: SUBMISSIONS_APPROVE or SuperAdmin (UDF-AUD-10)
    if (!isSuperAdmin && !permissions.includes('SUBMISSIONS_APPROVE')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SUBMISSIONS_APPROVE.');
    }

    const cleanEmpId = assignedEmployeeId.trim().toUpperCase();

    // 1. Check if assigned Employee ID is already taken across employees & onboarding_submissions
    const [empDocCheck, empFieldCheck, subFieldCheck] = await Promise.all([
        db.collection('employees').doc(cleanEmpId).get(),
        db.collection('employees').where('employeeId', '==', cleanEmpId).limit(1).get(),
        db.collection('onboarding_submissions').where('employeeId', '==', cleanEmpId).limit(1).get()
    ]);
    if (empDocCheck.exists || !empFieldCheck.empty) {
        throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanEmpId}" is already taken by an existing employee.`);
    }
    if (!subFieldCheck.empty && subFieldCheck.docs[0].id !== submissionId) {
        throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanEmpId}" is already assigned to submission "${subFieldCheck.docs[0].id}".`);
    }

    // 2. Fetch submission doc
    const subRef = db.collection('onboarding_submissions').doc(submissionId);
    const subSnap = await subRef.get();
    if (!subSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Submission "${submissionId}" not found.`);
    }
    const subData = subSnap.data();

    // 2.5 Live server-side gatekeeper check against duplicate active employees and unresolved duplicate submissions (UDF-AUD-319)
    const rawForm = subData.formData || subData.profileData || subData.data || {};
    const isRepeatedPlaceholder = (val) => /^(\d)\1{6,}$/.test(val);
    const liveAadhaar = String(subData.aadhaarNumber || subData.aadhaar || rawForm['18855ee9-0d66-41d6-988b-128b776a8c5b'] || '').replace(/\D/g, '');
    const livePan = String(subData.panNumber || subData.pan || rawForm['da8edb18-4bed-41ca-8233-2280b97dac8d'] || '').toUpperCase().trim();
    const livePhone = String(subData.phoneNumber || subData.phone || subData.contactNumber || rawForm['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] || '').replace(/\D/g, '').slice(-10);
    const liveUan = String(subData.uanNumber || subData.uan || rawForm['f6665f3e-98f4-4d92-8b53-adcaa1993bbe'] || '').replace(/\D/g, '');

    const liveDupChecks = [
        { field: 'Aadhaar Card', value: (liveAadhaar.length === 12 && !isRepeatedPlaceholder(liveAadhaar)) ? liveAadhaar : '', empFields: ['aadhaar', 'aadhaarNumber'], subFields: ['aadhaar', 'aadhaarNumber'] },
        { field: 'PAN Card', value: /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(livePan) ? livePan : '', empFields: ['pan', 'panNumber'], subFields: ['pan', 'panNumber'] },
        { field: 'Contact Number', value: (livePhone.length === 10 && !isRepeatedPlaceholder(livePhone)) ? livePhone : '', empFields: ['phone', 'phoneNumber', 'contactNumber'], subFields: ['phone', 'phoneNumber', 'contactNumber'] },
        { field: 'UAN Number', value: (liveUan.length === 12 && !isRepeatedPlaceholder(liveUan)) ? liveUan : '', empFields: ['uan', 'uanNumber'], subFields: ['uan', 'uanNumber'] }
    ].filter(c => Boolean(c.value));

    for (const chk of liveDupChecks) {
        for (const ef of chk.empFields) {
            const qSnap = await db.collection('employees').where(ef, '==', chk.value).limit(3).get();
            for (const d of qSnap.docs) {
                const ed = d.data() || {};
                if (ed.deletedAt || ed.isDeleted) continue;
                if (d.id === submissionId || ed.submissionId === submissionId) continue;
                const isRelieved = ed.isRelieved === true || ed.isActive === false;
                if (!isRelieved) {
                    throw new functions.https.HttpsError('failed-precondition', `Cannot Approve: Active employee "${ed.applicantName || 'Employee'}" (${ed.employeeId || d.id}) already exists with the same ${chk.field} (${chk.value}). Duplicate employment under multiple IDs is not permitted.`);
                }
            }
        }
        for (const sf of chk.subFields) {
            // AUD-3A: Do not cap at limit(5) — 5+ rejected/deleted rows must never hide an active pending duplicate
            const qSnap = await db.collection('onboarding_submissions').where(sf, '==', chk.value).get();
            for (const d of qSnap.docs) {
                if (d.id === submissionId) continue;
                const sd = d.data() || {};
                if (sd.deletedAt || sd.isDeleted || sd.status === 'Rejected' || sd.status === 'Archived' || sd.status === 'Deleted') continue;
                if (sd.status === 'Approved' && (sd.isRelieved === true || sd.isActive === false)) continue;
                throw new functions.https.HttpsError('failed-precondition', `Cannot Approve: Duplicate submission detected (${d.id}) matching ${chk.field} (${chk.value}) with status "${sd.status || 'Pending'}".`);
            }
        }
    }

    const storedDupMatches = [
        ...(Array.isArray(subData.duplicateCheck?.matches) ? subData.duplicateCheck.matches : []),
        ...(subData.duplicateCheck?.matchType ? [subData.duplicateCheck] : [])
    ];
    if (subData.duplicateCheck?.isDuplicate) {
        const activeEmpDup = storedDupMatches.find(m => m && m.matchType === 'EXISTING_ACTIVE_EMPLOYEE');
        if (activeEmpDup) {
            let empStillBlocking = true;
            if (activeEmpDup.matchedId) {
                const dupEmpSnap = await resolveEmployeeDocAdmin(db, String(activeEmpDup.matchedId));
                if (!dupEmpSnap || !dupEmpSnap.exists) {
                    empStillBlocking = false;
                } else {
                    const ed = dupEmpSnap.data() || {};
                    if (ed.deletedAt || ed.isDeleted || ed.isRelieved === true || ed.isActive === false) {
                        empStillBlocking = false;
                    }
                }
            }
            if (empStillBlocking) {
                throw new functions.https.HttpsError('failed-precondition', `Cannot Approve: Active employee "${activeEmpDup.matchedName || 'Employee'}" (${activeEmpDup.matchedId || 'Unknown'}) already exists with the same ${activeEmpDup.matchedField || 'identifier'} (${activeEmpDup.matchedValue || ''}). Duplicate employment under multiple IDs is not permitted.`);
            }
        }
        const subDup = storedDupMatches.find(m => m && m.matchType === 'DUPLICATE_SUBMISSION');
        if (subDup) {
            let stillBlocking = true;
            if (subDup.submissionId && subDup.submissionId !== submissionId) {
                const dupSubSnap = await db.collection('onboarding_submissions').doc(String(subDup.submissionId)).get();
                if (!dupSubSnap.exists) {
                    stillBlocking = false;
                } else {
                    const dd = dupSubSnap.data() || {};
                    if (
                        dd.deletedAt ||
                        dd.isDeleted ||
                        dd.status === 'Rejected' ||
                        dd.status === 'Archived' ||
                        dd.status === 'Deleted' ||
                        (dd.status === 'Approved' && (dd.isRelieved === true || dd.isActive === false))
                    ) {
                        stillBlocking = false;
                    }
                }
            }
            if (stillBlocking) {
                throw new functions.https.HttpsError('failed-precondition', `Cannot Approve: Duplicate submission detected (${subDup.submissionId || 'Pending App'}).`);
            }
        }
    }

    // 3. Site authorization check using authoritative submission siteId (Phase 2 #1: never trust client-supplied siteId or MANAGE_SITES)
    const subSiteId = subData.siteId || (subData.formData && subData.formData.siteId) || '';
    if (!isSuperAdmin) {
        const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
            permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
            permissions.includes('MANAGE_ALL_SITES');
        if (!hasGlobalScope && (!subSiteId || !authz.sitesManaged.includes(subSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${subSiteId || 'Unassigned'}".`);
        }
    }

    const employeeName = (subData.applicantName || 'Unknown').trim();
    const newFolderName = `${cleanEmpId} - ${employeeName}`;
    const resolvedJoiningDate = joiningDate ? new Date(joiningDate).toISOString() : new Date().toISOString();
    const initialSiteId = subSiteId || 'Unassigned';

    const initialAssignment = {
        id: db.collection('_').doc().id,
        siteId: initialSiteId,
        designation: (subData.formData && subData.formData.designation) || 'Staff',
        type: 'PRIMARY',
        joiningDate: resolvedJoiningDate,
        status: 'Active'
    };
    if (subData.formData && subData.formData.subUnitId) {
        initialAssignment.subUnitId = subData.formData.subUnitId;
    }

    // Storage path migration across submissionId, linkedUid, and uid (UDF-AUD-190)
    const oldStoragePath = `onboarding/${submissionId}`;
    const newStoragePath = `employees/${submissionId}/joining`;
    const updatedProfileData = { ...(subData.formData || subData.data || {}) };
    const candidateOnboardingPrefixes = Array.from(new Set(
        [submissionId, subData.linkedUid, subData.uid]
            .filter(id => id && typeof id === 'string')
            .map(id => `onboarding/${id.trim()}`)
    ));

    // Phase 2 (#4) & H-04: Copy Storage files FIRST and only rewrite Firestore paths whose copy actually succeeded.
    const copiedSourceFiles = [];
    const copiedDestPaths = new Set();
    try {
        const bucket = admin.storage().bucket();
        for (const srcPref of candidateOnboardingPrefixes) {
            const [files] = await bucket.getFiles({ prefix: `${srcPref}/` });
            for (const file of files) {
                const destPath = file.name.replace(`${srcPref}/`, `${newStoragePath}/`);
                try {
                    await file.copy(destPath);
                    copiedSourceFiles.push(file);
                    copiedDestPaths.add(destPath);
                } catch (fileCopyErr) {
                    console.warn(`[approveOnboardingServer] Skipped failed copy ${file.name} -> ${destPath}:`, fileCopyErr.message);
                }
            }
        }
    } catch (storageErr) {
        console.warn(`[approveOnboardingServer] Storage copy warning for ${submissionId}:`, storageErr.message);
    }

    // Recursively rewrite any storage paths in profileData only when the destination copy succeeded
    const oldPrefixes = candidateOnboardingPrefixes;

    function rewriteStoragePathsDeep(target) {
        if (!target) return target;
        if (typeof target === 'string') {
            for (const oldPref of oldPrefixes) {
                if (target.startsWith(`${oldPref}/`)) {
                    const candidateDest = target.replace(`${oldPref}/`, `${newStoragePath}/`);
                    return copiedDestPaths.has(candidateDest) ? candidateDest : target;
                }
            }
            return target;
        }
        if (Array.isArray(target)) {
            return target.map(item => rewriteStoragePathsDeep(item));
        }
        if (typeof target === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(target)) {
                out[k] = rewriteStoragePathsDeep(v);
            }
            return out;
        }
        return target;
    }

    const migratedProfileData = rewriteStoragePathsDeep(updatedProfileData);

    // Construct new Employee record
    const empDocRef = db.collection('employees').doc(submissionId);
    const newEmployee = {
        uid: subData.linkedUid || subData.uid || submissionId,
        linkedUid: subData.linkedUid || null,
        googleUid: subData.linkedUid || subData.googleUid || null,
        employeeId: cleanEmpId,
        portalId: submissionId,
        profileData: migratedProfileData,
        data: migratedProfileData,
        currentSiteId: initialSiteId,
        siteName: (subData.formData && subData.formData.siteName) || 'N/A',
        activeAssignments: [initialAssignment],
        assignedSiteIds: [initialSiteId],
        assignmentHistory: [],
        employmentHistory: [],
        originalJoiningDate: resolvedJoiningDate,
        joiningDate: resolvedJoiningDate,
        leaveBalance: {
            casual: 12,
            sick: 7,
            privilege: 15
        },
        isActive: true,
        isRelieved: false,
        applicantName: employeeName,
        driveFolderName: newFolderName,
        authProvider: subData.authProvider || (subData.linkedGoogleEmail ? 'google' : 'manual'),
        linkedGoogleEmail: subData.linkedGoogleEmail || '',
        needsProfileCompletion: profileCompletionData?.profileCompletionStatus === 'INCOMPLETE',
        profileStatus: profileCompletionData?.profileCompletionStatus === 'INCOMPLETE' ? 'waiting_for_employee' : 'approved',
        profileCompletionStatus: profileCompletionData?.profileCompletionStatus === 'INCOMPLETE' ? 'INCOMPLETE' : 'COMPLETE',
        pendingProfileFields: profileCompletionData?.profileCompletionStatus === 'INCOMPLETE' ? (profileCompletionData?.pendingProfileFields || []) : [],
        pendingProfileNote: profileCompletionData?.profileCompletionStatus === 'INCOMPLETE' ? (profileCompletionData?.pendingProfileNote || '') : '',
        // Phase 2 (#2): Derive statutory IDs and passwordHash strictly from authoritative submission doc
        aadhaarNumber: subData.aadhaarNumber || null,
        panNumber: subData.panNumber || null,
        uanNumber: subData.uanNumber || null,
        phoneNumber: subData.phoneNumber || null,
        recruitedBy: subData.recruitedBy || null,
        recruitedByName: subData.recruitedByName || null,
        inviteId: subData.inviteId || null,
        googleFormSyncStatus: subData.googleFormSyncStatus || null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        lastUpdated: new Date().toISOString()
    };

    const resolvedPasswordHash = subData.passwordHash || null;
    const resolvedIsDefaultPassword = Boolean(subData.isDefaultPassword);
    if (resolvedPasswordHash) {
        newEmployee.passwordHash = resolvedPasswordHash;
        newEmployee.isDefaultPassword = resolvedIsDefaultPassword;
    } else if (newEmployee.authProvider === 'manual') {
        const firstName = employeeName.split(' ')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
        let year = '123';
        const dataObj = subData.formData || {};
        for (const [key, val] of Object.entries(dataObj)) {
            if (typeof val === 'string' && val.match(/^\d{4}-\d{2}-\d{2}$/)) {
                const keyLower = key.toLowerCase();
                if (keyLower.includes('birth') || keyLower.includes('dob')) {
                    year = val.split('-')[0];
                    break;
                }
            }
        }
        if (year === '123') {
            for (const [key, val] of Object.entries(dataObj)) {
                if (typeof val === 'string' && val.match(/^\d{4}-\d{2}-\d{2}$/)) {
                    const y = parseInt(val.split('-')[0], 10);
                    if (y > 1950 && y < 2010) {
                        year = val.split('-')[0];
                        break;
                    }
                }
            }
        }
        const phoneOrAadhaar = subData.phoneNumber || subData.aadhaarNumber || '';
        const cleanSuffix = (phoneOrAadhaar || '').replace(/\D/g, '').slice(-4);
        const serverDefaultPassword = `${firstName}${year}${cleanSuffix ? '@' + cleanSuffix : ''}`;
        newEmployee.passwordHash = await hashPassword(serverDefaultPassword);
        newEmployee.isDefaultPassword = true;
    }

    if (customRecruiter) {
        newEmployee.recruitedBy = customRecruiter.id || null;
        newEmployee.recruitedByName = customRecruiter.name || null;
    }

    // Pre-fetch optional linked docs before atomic transaction (#515)
    const prevDoc = (subData.duplicateCheck?.matchType === 'EX_EMPLOYEE_REHIRE' && subData.duplicateCheck.matchedId)
        ? await resolveEmployeeDocAdmin(db, subData.duplicateCheck.matchedId)
        : null;
    const needsRecruiterBackfill = !customRecruiter && (!subData.recruitedBy || !subData.recruitedByName);
    const inviteRef = (subData.inviteId && (!subData.referralJoinedRecorded || needsRecruiterBackfill))
        ? db.collection('referral_invites').doc(subData.inviteId)
        : null;

    // Atomic transaction prevents double-approval, duplicate employeeId & duplicate identity TOCTOU races (#515, AUD-3A)
    const crypto = require('crypto');
    const identityLockEntries = liveDupChecks.map((chk) => {
        const keyType = chk.field.toLowerCase().replace(/[^a-z]+/g, '_');
        const hash = crypto.createHash('sha256').update(`${keyType}:${chk.value}`).digest('hex');
        return {
            field: chk.field,
            value: chk.value,
            docId: `${keyType}_${hash}`,
            ref: db.collection('_identity_locks').doc(`${keyType}_${hash}`)
        };
    });
    const empIdLockRef = db.collection('_employee_id_locks').doc(cleanEmpId);
    await db.runTransaction(async (tx) => {
        const [freshSubSnap, freshEmpSnap, empIdLockSnap, freshInviteSnap, ...identityLockSnaps] = await Promise.all([
            tx.get(subRef),
            tx.get(empDocRef),
            tx.get(empIdLockRef),
            inviteRef ? tx.get(inviteRef) : Promise.resolve(null),
            ...identityLockEntries.map(entry => tx.get(entry.ref))
        ]);
        if (!freshSubSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Submission "${submissionId}" not found.`);
        }
        const freshSubData = freshSubSnap.data() || {};
        if (freshSubData.status === 'Approved') {
            throw new functions.https.HttpsError('already-exists', `Submission "${submissionId}" has already been approved.`);
        }
        if (freshEmpSnap.exists) {
            throw new functions.https.HttpsError('already-exists', `Employee record for "${submissionId}" already exists.`);
        }
        if (empIdLockSnap.exists && empIdLockSnap.data()?.submissionId !== submissionId) {
            throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanEmpId}" is already assigned to another employee.`);
        }

        // Loop-proof AUD-3A check: verify conflicting _identity_locks owner docs inside the same transaction
        // so relieved/deleted/rejected records never permanently block legitimate rehires or re-onboarding.
        const conflictingOwnerIds = new Set();
        const lockConflicts = [];
        for (let i = 0; i < identityLockEntries.length; i++) {
            const snap = identityLockSnaps[i];
            if (snap.exists) {
                const ownerSubId = String(snap.data()?.submissionId || '').trim();
                if (ownerSubId && ownerSubId !== submissionId) {
                    conflictingOwnerIds.add(ownerSubId);
                    lockConflicts.push({ entry: identityLockEntries[i], ownerSubId });
                }
            }
        }
        if (conflictingOwnerIds.size > 0) {
            const ownerList = Array.from(conflictingOwnerIds);
            const [ownerEmpSnaps, ownerSubSnaps] = await Promise.all([
                Promise.all(ownerList.map(oid => tx.get(db.collection('employees').doc(oid)))),
                Promise.all(ownerList.map(oid => tx.get(db.collection('onboarding_submissions').doc(oid))))
            ]);
            const ownerEmpMap = new Map(ownerList.map((oid, idx) => [oid, ownerEmpSnaps[idx]]));
            const ownerSubMap = new Map(ownerList.map((oid, idx) => [oid, ownerSubSnaps[idx]]));
            for (const { entry, ownerSubId } of lockConflicts) {
                const oe = ownerEmpMap.get(ownerSubId);
                const os = ownerSubMap.get(ownerSubId);
                const empActive = oe && oe.exists && !oe.data()?.deletedAt && !oe.data()?.isDeleted && oe.data()?.isRelieved !== true && oe.data()?.isActive !== false;
                const subBlocking = os && os.exists && !os.data()?.deletedAt && !os.data()?.isDeleted &&
                    !['Rejected', 'Archived', 'Deleted'].includes(os.data()?.status) &&
                    !(os.data()?.status === 'Approved' && (os.data()?.isRelieved === true || os.data()?.isActive === false));
                if (empActive || subBlocking) {
                    throw new functions.https.HttpsError('failed-precondition', `Cannot Approve: Another active employee or submission (${ownerSubId}) already holds ${entry.field} (${entry.value}).`);
                }
            }
        }

        if (!empIdLockSnap.exists) {
            tx.create(empIdLockRef, {
                submissionId,
                employeeId: cleanEmpId,
                createdAt: new Date().toISOString()
            });
        }
        const nowLockIso = new Date().toISOString();
        for (const entry of identityLockEntries) {
            tx.set(entry.ref, {
                submissionId,
                employeeId: cleanEmpId,
                field: entry.field,
                updatedAt: nowLockIso
            });
        }

        const resolvedInviteData = (freshInviteSnap && freshInviteSnap.exists) ? (freshInviteSnap.data() || {}) : null;
        const empDocToWrite = (!newEmployee.recruitedBy && resolvedInviteData && resolvedInviteData.createdBy)
            ? {
                ...newEmployee,
                recruitedBy: resolvedInviteData.createdBy || null,
                recruitedByName: resolvedInviteData.createdByName || newEmployee.recruitedByName || null
            }
            : newEmployee;
        tx.set(empDocRef, empDocToWrite);
        Object.entries(newEmployee.leaveBalance || {}).forEach(([balanceKey, quota]) => {
            appendLeaveLedgerEntry(tx, db, {
                employeeId: cleanEmpId,
                employeeDocId: empDocRef.id,
                siteId: initialSiteId,
                leaveType: balanceKey,
                balanceKey,
                entryType: 'INITIAL_GRANT',
                previousBalance: 0,
                delta: Number(quota || 0),
                newBalance: Number(quota || 0),
                reason: 'Initial onboarding approval leave quota',
                actorId: uid,
                actorName: authz.name || token.name || 'Admin',
                actorEmail: authz.email || token.email || ''
            });
        });

        const historyEntry = {
            level: freshSubData.currentLevel || 1,
            status: 'Approved',
            actionBy: authz.name || token.name || 'Admin',
            actionByRole: authz.roleName || authz.roleId || token.roleId || 'Admin',
            comments: comments || '',
            timestamp: new Date().toISOString()
        };

        const subUpdates = {
            status: 'Approved',
            employeeId: cleanEmpId,
            formData: migratedProfileData,
            data: migratedProfileData,
            driveFolderName: newFolderName,
            applicantName: employeeName,
            joiningDate: resolvedJoiningDate,
            approvalHistory: [...(freshSubData.approvalHistory || []), historyEntry],
            lastUpdated: new Date().toISOString()
        };
        if (profileCompletionData) {
            subUpdates.profileCompletionStatus = profileCompletionData.profileCompletionStatus;
            subUpdates.pendingProfileFields = profileCompletionData.pendingProfileFields || [];
            subUpdates.pendingProfileNote = profileCompletionData.pendingProfileNote || '';
            subUpdates.needsProfileCompletion = profileCompletionData.profileCompletionStatus === 'INCOMPLETE';
        }
        if (resolvedInviteData) {
            if (!customRecruiter && !freshSubData.recruitedBy && resolvedInviteData.createdBy) {
                subUpdates.recruitedBy = resolvedInviteData.createdBy;
            }
            if (!customRecruiter && !freshSubData.recruitedByName && resolvedInviteData.createdByName) {
                subUpdates.recruitedByName = resolvedInviteData.createdByName;
            }
        }
        tx.update(subRef, subUpdates);

        if (prevDoc && prevDoc.exists) {
            tx.update(prevDoc.ref, { rehiredAs: cleanEmpId });
        }
        if (inviteRef && !freshSubData.referralJoinedRecorded && freshInviteSnap && freshInviteSnap.exists) {
            tx.update(inviteRef, { joined: admin.firestore.FieldValue.increment(1) });
        }

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'APPROVAL',
            actionType: 'APPROVAL',
            module: 'ONBOARDING',
            targetModule: 'ONBOARDING',
            targetId: submissionId,
            actorId: uid,
            actorName: authz.name || token.name || 'Admin',
            details: `Final approval for ${employeeName} (${submissionId}). Assigned Employee ID: ${cleanEmpId}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        const notifRef = db.collection('notifications').doc();
        tx.set(notifRef, {
            targetUserId: cleanEmpId,
            message: `Welcome to UDF! Your onboarding has been approved. Your Employee ID is ${cleanEmpId}.`,
            type: 'success',
            link: 'EMPLOYEE_DASHBOARD',
            read: false,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            timestamp: new Date().toISOString()
        });
    });

    // Phase 2 (#4): Delete source onboarding files strictly AFTER the Firestore transaction commits
    for (const srcFile of copiedSourceFiles) {
        await srcFile.delete().catch((delErr) => {
            console.warn(`[approveOnboardingServer] Post-commit source delete warning for ${srcFile.name}:`, delErr.message);
        });
    }

    // P10B2-B2: Run post-approval Drive/Sheets sync server-side so HR approvers without SYSTEM_SYNC_DRIVE_SHEETS don't hit 403
    try {
        await syncRecordToDriveAndSheetsCore(submissionId, 'employee');
    } catch (syncErr) {
        console.warn(`[approveOnboardingServer] Post-approval Drive/Sheets sync warning for ${submissionId}:`, syncErr?.message || syncErr);
    }

    console.log(`[approveOnboardingServer] Successfully approved submission ${submissionId} as ${cleanEmpId}`);
    return {
        success: true,
        submissionId,
        employeeId: cleanEmpId
    };
});

exports.relieveEmployeeServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to relieve employees.');
    }

    const {
        employeeId,
        relievingDate,
        reason,
        remarks
    } = request.data || {};

    if (!employeeId || typeof employeeId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId is required.');
    }
    if (!relievingDate || typeof relievingDate !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'relievingDate is required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    // Verify permission: EMPLOYEES_ACTION_RELIEVE, RESIGNATIONS_APPROVE, DELETE_EMPLOYEE, or SuperAdmin
    const hasRelievePerm = isSuperAdmin ||
        permissions.includes('EMPLOYEES_ACTION_RELIEVE') ||
        permissions.includes('RESIGNATIONS_APPROVE') ||
        permissions.includes('DELETE_EMPLOYEE');
    if (!hasRelievePerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to relieve employees.');
    }

    // Resolve employee & linked submission references before entering the transaction
    const empSnap = await resolveEmployeeDocAdmin(db, employeeId);
    if (!empSnap || !empSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Employee "${employeeId}" not found.`);
    }
    const initialEmpData = empSnap.data() || {};
    const subSnap = await resolveSubmissionDocAdmin(db, initialEmpData.employeeId, empSnap.id);

    const cleanReason = reason || 'Resignation';
    const cleanRemarks = remarks || '';
    const hasGlobalScope = isSuperAdmin || permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');

    // #513: Commit Firestore updates atomically in a transaction BEFORE disabling/revoking Firebase Auth
    let alreadyRelieved = false;
    let resolvedEmpId = initialEmpData.employeeId || empSnap.id;
    let effectiveRelievingDate = relievingDate;
    let linkedUid = null;

    await db.runTransaction(async (tx) => {
        const freshEmpSnap = await tx.get(empSnap.ref);
        if (!freshEmpSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Employee "${employeeId}" not found.`);
        }
        const empData = freshEmpSnap.data() || {};

        // Site authority check inside transaction against fresh employee site
        const siteId = empData.currentSiteId || empData.siteId || '';
        if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${siteId || 'Unassigned'}".`);
        }

        resolvedEmpId = empData.employeeId || freshEmpSnap.id;
        linkedUid = empData.linkedUid || empData.uid || null;

        // Idempotency guard so concurrent double-clicks don't duplicate audit logs/notifications
        if (empData.isRelieved === true || String(empData.status || '').toLowerCase() === 'relieved') {
            alreadyRelieved = true;
            effectiveRelievingDate = empData.relievingDate || relievingDate;
            return;
        }

        const freshSubSnap = (subSnap && subSnap.exists) ? await tx.get(subSnap.ref) : null;
        const lastSite = empData.currentSiteId || empData.siteId || empData.lastSiteId || null;

        // 1. Mark employee record relieved, preserve lastSiteId/previousSiteId before clearing active site assignments (UDF-AUD-467)
        tx.update(empSnap.ref, {
            isActive: false,
            status: 'Relieved',
            isRelieved: true,
            lastSiteId: lastSite,
            previousSiteId: lastSite,
            currentSiteId: null,
            assignedSiteIds: [],
            activeAssignments: [],
            relievingDate,
            relievingReason: cleanReason,
            relievingRemarks: cleanRemarks,
            relievedAt: admin.firestore.FieldValue.serverTimestamp()
        });

        // 2. Sync to onboarding_submissions
        if (freshSubSnap && freshSubSnap.exists) {
            tx.update(freshSubSnap.ref, {
                isActive: false,
                status: 'Relieved',
                isRelieved: true,
                lastSiteId: lastSite,
                previousSiteId: lastSite,
                currentSiteId: null,
                assignedSiteIds: [],
                activeAssignments: [],
                relievingDate,
                relievingReason: cleanReason,
                relievingRemarks: cleanRemarks
            });
        }

        // 3. Append to audit_logs
        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'STATUS_CHANGE',
            actionType: 'STATUS_CHANGE',
            module: 'EMPLOYEES',
            targetModule: 'EMPLOYEES',
            targetId: resolvedEmpId,
            actorId: uid,
            actorName: authz.name || token.name || 'Admin',
            details: `Relieved employee ${empData.applicantName || resolvedEmpId} (${resolvedEmpId}) on ${relievingDate}. Reason: ${cleanReason}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        // 4. In-app notification
        const notifRef = db.collection('notifications').doc();
        tx.set(notifRef, {
            targetUserId: resolvedEmpId,
            message: `Your employment has been relieved effective ${relievingDate}. Reason: ${cleanReason}.`,
            type: 'info',
            link: 'EMPLOYEE_DASHBOARD',
            read: false,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            timestamp: new Date().toISOString()
        });
    });

    if (alreadyRelieved) {
        return {
            success: true,
            employeeId: resolvedEmpId,
            relievingDate: effectiveRelievingDate,
            alreadyRelieved: true
        };
    }

    // 5. Disable Firebase Auth account and revoke active refresh tokens ONLY AFTER transaction commit
    if (linkedUid && linkedUid !== 'none' && linkedUid.length > 5) {
        try {
            await admin.auth().updateUser(linkedUid, { disabled: true });
            await admin.auth().revokeRefreshTokens(linkedUid);
            console.log(`[relieveEmployeeServer] Disabled and revoked Firebase Auth user ${linkedUid} for ${resolvedEmpId}`);
        } catch (authErr) {
            console.warn(`[relieveEmployeeServer] Could not disable/revoke Firebase Auth user ${linkedUid}:`, authErr.message);
        }
    }

    console.log(`[relieveEmployeeServer] Successfully relieved employee ${resolvedEmpId} on ${relievingDate}`);
    return {
        success: true,
        employeeId: resolvedEmpId,
        relievingDate
    };
});

exports.rejoinEmployeeServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'You must be logged in to rejoin employees.');
    }

    const {
        employeeId,
        newEmployeeId,
        rejoinDate,
        siteId,
        siteName,
        subUnitId,
        subUnitName,
        designation,
        foldersToCopy
    } = request.data || {};

    if (!employeeId || typeof employeeId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId is required.');
    }
    if (!rejoinDate || typeof rejoinDate !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'rejoinDate is required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    // Verify permission: EMPLOYEES_ACTION_REJOIN, SUBMISSIONS_APPROVE or SuperAdmin (UDF-AUD-57)
    const hasRejoinPerm = isSuperAdmin ||
        permissions.includes('EMPLOYEES_ACTION_REJOIN') ||
        permissions.includes('SUBMISSIONS_APPROVE');

    if (!hasRejoinPerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to rejoin employees.');
    }

    // Resolve original employee document
    const origEmpSnap = await resolveEmployeeDocAdmin(db, employeeId);
    if (!origEmpSnap || !origEmpSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Original employee record "${employeeId}" not found.`);
    }
    const origData = origEmpSnap.data();

    const origSiteId = origData.lastSiteId || origData.previousSiteId || origData.currentSiteId || origData.siteId || '';
    const resolvedSiteId = siteId || origSiteId || 'Unassigned';

    // Multi-tenant source & destination site check (H-08: EMPLOYEES_VIEW_SCOPE_ALL only)
    if (!isSuperAdmin) {
        const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');
        if (!hasGlobalScope) {
            if (origSiteId && origSiteId !== 'Unassigned' && !authz.sitesManaged.includes(origSiteId)) {
                throw new functions.https.HttpsError('permission-denied', `You do not have management authority for the employee's original site "${origSiteId}".`);
            }
            if (!resolvedSiteId || resolvedSiteId === 'Unassigned' || !authz.sitesManaged.includes(resolvedSiteId)) {
                throw new functions.https.HttpsError('permission-denied', `You do not have management authority for destination site "${resolvedSiteId}".`);
            }
        }
    }
    const resolvedSiteName = siteName || origData.siteName || 'N/A';
    const resolvedDesignation = designation || origData.designation || 'Staff';
    const applicantName = origData.applicantName || 'Unknown';

    const cleanNewId = (newEmployeeId && typeof newEmployeeId === 'string' && newEmployeeId.trim())
        ? newEmployeeId.trim().toUpperCase()
        : null;

    // PATH A: Re-hire with a NEW Employee ID
    if (cleanNewId && cleanNewId !== (origData.employeeId || origEmpSnap.id).toUpperCase()) {
        // Check if new Employee ID is already taken
        const [empDocCheck, empFieldCheck, subFieldCheck] = await Promise.all([
            db.collection('employees').doc(cleanNewId).get(),
            db.collection('employees').where('employeeId', '==', cleanNewId).limit(1).get(),
            db.collection('onboarding_submissions').where('employeeId', '==', cleanNewId).limit(1).get()
        ]);
        if (empDocCheck.exists || !empFieldCheck.empty || !subFieldCheck.empty) {
            throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanNewId}" is already taken.`);
        }

        const initialAssignment = {
            id: db.collection('_').doc().id,
            siteId: resolvedSiteId,
            subUnitId: subUnitId || null,
            designation: resolvedDesignation,
            type: 'PRIMARY',
            joiningDate: rejoinDate,
            status: 'Active'
        };

        const newFolderName = `${cleanNewId} - ${applicantName}`;
        const newEmpRef = db.collection('employees').doc(cleanNewId);

        const hasJoiningDocs = Array.isArray(foldersToCopy) && foldersToCopy.includes("Joining Documents");
        const profileStatus = hasJoiningDocs ? 'approved' : 'waiting_for_employee';
        const needsCompletion = !hasJoiningDocs;

        // Copy Storage joining documents when carrying over Joining Documents & rewrite Storage paths (UDF-AUD-36)
        const oldStorageIds = Array.from(new Set([origEmpSnap.id, origData.employeeId, origData.portalId].filter(Boolean)));
        const oldJoiningPrefixes = oldStorageIds.map(id => `employees/${id}/joining`);
        const newJoiningPrefix = `employees/${cleanNewId}/joining`;

        if (hasJoiningDocs) {
            try {
                const bucket = admin.storage().bucket();
                for (const oldPref of oldJoiningPrefixes) {
                    const [files] = await bucket.getFiles({ prefix: `${oldPref}/` });
                    for (const file of files) {
                        const destPath = file.name.replace(oldPref, newJoiningPrefix);
                        await file.copy(destPath).catch(() => { });
                    }
                }
            } catch (copyErr) {
                console.warn(`[rejoinEmployeeServer] Storage copy warning for ${cleanNewId}:`, copyErr.message);
            }
        }

        function rewriteRejoinStorageDeep(val) {
            if (!val) return val;
            if (typeof val === 'string') {
                for (const oldPref of oldJoiningPrefixes) {
                    if (val.startsWith(oldPref)) return val.replace(oldPref, newJoiningPrefix);
                }
                return val;
            }
            if (Array.isArray(val)) return val.map(item => rewriteRejoinStorageDeep(item));
            if (typeof val === 'object') {
                const out = {};
                for (const [k, v] of Object.entries(val)) {
                    out[k] = rewriteRejoinStorageDeep(v);
                }
                return out;
            }
            return val;
        }

        const transferredLinkedUid = origData.linkedUid || null;
        const transferredGoogleUid = origData.googleUid || origData.linkedUid || null;
        const transferredGoogleEmail = origData.linkedGoogleEmail || '';

        const clonedProfileData = hasJoiningDocs
            ? rewriteRejoinStorageDeep(origData.profileData || origData.data || origData.formData || {})
            : {};

        const newEmployeeData = {
            ...origData,
            uid: transferredLinkedUid || origData.uid || '',
            linkedUid: transferredLinkedUid,
            googleUid: transferredGoogleUid,
            linkedGoogleEmail: transferredGoogleEmail,
            profileData: clonedProfileData,
            data: clonedProfileData,
            formData: clonedProfileData,
            employeeId: cleanNewId,
            portalId: cleanNewId,
            isActive: true,
            isRelieved: false,
            isBlocked: false,
            joiningDate: rejoinDate,
            originalJoiningDate: rejoinDate,
            currentSiteId: resolvedSiteId,
            siteId: resolvedSiteId,
            siteName: resolvedSiteName,
            subUnitId: subUnitId || null,
            subUnitName: subUnitName || null,
            designation: resolvedDesignation,
            activeAssignments: [initialAssignment],
            assignedSiteIds: [resolvedSiteId],
            assignmentHistory: [],
            employmentHistory: [],
            driveFolderName: newFolderName,
            needsProfileCompletion: needsCompletion,
            profileStatus: profileStatus,
            importedVia: 'rejoin',
            previousEmployeeId: origData.employeeId || origEmpSnap.id,
            leaveBalance: {
                casual: 12,
                sick: 7,
                privilege: 15
            },
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            lastUpdated: new Date().toISOString()
        };

        delete newEmployeeData.relievingDate;
        delete newEmployeeData.relievingReason;
        delete newEmployeeData.relievingRemarks;
        delete newEmployeeData.relievedAt;
        delete newEmployeeData.lastSiteId;
        delete newEmployeeData.previousSiteId;
        delete newEmployeeData.rehiredAs;

        // Pre-resolve submission doc before atomic transaction (#515)
        const subSnap = await resolveSubmissionDocAdmin(db, origData.employeeId, origEmpSnap.id);

        await db.runTransaction(async (tx) => {
            const [freshOrigSnap, freshNewEmpSnap] = await Promise.all([
                tx.get(origEmpSnap.ref),
                tx.get(newEmpRef)
            ]);
            if (!freshOrigSnap.exists) {
                throw new functions.https.HttpsError('not-found', `Original employee record "${employeeId}" not found.`);
            }
            const freshOrig = freshOrigSnap.data() || {};
            if (freshOrig.isActive === true && freshOrig.isRelieved !== true) {
                throw new functions.https.HttpsError('failed-precondition', `Employee "${employeeId}" is already active.`);
            }
            if (freshNewEmpSnap.exists) {
                throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanNewId}" is already taken.`);
            }

            tx.set(newEmpRef, newEmployeeData);
            Object.entries(newEmployeeData.leaveBalance || {}).forEach(([balanceKey, quota]) => {
                appendLeaveLedgerEntry(tx, db, {
                    employeeId: cleanNewId,
                    employeeDocId: newEmpRef.id,
                    siteId: resolvedSiteId,
                    leaveType: balanceKey,
                    balanceKey,
                    entryType: 'INITIAL_GRANT',
                    previousBalance: 0,
                    delta: Number(quota || 0),
                    newBalance: Number(quota || 0),
                    reason: 'Rejoin employee initial leave quota',
                    actorId: uid,
                    actorName: authz.name || 'Admin',
                    actorEmail: authz.email || token.email || ''
                });
            });
            tx.set(db.collection('onboarding_submissions').doc(cleanNewId), {
                ...newEmployeeData,
                id: cleanNewId,
                status: 'Approved',
                submissionDate: rejoinDate,
                approvedAt: new Date().toISOString(),
                approvedBy: authz.name || 'Admin'
            });

            tx.update(origEmpSnap.ref, {
                rehiredAs: cleanNewId,
                uid: '',
                linkedUid: admin.firestore.FieldValue.delete(),
                googleUid: admin.firestore.FieldValue.delete(),
                linkedGoogleEmail: '',
                lastUpdated: new Date().toISOString()
            });

            const auditRef = db.collection('audit_logs').doc();
            tx.set(auditRef, {
                action: 'STATUS_CHANGE',
                actionType: 'STATUS_CHANGE',
                category: 'EMPLOYEES',
                module: 'EMPLOYEES',
                targetModule: 'EMPLOYEES',
                targetId: cleanNewId,
                actorId: uid,
                actorEmail: authz.email || token.email || 'Admin',
                actorName: authz.name || 'Admin',
                details: `Rejoined employee ${applicantName} as ${cleanNewId} (previous ID: ${origData.employeeId || origEmpSnap.id}) at ${resolvedSiteName} on ${rejoinDate}`,
                timestamp: admin.firestore.FieldValue.serverTimestamp()
            });

            const notifRef = db.collection('notifications').doc();
            tx.set(notifRef, {
                targetUserId: cleanNewId,
                message: `Welcome back to UDF! You have been rejoined as ${cleanNewId} at ${resolvedSiteName}.`,
                type: 'success',
                link: 'EMPLOYEE_DASHBOARD',
                read: false,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                timestamp: new Date().toISOString()
            });

            if (subSnap && subSnap.exists) {
                tx.update(subSnap.ref, {
                    rehiredAs: cleanNewId,
                    uid: '',
                    linkedUid: admin.firestore.FieldValue.delete(),
                    googleUid: admin.firestore.FieldValue.delete(),
                    linkedGoogleEmail: '',
                    lastUpdated: new Date().toISOString()
                });
            }
        });

        // 6. Re-enable Firebase Auth user if disabled and update claims with new Employee ID
        const linkedUid = origData.linkedUid || origData.uid;
        if (linkedUid && linkedUid !== 'none' && linkedUid.length > 5) {
            try {
                await admin.auth().updateUser(linkedUid, { disabled: false });
                const currentCustomClaims = (await admin.auth().getUser(linkedUid)).customClaims || {};
                await admin.auth().setCustomUserClaims(linkedUid, {
                    ...currentCustomClaims,
                    employeeId: cleanNewId,
                    portalId: cleanNewId
                });
                console.log(`[rejoinEmployeeServer] Re-enabled Firebase Auth user ${linkedUid} and updated claims to ${cleanNewId}`);
            } catch (authErr) {
                console.warn(`[rejoinEmployeeServer] Could not re-enable Auth user ${linkedUid}:`, authErr.message);
            }
        }

        console.log(`[rejoinEmployeeServer] Successfully rejoined ${employeeId} as ${cleanNewId}`);
        return {
            success: true,
            isNewRecord: true,
            previousEmployeeId: employeeId,
            newEmployeeId: cleanNewId
        };
    }

    // PATH B: Standard Rejoin (reactivate existing employee record)
    const historyEntry = {
        joiningDate: origData.joiningDate || new Date().toISOString(),
        relievingDate: origData.relievingDate || new Date().toISOString(),
        relievingReason: origData.relievingReason || 'Other'
    };

    const newAssignment = {
        id: db.collection('_').doc().id,
        siteId: resolvedSiteId,
        subUnitId: subUnitId || null,
        designation: resolvedDesignation,
        type: 'PRIMARY',
        joiningDate: rejoinDate,
        status: 'Active'
    };

    // Pre-resolve submission doc before atomic transaction; re-enable Auth only AFTER commit (#515)
    const subSnap = await resolveSubmissionDocAdmin(db, origData.employeeId, origEmpSnap.id);

    await db.runTransaction(async (tx) => {
        const freshOrigSnap = await tx.get(origEmpSnap.ref);
        if (!freshOrigSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Original employee record "${employeeId}" not found.`);
        }
        const freshOrig = freshOrigSnap.data() || {};
        if (freshOrig.isActive === true && freshOrig.isRelieved !== true) {
            throw new functions.https.HttpsError('failed-precondition', `Employee "${employeeId}" is already active.`);
        }

        tx.update(origEmpSnap.ref, {
            isActive: true,
            status: 'Active',
            isRelieved: false,
            isBlocked: false,
            relievingDate: admin.firestore.FieldValue.delete(),
            relievingReason: admin.firestore.FieldValue.delete(),
            relievingRemarks: admin.firestore.FieldValue.delete(),
            relievedAt: admin.firestore.FieldValue.delete(),
            joiningDate: rejoinDate,
            originalJoiningDate: freshOrig.originalJoiningDate || freshOrig.joiningDate || rejoinDate,
            currentSiteId: resolvedSiteId,
            siteName: resolvedSiteName,
            subUnitId: subUnitId || null,
            subUnitName: subUnitName || null,
            designation: resolvedDesignation,
            employmentHistory: [...(freshOrig.employmentHistory || []), historyEntry],
            activeAssignments: [newAssignment],
            assignmentHistory: [...(freshOrig.assignmentHistory || []), newAssignment],
            assignedSiteIds: [resolvedSiteId],
            lastUpdated: new Date().toISOString()
        });

        if (subSnap && subSnap.exists) {
            tx.update(subSnap.ref, {
                isActive: true,
                status: 'Approved',
                isRelieved: false,
                relievingDate: admin.firestore.FieldValue.delete(),
                relievingReason: admin.firestore.FieldValue.delete(),
                relievingRemarks: admin.firestore.FieldValue.delete(),
                lastUpdated: new Date().toISOString()
            });
        }

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'STATUS_CHANGE',
            actionType: 'STATUS_CHANGE',
            category: 'EMPLOYEES',
            module: 'EMPLOYEES',
            targetModule: 'EMPLOYEES',
            targetId: origData.employeeId || origEmpSnap.id,
            actorId: uid,
            actorEmail: authz.email || token.email || 'Admin',
            actorName: authz.name || 'Admin',
            details: `Rejoined employee ${applicantName} (${origData.employeeId || origEmpSnap.id}) at ${resolvedSiteName} on ${rejoinDate}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        const notifRef = db.collection('notifications').doc();
        tx.set(notifRef, {
            targetUserId: origData.employeeId || origEmpSnap.id,
            message: `Welcome back to UDF! Your account has been reactivated at ${resolvedSiteName}.`,
            type: 'success',
            link: 'EMPLOYEE_DASHBOARD',
            read: false,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            timestamp: new Date().toISOString()
        });
    });

    // Re-enable Firebase Auth user only after Firestore transaction succeeded
    const linkedUid = origData.linkedUid || origData.uid;
    if (linkedUid && linkedUid !== 'none' && linkedUid.length > 5) {
        try {
            await admin.auth().updateUser(linkedUid, { disabled: false });
            console.log(`[rejoinEmployeeServer] Re-enabled Firebase Auth user ${linkedUid} for ${origData.employeeId}`);
        } catch (authErr) {
            console.warn(`[rejoinEmployeeServer] Could not re-enable Auth user ${linkedUid}:`, authErr.message);
        }
    }

    console.log(`[rejoinEmployeeServer] Successfully reactivated employee ${origData.employeeId || origEmpSnap.id}`);
    return {
        success: true,
        isNewRecord: false,
        employeeId: origData.employeeId || origEmpSnap.id,
        rejoinDate
    };
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-6: IMMUTABLE AUDIT TRAIL & SECURE GAMIFICATION ENGINE
// ─────────────────────────────────────────────────────────────────────────────

exports.logClientAuditEvent = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to log audit events.');
    }

    const { action, module, details, targetId } = request.data || {};
    if (!action || !module || !details) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing action, module, or details.');
    }

    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const db = admin.firestore();

    // SEC-12 / UDF-AUD-10 / UDF-F17: Live Firestore authorization, writable check, and distributed rate limit
    const authz = await resolveStaffAuthz(db, uid, token);
    await assertPortalWritable(db, authz.isSuperAdmin);
    const auditRl = await checkDistributedRateLimit(db, `audit_log_${uid}`, 30, 60 * 1000);
    if (!auditRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many audit log events. Please slow down.');
    }
    const actorName = authz.name || 'Staff';
    const actorRole = authz.roleId || (authz.isSuperAdmin ? 'SuperAdmin' : 'Staff');

    const rawReq = request.rawRequest || {};
    const ip = resolveClientIp(request);
    const userAgent = (rawReq.headers && rawReq.headers['user-agent']) || 'unknown';

    const docRef = db.collection('audit_logs').doc();

    const sanitizedDetails = String(details).slice(0, 2000);

    const entry = {
        action: String(action).toUpperCase(),
        actionType: String(action).toUpperCase(),
        targetModule: String(module).toUpperCase(),
        details: sanitizedDetails,
        targetId: targetId ? String(targetId) : null,
        actorId: uid,
        actorName,
        actorEmail: authz.email || token.email || 'Staff',
        actorRole,
        clientIp: ip,
        userAgent: String(userAgent).substring(0, 200),
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    };

    await docRef.set(entry);

    return { success: true, logId: docRef.id };
});

exports.completeTrainingQuizServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to submit quiz answers.');
    }
    const token = request.auth.token || {};
    if (token.isDisabled === true || token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled or unverified.');
    }

    const uid = request.auth.uid;
    // M-21: Resolve live Firestore SuperAdmin status instead of trusting raw JWT claims during emergency lock
    let isSuperAdmin = false;
    if (token.isSuperAdmin === true || SUPER_ADMIN_ROLE_IDS.has(token.roleId)) {
        const staffAuthz = await resolveStaffAuthz(admin.firestore(), uid, token, { allowEmployee: true }).catch(() => null);
        isSuperAdmin = Boolean(staffAuthz?.isSuperAdmin);
    }
    await assertPortalWritable(admin.firestore(), isSuperAdmin);
    const { questionId, selectedAnswer, quizDate } = request.data || {};

    if (!selectedAnswer) {
        throw new functions.https.HttpsError('invalid-argument', 'selectedAnswer is required.');
    }

    const db = admin.firestore();
    // IST Timezone enforcement (UDF-AUD-178): Pinned strictly to Asia/Kolkata date
    const nowIst = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
    const today = `${nowIst.getFullYear()}-${String(nowIst.getMonth() + 1).padStart(2, "0")}-${String(nowIst.getDate()).padStart(2, "0")}`;

    // Determine target user document upfront
    let targetDocId = uid;
    const requestedId = (request.data && typeof request.data.targetUserId === 'string') ? request.data.targetUserId.trim() : '';
    if (requestedId && requestedId !== uid && !requestedId.includes('/')) {
        if (request.auth.token && (request.auth.token.employeeId === requestedId || request.auth.token.portalId === requestedId)) {
            targetDocId = requestedId;
        } else {
            const empCheck = await db.collection('employees').doc(requestedId).get();
            if (empCheck.exists && (empCheck.data().uid === uid || empCheck.data().linkedUid === uid)) {
                targetDocId = requestedId;
            }
        }
    }

    // 1. Rate-limit / Duplicate check: Has this user already completed today's quiz? (UDF-AUD-47)
    let existingLogSnap = await db.collection('gamification_logs')
        .where('userId', '==', targetDocId)
        .where('type', '==', 'QUIZ')
        .where('date', '==', today)
        .limit(1)
        .get();

    if (existingLogSnap.empty && targetDocId !== uid) {
        existingLogSnap = await db.collection('gamification_logs')
            .where('userId', '==', uid)
            .where('type', '==', 'QUIZ')
            .where('date', '==', today)
            .limit(1)
            .get();
    }

    if (existingLogSnap.empty) {
        existingLogSnap = await db.collection('gamification_logs')
            .where('userUid', '==', uid)
            .where('type', '==', 'QUIZ')
            .where('date', '==', today)
            .limit(1)
            .get();
    }

    if (!existingLogSnap.empty) {
        throw new functions.https.HttpsError('already-exists', 'You have already completed the daily quiz today.');
    }

    // Also verify against user_engagement document directly
    const engagementDocCheck = await db.collection('user_engagement').doc(targetDocId).get();
    if (engagementDocCheck.exists && engagementDocCheck.data().lastQuizDate === today) {
        throw new functions.https.HttpsError('already-exists', 'You have already completed the daily quiz today.');
    }

    // 2. Fetch gamification rules from settings/gamification_rules
    const rulesSnap = await db.collection('settings').doc('gamification_rules').get();
    const rulesData = rulesSnap.exists ? rulesSnap.data() : {};
    const quizPoints = rulesData.quizPoints ?? 5;

    // #547: Strictly validate questionId format
    const cleanQuestionId = (questionId !== undefined && questionId !== null) ? String(questionId).trim() : '';
    if (cleanQuestionId && cleanQuestionId !== 'default' && !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanQuestionId)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid questionId format.');
    }

    // 3. Verify answer from server-only safety_quiz_answers first (UDF-F13), fallback to legacy safety_quizzes field
    let correctAnswer = null;
    if (cleanQuestionId && cleanQuestionId !== 'default') {
        const answerDoc = await db.collection('safety_quiz_answers').doc(cleanQuestionId).get();
        if (answerDoc.exists && answerDoc.data().correctAnswer) {
            correctAnswer = answerDoc.data().correctAnswer;
        } else {
            const quizDoc = await db.collection('safety_quizzes').doc(cleanQuestionId).get();
            if (quizDoc.exists && quizDoc.data().correctAnswer) {
                correctAnswer = quizDoc.data().correctAnswer;
            }
        }
    }
    if (!correctAnswer && rulesData.dailyQuiz && rulesData.dailyQuiz.correctAnswer) {
        correctAnswer = rulesData.dailyQuiz.correctAnswer;
    }

    if (!correctAnswer) {
        throw new functions.https.HttpsError('failed-precondition', 'Quiz question or correct answer not found.');
    }

    const isCorrect = (selectedAnswer === correctAnswer);

    // 4. #547: Record the daily attempt inside the transaction on the FIRST submission regardless of correctness
    // so wrong answers cannot be retried for guaranteed points.
    const engagementRef = db.collection('user_engagement').doc(targetDocId);
    const logRef = db.collection('gamification_logs').doc(`quiz_${targetDocId}_${today}`);
    const earnedPoints = isCorrect ? quizPoints : 0;

    await db.runTransaction(async (tx) => {
        const [engSnap, existingQuizLog] = await Promise.all([tx.get(engagementRef), tx.get(logRef)]);
        if (existingQuizLog.exists || (engSnap.exists && engSnap.data().lastQuizDate === today)) {
            throw new functions.https.HttpsError('already-exists', 'You have already completed the daily quiz today.');
        }

        let migratedPoints = 0;
        if (isCorrect && targetDocId !== uid) {
            const uidEngSnap = await tx.get(db.collection('user_engagement').doc(uid));
            if (uidEngSnap.exists) {
                migratedPoints = Number(uidEngSnap.data().points || 0);
                tx.delete(uidEngSnap.ref);
            }
        }

        tx.set(engagementRef, {
            ...(earnedPoints + migratedPoints > 0 ? { points: admin.firestore.FieldValue.increment(earnedPoints + migratedPoints) } : {}),
            lastQuizDate: today,
            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        tx.set(logRef, {
            userId: targetDocId,
            userUid: uid,
            type: 'QUIZ',
            questionId: cleanQuestionId || 'daily_safety_quiz',
            selectedAnswer,
            isCorrect,
            pointsAwarded: earnedPoints,
            date: today,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    if (!isCorrect) {
        return {
            success: true,
            isCorrect: false,
            pointsEarned: 0,
            message: 'Incorrect answer. Better luck tomorrow!'
        };
    }

    console.log(`[completeTrainingQuizServer] Awarded ${quizPoints} pts to ${targetDocId} for quiz on ${today}`);
    return {
        success: true,
        isCorrect: true,
        correctAnswer,
        pointsEarned: quizPoints
    };
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-7: NATIVE GOOGLE DRIVE & GOOGLE SHEETS DIRECT INTEGRATION (googleapis)
// ─────────────────────────────────────────────────────────────────────────────
let _google = null;
function getGoogle() {
    if (!_google) {
        _google = require('googleapis').google;
    }
    return _google;
}
const GOOGLE_FORM_MAPPING = require('./googleFormMapping');

const ROOT_DRIVE_FOLDER_ID = "1XuFLT5v5s1ZSdugKr1XzT0AdYkL-QgBX";
const APPS_SCRIPT_FALLBACK_URL = process.env.APPS_SCRIPT_FALLBACK_URL || "https://script.google.com/macros/s/AKfycbz7dCyY67bQuB9OWdwZ8UvVK9EY1XOwtkpY6UKQks0MyHFZV4drG5L6eZK5HKPO0vI/exec";
const APPS_SCRIPT_SERVER_SECRET = process.env.APPS_SCRIPT_SERVER_SECRET || '';
const DRIVE_ROOT_FOLDERS = {
    PENDING: 'Pending Employees',
    ACTIVE: 'Active Employees',
    RELIEVED: 'Relieved Employees',
    RECYCLE_BIN: 'Recycle Bin',
    BLOCKED: 'Blocked Employees'
};

function getGoogleAuthClient() {
    const GoogleAuth = getGoogle().auth.GoogleAuth;
    return new GoogleAuth({
        scopes: [
            'https://www.googleapis.com/auth/drive',
            'https://www.googleapis.com/auth/drive.file',
            'https://www.googleapis.com/auth/spreadsheets'
        ]
    });
}

/**
 * Searches for or creates a folder inside a parent folder in Google Drive.
 */
async function getOrCreateDriveFolderServer(drive, parentId, folderName) {
    try {
        const escapedFolderName = String(folderName || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = `'${parentId}' in parents and name = '${escapedFolderName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
        const res = await drive.files.list({
            q,
            fields: 'files(id, name, webViewLink)',
            spaces: 'drive',
            pageSize: 1,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true
        });

        if (res.data.files && res.data.files.length > 0) {
            return res.data.files[0];
        }

        const createRes = await drive.files.create({
            requestBody: {
                name: folderName,
                mimeType: 'application/vnd.google-apps.folder',
                parents: [parentId]
            },
            fields: 'id, name, webViewLink',
            supportsAllDrives: true
        });

        return createRes.data;
    } catch (err) {
        console.warn(`[getOrCreateDriveFolderServer] Error finding/creating folder "${folderName}":`, err.message);
        throw err;
    }
}

/**
 * Streams a file directly from Firebase Cloud Storage bucket to Google Drive using googleapis.
 * Direct streaming eliminates base64 memory overhead and client timeouts.
 * Keeps permissions restricted to domain/service account without ANYONE_WITH_LINK.
 */
async function streamStorageFileToDriveServer(drive, storagePath, targetFolderId, customName) {
    const bucket = admin.storage().bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) {
        throw new Error(`File not found in storage: ${storagePath}`);
    }

    const [metadata] = await file.getMetadata();
    const mimeType = metadata.contentType || 'application/octet-stream';
    const fileName = customName || storagePath.split('/').pop() || 'document.pdf';

    // Stream directly from Cloud Storage without loading entire file into memory buffer
    const readStream = file.createReadStream();

    const uploadRes = await drive.files.create({
        requestBody: {
            name: fileName,
            parents: [targetFolderId]
        },
        media: {
            mimeType,
            body: readStream
        },
        fields: 'id, name, webViewLink, webContentLink',
        supportsAllDrives: true
    });

    return {
        fileId: uploadRes.data.id,
        url: uploadRes.data.webViewLink || `https://drive.google.com/file/d/${uploadRes.data.id}/view`
    };
}

/**
 * Fallback server-side upload to Apps Script proxy if GCP Service Account Drive permissions are not yet configured on the target drive folder.
 * Executed 100% server-to-server so client browser never deals with base64 memory bloat.
 */
async function uploadFileViaAppsScriptServer(storagePath, targetName, uniqueId, folderType) {
    const bucket = admin.storage().bucket();
    const file = bucket.file(storagePath);
    const [exists] = await file.exists();
    if (!exists) throw new Error(`File not found: ${storagePath}`);

    const [buffer] = await file.download();
    const base64 = buffer.toString('base64');
    const fileName = storagePath.split('/').pop() || 'document.pdf';

    if (!APPS_SCRIPT_SERVER_SECRET) {
        throw new Error('APPS_SCRIPT_SERVER_SECRET is not configured.');
    }

    const response = await fetch(APPS_SCRIPT_FALLBACK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
            filename: fileName,
            base64: base64,
            employeeName: targetName,
            operationName: folderType || 'Joining Documents',
            uniqueId: uniqueId,
            token: APPS_SCRIPT_SERVER_SECRET
        }),
        signal: AbortSignal.timeout(30000)
    });

    if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`Apps Script upload HTTP ${response.status}: ${errBody.slice(0, 200)}`);
    }
    const result = await response.json();
    if (!result.success) throw new Error(result.error || 'Apps Script fallback failed');
    return { fileId: result.fileId, url: result.url };
}

/**
 * Core engine to sync a submission or employee record to Google Drive and Google Sheets / Form.
 */
async function syncRecordToDriveAndSheetsCore(recordId, explicitType) {
    const db = admin.firestore();
    let targetSnap = null;
    let isEmployee = false;

    if (explicitType !== 'submission') {
        targetSnap = await resolveEmployeeDocAdmin(db, recordId);
        if (targetSnap && targetSnap.exists) {
            isEmployee = true;
        }
    }

    if (!targetSnap || !targetSnap.exists || explicitType === 'submission') {
        const subSnap = await resolveSubmissionDocAdmin(db, recordId, recordId);
        if (subSnap && subSnap.exists) {
            targetSnap = subSnap;
            isEmployee = false;
        } else if (!targetSnap || !targetSnap.exists) {
            throw new Error(`Record ${recordId} not found in Employees or Submissions.`);
        }
    }

    const targetDocRef = targetSnap.ref;
    const recordData = targetSnap.data() || {};
    const STALE_IN_PROGRESS_MS = 10 * 60 * 1000; // 10 minutes TTL (UDF-AUD-85)

    // F-07: Atomically check and claim driveBackupStatus='in_progress' inside a transaction
    const lockClaimed = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(targetDocRef);
        const freshData = freshSnap.exists ? (freshSnap.data() || {}) : {};
        if (freshData.driveBackupStatus === 'in_progress') {
            const startedMs = freshData.driveBackupStartedAt ? Date.parse(freshData.driveBackupStartedAt) : 0;
            if (startedMs && (Date.now() - startedMs) < STALE_IN_PROGRESS_MS) {
                return false;
            }
            console.warn(`[CLOUD-7] Stale driveBackupStatus='in_progress' exceeded 10m TTL for ${recordId}, reclaiming lock.`);
        }
        tx.update(targetDocRef, {
            driveBackupStatus: 'in_progress',
            driveBackupStartedAt: new Date().toISOString()
        });
        return true;
    });
    if (!lockClaimed) {
        console.log(`[CLOUD-7] Drive backup already in progress for ${recordId}, skipping duplicate invocation.`);
        return { success: true, status: 'already_in_progress' };
    }

    try {
        const applicantName = recordData.applicantName || recordData.name || (recordData.profileData && recordData.profileData.personalDetails && recordData.profileData.personalDetails.fullName) || 'Candidate';
        const folderId = recordData.employeeId || recordData.portalId || recordId;
        const formData = recordData.formData || recordData.profileData || recordData.data || {};
        const isPending = !isEmployee || folderId.startsWith('SUB-') || folderId.startsWith('UDF-') || !recordData.isActive;

        console.log(`[CLOUD-7 syncRecordToDriveAndSheetsCore] Starting sync for ${applicantName} (${folderId})...`);

        // 1. Collect all Storage paths from form data (H-15 / HIGH-07: enforce safe prefix, no traversal, and record ownership)
        const allowedOwnerIds = new Set(
            [recordId, targetSnap.id, recordData.employeeId, recordData.portalId, recordData.submissionId, recordData.uid, recordData.linkedUid]
                .filter(v => typeof v === 'string' && v.trim() !== '' && v.trim().toLowerCase() !== 'none')
                .map(v => v.trim())
        );
        const storagePaths = [];
        const isSafeSyncPath = (p) => {
            if (typeof p !== 'string') return false;
            const clean = p.trim();
            if (!clean || clean.includes('..') || clean.includes('\\')) return false;
            const parts = clean.split('/');
            if (parts.length < 3) return false;
            if (parts[0] !== 'onboarding' && parts[0] !== 'employees') return false;
            return allowedOwnerIds.has(parts[1]);
        };
        const isSafeObjKey = (k) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
        const extractPaths = (obj, prefix = '') => {
            if (!obj || typeof obj !== 'object') return;
            for (const key of Object.keys(obj)) {
                if (!isSafeObjKey(key)) continue;
                const val = obj[key];
                if (typeof val === 'string' && isSafeSyncPath(val)) {
                    storagePaths.push({ field: prefix ? `${prefix}.${key}` : key, path: val.trim() });
                } else if (typeof val === 'object' && val !== null) {
                    if ('storagePath' in val && typeof val.storagePath === 'string' && isSafeSyncPath(val.storagePath)) {
                        storagePaths.push({ field: prefix ? `${prefix}.${key}` : key, path: val.storagePath.trim() });
                    } else if (!('storagePath' in val)) {
                        extractPaths(val, prefix ? `${prefix}.${key}` : key);
                    }
                }
            }
        };
        extractPaths(formData);

        const updatedFormData = JSON.parse(JSON.stringify(formData));
        let uploadedCount = 0;
        let folderUrl = '';
        const uploadedDriveUrls = {};

        // 2. Initialize native googleapis Drive
        let driveClient = null;
        let joiningDocsFolderId = null;
        try {
            const auth = getGoogleAuthClient();
            driveClient = getGoogle().drive({ version: 'v3', auth });

            // Find or create parent folder (Pending Employees vs Active Employees)
            const parentFolderName = isPending ? DRIVE_ROOT_FOLDERS.PENDING : DRIVE_ROOT_FOLDERS.ACTIVE;
            const parentFolder = await getOrCreateDriveFolderServer(driveClient, ROOT_DRIVE_FOLDER_ID, parentFolderName);

            // Find or create candidate folder
            const candidateFolderName = `${folderId} - ${applicantName}`;
            const candidateFolder = await getOrCreateDriveFolderServer(driveClient, parentFolder.id, candidateFolderName);
            folderUrl = candidateFolder.webViewLink || `https://drive.google.com/drive/folders/${candidateFolder.id}`;

            // Find or create "Joining Documents" subfolder
            const joiningFolder = await getOrCreateDriveFolderServer(driveClient, candidateFolder.id, 'Joining Documents');
            joiningDocsFolderId = joiningFolder.id;
            console.log(`[CLOUD-7] Native Google Drive folder ready: ${candidateFolderName} (${joiningDocsFolderId})`);
        } catch (authDriveErr) {
            console.warn(`[CLOUD-7] Native Drive folder access failed (will use server fallback):`, authDriveErr.message);
        }

        // 3. Stream each file to Google Drive
        let skipNativeStream = false;
        for (const item of storagePaths) {
            try {
                const fileName = item.path.split('/').pop() || 'document.pdf';
                let driveRes = null;

                if (driveClient && joiningDocsFolderId && !skipNativeStream) {
                    try {
                        driveRes = await streamStorageFileToDriveServer(driveClient, item.path, joiningDocsFolderId, fileName);
                        console.log(`[CLOUD-7] ✅ Streamed ${fileName} natively via googleapis to Drive (${driveRes.url})`);
                    } catch (streamErr) {
                        if (/storage quota/i.test(streamErr.message || '')) {
                            skipNativeStream = true;
                        }
                        console.warn(`[CLOUD-7] Direct stream error for ${fileName}, attempting server fallback:`, streamErr.message);
                    }
                }

                if (!driveRes) {
                    driveRes = await uploadFileViaAppsScriptServer(item.path, applicantName, folderId, 'Joining Documents');
                    console.log(`[CLOUD-7] ✅ Uploaded ${fileName} via server fallback to Drive (${driveRes.url})`);
                }

                if (driveRes && driveRes.url) {
                    uploadedCount++;
                    uploadedDriveUrls[item.field] = driveRes.url;

                    // Update field in updatedFormData (F-12: prototype-key guard)
                    const fieldParts = item.field.split('.');
                    if (fieldParts.every(isSafeObjKey)) {
                        let curr = updatedFormData;
                        for (let i = 0; i < fieldParts.length - 1; i++) {
                            if (!curr[fieldParts[i]]) curr[fieldParts[i]] = {};
                            curr = curr[fieldParts[i]];
                        }
                        const lastKey = fieldParts[fieldParts.length - 1];
                        if (curr[lastKey] && typeof curr[lastKey] === 'object') {
                            curr[lastKey].driveUrl = driveRes.url;
                        } else {
                            curr[lastKey] = {
                                storagePath: item.path,
                                driveUrl: driveRes.url
                            };
                        }
                    }
                }
            } catch (fileErr) {
                console.warn(`[CLOUD-7] Error uploading ${item.path} to Drive:`, fileErr.message);
            }
        }

        // 4. Update document in Firestore with Drive URLs and honest backup status (M-19: merge only uploaded driveUrl fields on fresh tx snapshot)
        const totalExpected = storagePaths.length;
        const computedDriveStatus = totalExpected === 0
            ? 'completed'
            : (uploadedCount === totalExpected
                ? 'completed'
                : (uploadedCount > 0 ? 'partial' : 'failed'));
        const driveUrlEntries = Object.entries(uploadedDriveUrls);
        const pathByField = new Map(storagePaths.map(s => [s.field, s.path]));
        const applyDriveUrlsToObj = (baseObj) => {
            const copy = (baseObj && typeof baseObj === 'object') ? JSON.parse(JSON.stringify(baseObj)) : {};
            for (const [fieldPath, driveUrl] of driveUrlEntries) {
                const parts = fieldPath.split('.');
                if (!parts.every(isSafeObjKey)) continue;
                let curr = copy;
                for (let i = 0; i < parts.length - 1; i++) {
                    if (!curr[parts[i]] || typeof curr[parts[i]] !== 'object') curr[parts[i]] = {};
                    curr = curr[parts[i]];
                }
                const lastKey = parts[parts.length - 1];
                if (curr[lastKey] && typeof curr[lastKey] === 'object') {
                    curr[lastKey].driveUrl = driveUrl;
                } else {
                    curr[lastKey] = {
                        storagePath: pathByField.get(fieldPath) || (typeof curr[lastKey] === 'string' ? curr[lastKey] : ''),
                        driveUrl
                    };
                }
            }
            return copy;
        };

        await db.runTransaction(async (tx) => {
            const freshSnap = await tx.get(targetDocRef);
            const fresh = freshSnap.exists ? (freshSnap.data() || {}) : {};
            const updatePayload = {
                driveBackupStatus: computedDriveStatus,
                driveBackupAt: new Date().toISOString(),
                driveBackupUploadedCount: uploadedCount,
                driveBackupTotalCount: totalExpected,
                ...(computedDriveStatus === 'completed'
                    ? { driveBackupError: admin.firestore.FieldValue.delete() }
                    : { driveBackupError: `Uploaded ${uploadedCount} of ${totalExpected} file(s) to Google Drive.` }),
                ...(folderUrl ? { driveFolderUrl: folderUrl } : {})
            };
            if (driveUrlEntries.length > 0) {
                if (isEmployee) {
                    if (fresh.data && typeof fresh.data === 'object') updatePayload.data = applyDriveUrlsToObj(fresh.data);
                    if (fresh.profileData && typeof fresh.profileData === 'object') updatePayload.profileData = applyDriveUrlsToObj(fresh.profileData);
                    if (fresh.formData && typeof fresh.formData === 'object') updatePayload.formData = applyDriveUrlsToObj(fresh.formData);
                } else {
                    updatePayload.formData = applyDriveUrlsToObj(fresh.formData || fresh.data || {});
                }
            }
            tx.update(targetDocRef, updatePayload);
        });
        console.log(`[CLOUD-7] Firestore doc ${recordId} updated with ${uploadedCount} Drive links.`);

        // 5. Append row to Google Sheets via sheets.spreadsheets.values.append or Google Form (M-20: pass authoritative targetDocRef)
        let sheetsSyncStatus = 'pending';
        const sheetsDiag = {};
        try {
            sheetsSyncStatus = await appendSubmissionToSheetsServer(recordData, updatedFormData, folderUrl, targetDocRef, sheetsDiag);
            // MED-02: Do not overwrite an in-flight sync's status when a concurrent call returns 'already_synced'
            if (sheetsSyncStatus !== 'already_synced') {
                const isSheetsSuccess = sheetsSyncStatus === 'sheets_appended' || sheetsSyncStatus === 'form_synced';
                await targetDocRef.update({
                    googleFormSyncStatus: isSheetsSuccess ? 'synced' : 'failed',
                    googleFormSyncedAt: new Date().toISOString(),
                    googleSheetsSyncStatus: sheetsSyncStatus,
                    googleSheetsSyncError: isSheetsSuccess
                        ? admin.firestore.FieldValue.delete()
                        : (sheetsDiag.error || admin.firestore.FieldValue.delete())
                });
            }
        } catch (sheetErr) {
            console.warn(`[CLOUD-7] Sheets sync warning for ${recordId}:`, sheetErr.message);
            sheetsDiag.error = String(sheetErr?.message || sheetErr).slice(0, 200);
            await targetDocRef.update({
                googleFormSyncStatus: 'failed',
                googleSheetsSyncStatus: 'error',
                googleSheetsSyncError: sheetsDiag.error
            }).catch(() => { });
        }

        return {
            success: computedDriveStatus === 'completed',
            status: computedDriveStatus,
            count: uploadedCount,
            totalCount: totalExpected,
            folderUrl,
            driveUrls: uploadedDriveUrls,
            sheetsStatus: sheetsSyncStatus,
            ...(sheetsDiag.error ? { sheetsError: sheetsDiag.error } : {})
        };
    } catch (syncErr) {
        console.error(`[CLOUD-7] Drive and Sheets sync failed for ${recordId}:`, syncErr);
        await targetDocRef.update({
            driveBackupStatus: 'failed',
            driveBackupError: syncErr.message || 'Sync failed'
        }).catch(() => { });
        throw syncErr;
    }
}

/**
 * Appends candidate onboarding data to Google Sheets via sheets.spreadsheets.values.append()
 * Falls back to server-side Google Form submission if no spreadsheet ID is configured.
 */
async function appendSubmissionToSheetsServer(recordData, formData, driveFolderUrl, targetDocRef = null, diagOut = null) {
    const db = admin.firestore();

    // 0. M-20: Atomic transactional idempotency lock on authoritative targetDocRef (no collection guessing)
    if (targetDocRef) {
        const shouldSkip = await db.runTransaction(async (tx) => {
            const snap = await tx.get(targetDocRef);
            if (!snap.exists) return false;
            const status = snap.data()?.googleFormSyncStatus;
            if (status === 'synced' || status === 'in_progress') {
                return true;
            }
            tx.update(targetDocRef, { googleFormSyncStatus: 'in_progress' });
            return false;
        });
        if (shouldSkip) {
            console.log(`[appendSubmissionToSheetsServer] Already synced or in progress for record, skipping duplicate sheet row.`);
            return 'already_synced';
        }
    } else if (recordData.googleFormSyncStatus === 'synced' || recordData.googleFormSyncStatus === 'in_progress') {
        console.log(`[appendSubmissionToSheetsServer] Already synced or in progress for record, skipping duplicate sheet row.`);
        return 'already_synced';
    }

    // 1. Check for configured Spreadsheet ID
    const portalConfigSnap = await db.collection('settings').doc('portal_config').get();
    const portalConfig = portalConfigSnap.exists ? portalConfigSnap.data() : {};
    const spreadsheetId = portalConfig.googleSpreadsheetId || portalConfig.spreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

    // Resolve Candidate Email
    let email = recordData.linkedGoogleEmail || recordData.email || null;
    if (!email && formData && typeof formData === 'object') {
        if (formData.email && typeof formData.email === 'string' && formData.email.includes('@')) {
            email = formData.email.trim();
        } else if (formData.personalEmail && typeof formData.personalEmail === 'string' && formData.personalEmail.includes('@')) {
            email = formData.personalEmail.trim();
        } else if (formData.applicantEmail && typeof formData.applicantEmail === 'string' && formData.applicantEmail.includes('@')) {
            email = formData.applicantEmail.trim();
        } else {
            for (const val of Object.values(formData)) {
                if (typeof val === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim())) {
                    email = val.trim();
                    break;
                }
            }
        }
    }

    // Resolve Site Name
    const SITE_FIELD_ID = '52ae217b-2602-4337-a1cd-a1f9bd36a4b0';
    let resolvedSiteName = (recordData.siteName && typeof recordData.siteName === 'string') ? recordData.siteName.trim() : '';
    const rawSiteVal = formData[SITE_FIELD_ID];
    if (!resolvedSiteName && rawSiteVal && typeof rawSiteVal === 'string') {
        try {
            const sitesSnap = await db.collection('settings').doc('sites').get();
            if (sitesSnap.exists) {
                const sitesList = sitesSnap.data()?.sites || [];
                const matchedSite = sitesList.find(s =>
                    s.id === rawSiteVal ||
                    (s.name && s.name.trim().toLowerCase() === rawSiteVal.trim().toLowerCase())
                );
                if (matchedSite && matchedSite.name) {
                    resolvedSiteName = matchedSite.name;
                }
            }
        } catch (e) { }
    }

    // Build row values according to GOOGLE_FORM_MAPPING
    const textValues = {};
    for (const [portalId, mapping] of Object.entries(GOOGLE_FORM_MAPPING.TEXT_FIELDS)) {
        let val = formData[portalId];
        if (portalId === SITE_FIELD_ID && resolvedSiteName) {
            val = resolvedSiteName;
        }
        if (val !== undefined && val !== null) {
            if (typeof val === 'string') textValues[mapping.title] = val.trim();
            else if (typeof val === 'object') textValues[mapping.title] = val.driveUrl || val.storagePath || JSON.stringify(val);
            else textValues[mapping.title] = String(val).trim();
        } else {
            textValues[mapping.title] = '';
        }
    }

    const fileValues = {};
    for (const [portalId, mapping] of Object.entries(GOOGLE_FORM_MAPPING.FILE_FIELDS)) {
        const fileData = formData[portalId];
        let url = '';
        if (typeof fileData === 'string') {
            url = fileData;
        } else if (typeof fileData === 'object' && fileData !== null) {
            url = fileData.driveUrl || fileData.storagePath || '';
        }
        fileValues[mapping.title] = url;
    }

    // Attempt direct googleapis Sheets append if spreadsheetId is configured
    if (spreadsheetId) {
        try {
            const auth = getGoogleAuthClient();
            const sheets = getGoogle().sheets({ version: 'v4', auth });

            const row = [
                new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
                email || '',
                textValues['Name'] || recordData.applicantName || '',
                textValues['Contact Number'] || recordData.contactNumber || '',
                textValues['Gender'] || '',
                textValues['Date of Birth'] || '',
                textValues['Citizenship'] || '',
                textValues['Blood Group'] || '',
                textValues['Height'] || '',
                textValues['Identity Marks'] || '',
                textValues['Marital Status'] || '',
                textValues['Spouse Name'] || '',
                textValues['Qualification'] || '',
                textValues['Post of Apply'] || '',
                resolvedSiteName || textValues['Unit or Facility'] || '',
                textValues['Any Police Case'] || '',
                textValues['Previous Employment History'] || '',
                textValues['Previous Company & Experience'] || '',
                textValues['Present Address'] || '',
                textValues['Permanent Address'] || '',
                textValues['Reference Name'] || '',
                textValues['Reference Relationship'] || '',
                textValues['Reference Address'] || '',
                textValues['Reference Contact No'] || '',
                textValues['Father Name'] || '',
                textValues['Mother Name'] || '',
                textValues['Father Mobile Number'] || '',
                textValues['Mother Mobile Number'] || '',
                textValues['Aadhar Card No'] || '',
                textValues['PAN Card No'] || '',
                textValues['UAN No or EPFO'] || '',
                textValues['ESI No'] || '',
                textValues['PVC (Police Verification Certificate)'] || '',
                textValues['PVC Number (If YES)'] || '',
                textValues['Bank Name'] || '',
                textValues['Account No'] || '',
                textValues['IFSC Code'] || '',
                textValues['Branch Name'] || '',
                fileValues['Aadhar Card  (Front)'] || '',
                fileValues['Aadhar Card  (Back)'] || '',
                fileValues['PAN  Card'] || '',
                fileValues['Bank Passbook or Cheque'] || '',
                fileValues['SSC - 10th, INTER, DEGREE MEMO'] || '',
                fileValues['Photo'] || '',
                fileValues['PVC'] || '',
                fileValues['Electricity Bill'] || '',
                driveFolderUrl || ''
            ];

            await sheets.spreadsheets.values.append({
                spreadsheetId,
                range: 'Sheet1!A:AU',
                valueInputOption: 'RAW', // UDF-AUD-85: Use RAW to eliminate formula injection
                requestBody: {
                    values: [row]
                }
            });

            console.log(`[CLOUD-7] ✅ Appended row directly to Google Sheets (${spreadsheetId})`);
            return 'sheets_appended';
        } catch (sheetApiErr) {
            console.warn(`[CLOUD-7] Direct Sheets API append error:`, sheetApiErr.message);
        }
    }

    // Complementary / Fallback: Submit to Google Form / Apps Script Webhook server-side
    const neutralizeFormula = (raw) => {
        const s = String(raw ?? '').trim();
        return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    };
    const fields = [];
    for (const [title, value] of Object.entries({ ...textValues, ...fileValues })) {
        if (value && String(value).trim() !== '') {
            fields.push({ title, value: neutralizeFormula(value) });
        }
    }
    if (email) {
        fields.push({ title: 'Email', value: email });
        fields.push({ title: 'Email Address', value: email });
        fields.push({ title: 'Email ID', value: email });
    }

    if (!APPS_SCRIPT_SERVER_SECRET) {
        console.warn(`[CLOUD-7] APPS_SCRIPT_SERVER_SECRET is not configured.`);
        return 'form_sync_not_configured';
    }

    try {
        const res = await fetch(APPS_SCRIPT_FALLBACK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({
                action: 'submit_to_form',
                fields,
                email: email || null,
                token: APPS_SCRIPT_SERVER_SECRET
            }),
            signal: AbortSignal.timeout(45000)
        });
        const rawText = await res.text().catch(() => '');
        if (!res.ok) {
            throw new Error(`Apps Script form sync HTTP ${res.status}: ${rawText.slice(0, 200)}`);
        }
        let formRes;
        try {
            formRes = JSON.parse(rawText);
        } catch (parseErr) {
            throw new Error(`Apps Script non-JSON response (${res.status}): ${rawText.slice(0, 200)}`);
        }
        console.log(`[CLOUD-7] Server-side Form Sync Response:`, formRes);
        if (!formRes.success) {
            const failMsg = String(formRes?.error || formRes?.message || 'Apps Script returned success=false').slice(0, 200);
            if (diagOut) diagOut.error = failMsg;
            return 'form_sync_failed';
        }
        return 'form_synced';
    } catch (formErr) {
        const errMsg = String(formErr?.message || formErr).slice(0, 200);
        if (diagOut) diagOut.error = errMsg;
        console.warn(`[CLOUD-7] Server-side Form sync HTTP error:`, errMsg);
        return 'form_sync_error';
    }
}

// Callable wrapper for syncEmployeeToGoogleDriveServer
exports.syncEmployeeToGoogleDriveServer = secureOnCall({ timeoutSeconds: 300, memory: '1GiB' }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to sync Drive files.');
    }

    // SEC-13 / UDF-AUD-231: Permission-gated via SYSTEM_SYNC_DRIVE_SHEETS (site-scoped for non-SuperAdmins)
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);
    if (!authz.isSuperAdmin && !authz.permissions.includes('SYSTEM_SYNC_DRIVE_SHEETS')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SYSTEM_SYNC_DRIVE_SHEETS to trigger Google Drive file synchronization.');
    }

    const { recordId, targetType } = request.data || {};
    if (!recordId) {
        throw new functions.https.HttpsError('invalid-argument', 'Missing recordId.');
    }

    try {
        if (!authz.isSuperAdmin) {
            let scopedSnap = null;
            if (targetType !== 'submission') {
                scopedSnap = await resolveEmployeeDocAdmin(db, recordId);
            }
            if (!scopedSnap || !scopedSnap.exists || targetType === 'submission') {
                const subSnap = await resolveSubmissionDocAdmin(db, recordId, recordId);
                if (subSnap && subSnap.exists) scopedSnap = subSnap;
            }
            if (!scopedSnap || !scopedSnap.exists) {
                throw new functions.https.HttpsError('not-found', `Record ${recordId} not found.`);
            }
            assertStaffHasSiteAccess(
                authz,
                collectRecordSiteIds(scopedSnap.data()),
                ['EMPLOYEES_VIEW_SCOPE_ALL', 'SUBMISSIONS_VIEW_SCOPE_ALL', 'MANAGE_ALL_SITES'],
                'You do not have site management authority to sync Google Drive files for this record.'
            );
        }
        return await syncRecordToDriveAndSheetsCore(recordId, targetType);
    } catch (err) {
        console.error(`[syncEmployeeToGoogleDriveServer] Error syncing ${recordId}:`, err);
        if (err instanceof functions.https.HttpsError) throw err;
        throw new functions.https.HttpsError('internal', err.message || 'Drive sync failed');
    }
});

// Callable wrapper for syncSubmissionToSheetsServer
exports.syncSubmissionToSheetsServer = secureOnCall({ timeoutSeconds: 120 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to sync submission.');
    }

    // SEC-13 / UDF-AUD-231 / #548: Enforce active staff, permission, and valid submissionId format
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);
    if (!authz.isSuperAdmin && !authz.permissions.includes('SYSTEM_SYNC_DRIVE_SHEETS')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SYSTEM_SYNC_DRIVE_SHEETS to trigger Google Sheets synchronization.');
    }

    const { submissionId } = request.data || {};
    if (!submissionId || typeof submissionId !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(submissionId.trim())) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid submissionId is required.');
    }
    const cleanSubId = submissionId.trim();

    try {
        const subSnap = await db.collection('onboarding_submissions').doc(cleanSubId).get();
        if (!subSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Submission ${submissionId} not found.`);
        }
        const data = subSnap.data() || {};
        assertStaffHasSiteAccess(
            authz,
            collectRecordSiteIds(data),
            ['SUBMISSIONS_VIEW_SCOPE_ALL', 'EMPLOYEES_VIEW_SCOPE_ALL', 'MANAGE_ALL_SITES'],
            'You do not have site management authority to sync this submission to Sheets.'
        );
        const formData = data.formData || data.data || {};
        const folderUrl = data.driveFolderUrl || '';

        const sheetsDiag = {};
        const status = await appendSubmissionToSheetsServer(data, formData, folderUrl, null, sheetsDiag);
        const isSheetsSuccess = status === 'sheets_appended' || status === 'form_synced' || status === 'already_synced';
        await subSnap.ref.update({
            googleFormSyncStatus: isSheetsSuccess ? 'synced' : 'failed',
            googleFormSyncedAt: new Date().toISOString(),
            googleSheetsSyncStatus: status,
            googleSheetsSyncError: isSheetsSuccess
                ? admin.firestore.FieldValue.delete()
                : (sheetsDiag.error || admin.firestore.FieldValue.delete())
        });

        return { success: isSheetsSuccess, status, ...(sheetsDiag.error ? { sheetsError: sheetsDiag.error } : {}) };
    } catch (err) {
        console.error(`[syncSubmissionToSheetsServer] Error syncing ${submissionId}:`, err);
        if (err instanceof functions.https.HttpsError) throw err;
        throw new functions.https.HttpsError('internal', err.message || 'Sheets sync failed');
    }
});

/**
 * SEC-05: Rate-limited draft submission retrieval with 24-hour IP ban on brute-force attempts.
 */
exports.getDraftSubmissionSecure = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to resume a draft.');
    }

    const rawIp = resolveClientIp(request);
    const clientIp = rawIp.replace(/[^a-zA-Z0-9_-]/g, '_');
    const db = admin.firestore();
    const now = Date.now();
    const ONE_DAY_MS = 24 * 60 * 60 * 1000;

    const blockRef = db.collection('ip_rate_limits').doc(clientIp);
    const blockSnap = await blockRef.get();

    if (blockSnap.exists) {
        const blockData = blockSnap.data() || {};
        if (blockData.blockedUntil && blockData.blockedUntil > now) {
            const hoursLeft = Math.ceil((blockData.blockedUntil - now) / (60 * 60 * 1000));
            console.warn(`[SECURITY] Blocked IP ${clientIp} attempted to access draft while banned.`);
            throw new functions.https.HttpsError(
                'resource-exhausted',
                `Access temporarily denied. This IP address is blocked for ${hoursLeft} more hour(s) due to repeated invalid draft attempts.`
            );
        }
    }

    const { draftId, verificationPhoneLast4, verificationDob } = request.data || {};
    if (!draftId || typeof draftId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'draftId is required.');
    }

    const cleanId = draftId.trim();
    if (!cleanId || cleanId.includes('/') || cleanId.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid draft ID format.');
    }
    let docSnap = await db.collection('draft_submissions').doc(cleanId).get();
    if (!docSnap.exists && cleanId.toUpperCase() !== cleanId) {
        docSnap = await db.collection('draft_submissions').doc(cleanId.toUpperCase()).get();
    }

    if (!docSnap.exists) {
        // Transactional counter increment prevents concurrent requests from bypassing the 5-attempt lockout (UDF-F11)
        const outcome = await db.runTransaction(async (tx) => {
            const freshBlock = await tx.get(blockRef);
            const prev = freshBlock.exists ? Number(freshBlock.data().failedAttempts || 0) : 0;
            const next = prev + 1;
            if (next >= 5) {
                tx.set(blockRef, {
                    clientIp,
                    failedAttempts: next,
                    blockedUntil: now + ONE_DAY_MS,
                    lastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
                    reason: 'Brute-force draft guessing'
                });
                return { banned: true, count: next };
            }
            tx.set(blockRef, {
                clientIp,
                failedAttempts: next,
                lastAttemptAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            return { banned: false, count: next };
        });

        if (outcome.banned) {
            console.warn(`[SECURITY] IP ${clientIp} BANNED for 24 hours after ${outcome.count} failed draft lookups.`);
            throw new functions.https.HttpsError(
                'resource-exhausted',
                'Too many invalid attempts. Your IP address has been blocked for 24 hours.'
            );
        }
        throw new functions.https.HttpsError('not-found', `Draft not found. (Attempt ${outcome.count} of 5)`);
    }

    const draftData = docSnap.data() || {};
    let isStaff = false;
    const isAnonCaller = request.auth.token?.firebase?.sign_in_provider === 'anonymous' || request.auth.token?.provider_id === 'anonymous';
    if (!isAnonCaller) {
        try {
            // M-10: Use real resolveStaffAuthz fields (isActiveStaff / isSuperAdmin) instead of nonexistent staffAuthz.isAdmin
            const staffAuthz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { allowEmployee: true });
            isStaff = Boolean(staffAuthz?.isSuperAdmin || staffAuthz?.isActiveStaff);
        } catch (authzErr) {
            if (request.auth.token?.isAdmin === true || request.auth.token?.isSuperAdmin === true) {
                throw new functions.https.HttpsError('permission-denied', 'Staff session is no longer active.');
            }
            isStaff = false;
        }
    }
    if (draftData.isGoogleDraft && draftData.ownerUid && draftData.ownerUid !== request.auth.uid) {
        if (!isStaff) {
            throw new functions.https.HttpsError('permission-denied', 'This Google draft belongs to a different account.');
        }
    }

    // Cross-device Manual/Guest verification: ONLY required when not Google-linked, not staff,
    // not already owner/activeSessionUid, AND the draft already has a Phone number or DOB saved.
    const isCrossDeviceGuest = !draftData.isGoogleDraft
        && !isStaff
        && draftData.ownerUid !== request.auth.uid
        && draftData.activeSessionUid !== request.auth.uid;

    if (isCrossDeviceGuest) {
        const inner = (draftData.data && typeof draftData.data === 'object') ? draftData.data : {};
        const rawPhone = String(
            inner['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] || inner.phone || inner.phoneNumber || inner.contactNumber || ''
        ).replace(/\D/g, '');
        const storedLast4 = rawPhone.length >= 4 ? rawPhone.slice(-4) : '';

        const normalizeDobVal = (raw) => {
            const s = String(raw || '').trim();
            if (!s) return '';
            if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
            const dmy = s.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
            if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
            return '';
        };
        const storedDob = normalizeDobVal(
            inner['6e570a01-14e0-4e18-b112-97ddc51d0778'] || inner.dob || inner.dateOfBirth || ''
        );

        if (storedLast4 || storedDob) {
            const cleanInputLast4 = String(verificationPhoneLast4 || '').replace(/\D/g, '').slice(-4);
            const cleanInputDob = normalizeDobVal(verificationDob);

            if (!cleanInputLast4 && !cleanInputDob) {
                return {
                    requiresVerification: true,
                    maskedPhone: storedLast4 ? '••••••••••' : null,
                    hasPhone: Boolean(storedLast4),
                    hasDob: Boolean(storedDob)
                };
            }

            const phoneMatched = Boolean(storedLast4 && cleanInputLast4 && cleanInputLast4 === storedLast4);
            const dobMatched = Boolean(storedDob && cleanInputDob && cleanInputDob === storedDob);
            if (!phoneMatched && !dobMatched) {
                const outcome = await db.runTransaction(async (tx) => {
                    const freshBlock = await tx.get(blockRef);
                    const prev = freshBlock.exists ? Number(freshBlock.data().failedAttempts || 0) : 0;
                    const next = prev + 1;
                    if (next >= 5) {
                        tx.set(blockRef, {
                            clientIp,
                            failedAttempts: next,
                            blockedUntil: now + ONE_DAY_MS,
                            lastAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
                            reason: 'Brute-force draft verification'
                        });
                        return { banned: true, count: next };
                    }
                    tx.set(blockRef, {
                        clientIp,
                        failedAttempts: next,
                        lastAttemptAt: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });
                    return { banned: false, count: next };
                });

                if (outcome.banned) {
                    throw new functions.https.HttpsError(
                        'resource-exhausted',
                        'Too many invalid attempts. Your IP address has been blocked for 24 hours.'
                    );
                }
                throw new functions.https.HttpsError(
                    'permission-denied',
                    `Verification details did not match this draft. (Attempt ${outcome.count} of 5)`
                );
            }
        }
    }

    // Success - clear any previous failed attempt counter after verification passes
    if (blockSnap.exists && blockSnap.data().failedAttempts > 0) {
        await blockRef.delete().catch(() => { });
    }

    if (!draftData.isGoogleDraft && !isStaff && draftData.activeSessionUid !== request.auth.uid) {
        await docSnap.ref.set({
            activeSessionUid: request.auth.uid,
            lastResumedAt: new Date().toISOString()
        }, { merge: true });
        draftData.activeSessionUid = request.auth.uid;
    }
    return { id: docSnap.id, data: draftData };
});

// Securely transfers ownership of an anonymous Guest draft to an existing Google account
// after mid-form Link Google switches sessions via signInWithCredential.
exports.claimGuestDraftForGoogleServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated with Google to claim a draft.');
    }
    const token = request.auth.token || {};
    if (token.firebase?.sign_in_provider !== 'google.com') {
        throw new functions.https.HttpsError('permission-denied', 'A verified Google session is required to claim a Guest draft.');
    }
    if (token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }

    const { draftId, anonIdToken } = request.data || {};
    if (!draftId || typeof draftId !== 'string' || !anonIdToken || typeof anonIdToken !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'draftId and anonIdToken are required.');
    }
    const cleanDraftId = draftId.trim();
    if (!cleanDraftId || cleanDraftId.includes('/') || cleanDraftId.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid draftId format.');
    }

    let anonDecoded;
    try {
        anonDecoded = await admin.auth().verifyIdToken(anonIdToken);
    } catch (verifyErr) {
        throw new functions.https.HttpsError('permission-denied', 'Previous Guest session could not be verified.');
    }
    const anonUid = anonDecoded.uid;
    const isVerifiedAnonSource = anonDecoded.firebase?.sign_in_provider === 'anonymous';
    if (!anonUid || !isVerifiedAnonSource) {
        throw new functions.https.HttpsError('permission-denied', 'Only anonymous Guest drafts can be claimed.');
    }

    const db = admin.firestore();
    await assertPortalWritable(db, false);
    const clientIp = resolveClientIp(request);
    const [uidRl, ipRl] = await Promise.all([
        checkDistributedRateLimit(db, `claim_draft_uid_${request.auth.uid}`, 15, 60 * 1000),
        checkDistributedRateLimit(db, `claim_draft_ip_${clientIp}`, 15, 60 * 1000)
    ]);
    if (!uidRl.allowed || !ipRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many draft claim attempts. Please wait a minute.');
    }

    const draftRef = db.collection('draft_submissions').doc(cleanDraftId);
    const verifiedEmail = token.email ? String(token.email).toLowerCase().trim() : null;

    const result = await db.runTransaction(async (tx) => {
        const draftSnap = await tx.get(draftRef);
        if (!draftSnap.exists) {
            return { claimed: false, reason: 'not-found' };
        }
        const draftData = draftSnap.data() || {};
        if (draftData.isGoogleDraft === true && draftData.ownerUid === request.auth.uid) {
            return { claimed: true, id: cleanDraftId, alreadyClaimed: true };
        }
        if (draftData.isGoogleDraft === true && draftData.ownerUid && draftData.ownerUid !== request.auth.uid) {
            throw new functions.https.HttpsError('permission-denied', 'This draft is already linked to a different Google account.');
        }
        if (draftData.ownerUid !== anonUid && draftData.activeSessionUid !== anonUid) {
            throw new functions.https.HttpsError('permission-denied', 'This Guest draft does not belong to the previous session.');
        }

        tx.set(draftRef, {
            ownerUid: request.auth.uid,
            activeSessionUid: request.auth.uid,
            ownerEmail: verifiedEmail,
            isGoogleDraft: true,
            lastUpdated: new Date().toISOString()
        }, { merge: true });

        return { claimed: true, id: cleanDraftId };
    });

    return result;
});

// ─────────────────────────────────────────────────────────────────────────────
// CLOUD-8: ENTERPRISE OPERATIONS (PERMANENT DELETE, RECYCLE RESTORE, SITE DELETE, PROMOTION, BULK IMPORT)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 1. permanentDeleteEmployeeServer
 * Cascading permanent deletion of an employee, all linked records across 8 collections,
 * Cloud Storage files, and Google Drive folders.
 */
exports.permanentDeleteEmployeeServer = secureOnCall({ timeoutSeconds: 300, memory: '1GiB' }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to delete employee records.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const uid = request.auth.uid;
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { employeeId, employeeName, deep } = request.data || {};
    if (!employeeId || typeof employeeId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId is required.');
    }

    // Authorization: Deep Purge strictly requires DELETE_EMPLOYEE (or SuperAdmin) + fresh 5-min re-auth; standard delete accepts DELETE_EMPLOYEE or DELETE_SUBMISSION (UDF-F03)
    const isDeepPurge = deep !== false;
    const hasDeletePerm = isSuperAdmin ||
        (isDeepPurge
            ? permissions.includes('DELETE_EMPLOYEE')
            : (permissions.includes('DELETE_EMPLOYEE') || permissions.includes('DELETE_SUBMISSION')));
    if (!hasDeletePerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to permanently delete employee or submission records.');
    }
    if (isDeepPurge) {
        const authTimeSec = Number(token.auth_time || 0);
        if (!authTimeSec || (Math.floor(Date.now() / 1000) - authTimeSec) > 300) {
            throw new functions.https.HttpsError('failed-precondition', 'Recent re-authentication (within 5 minutes) is required for permanent Deep Purge.');
        }
    }

    // Resolve employee document
    const empSnap = await resolveEmployeeDocAdmin(db, employeeId);
    let subSnap = null;
    if (!empSnap || !empSnap.exists) {
        subSnap = await resolveSubmissionDocAdmin(db, employeeId, employeeId);
        if (!subSnap || !subSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Employee or Submission "${employeeId}" not found.`);
        }
    } else {
        const pId = (empSnap.data() && (empSnap.data().portalId || empSnap.data().employeeId)) || employeeId;
        subSnap = await resolveSubmissionDocAdmin(db, pId, employeeId);
    }

    const empData = empSnap && empSnap.exists ? empSnap.data() : {};
    const subData = subSnap && subSnap.exists ? subSnap.data() : {};
    const siteId = empData.currentSiteId || empData.siteId || subData.siteId || '';

    // #541: Always require DELETE_EMPLOYEE + recent 5-min re-auth when deleting an active employee record
    const isActiveEmployeeTarget = Boolean(empSnap && empSnap.exists && empData.isActive !== false && !empData.deletedAt);
    if (!isSuperAdmin && isActiveEmployeeTarget && !permissions.includes('DELETE_EMPLOYEE')) {
        throw new functions.https.HttpsError('permission-denied', 'DELETE_EMPLOYEE permission is required to permanently delete an active employee.');
    }
    if (isActiveEmployeeTarget && !isDeepPurge) {
        const authTimeSec = Number(token.auth_time || 0);
        if (!authTimeSec || (Math.floor(Date.now() / 1000) - authTimeSec) > 300) {
            throw new functions.https.HttpsError('failed-precondition', 'Recent re-authentication (within 5 minutes) is required to permanently delete an active employee.');
        }
    }

    // Site authority check for non-SuperAdmins (H-08: EMPLOYEES_VIEW_SCOPE_ALL only)
    if (!isSuperAdmin) {
        const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');
        if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${siteId || 'Unassigned'}".`);
        }
    }

    // Collect all associated identifiers (strictly allowlist safe Storage path tokens — #541)
    const isSafeDeleteId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{3,}$/.test(id.trim()) && id.trim().toLowerCase() !== 'none';
    const allIds = new Set();
    [
        employeeId, empSnap?.id, empData.employeeId, empData.portalId, empData.uid, empData.linkedUid, empData.googleUid,
        subSnap?.id, subData.employeeId, subData.portalId, subData.uid, subData.linkedUid, subData.googleUid
    ]
        .filter(id => id && typeof id === 'string')
        .map(id => id.trim())
        .filter(isSafeDeleteId)
        .forEach(id => allIds.add(id));

    const idList = Array.from(allIds);
    const resolvedName = employeeName || empData.applicantName || subData.applicantName || 'Employee';

    // C-03: Commit Firestore deletions FIRST before destroying Storage/Drive KYC files so partial DB failure never orphans/loses files
    // 1. Cascading Delete associated request and operational records in batches
    let totalDeleted = 0;
    const collectionsToClean = [
        { name: 'leave_requests', field: 'employeeId' },
        { name: 'leave_requests', field: 'uid' },
        { name: 'resignations', field: 'employeeId' },
        { name: 'resignations', field: 'uid' },
        { name: 'account_updates', field: 'employeeId' },
        { name: 'account_updates', field: 'uid' },
        { name: 'attendance', field: 'userId' },
        { name: 'attendance', field: 'employeeId' },
        { name: 'disciplinary_actions', field: 'employeeId' },
        { name: 'disciplinary_actions', field: 'targetUserId' },
        { name: 'notifications', field: 'targetUserId' },
        { name: 'gamification_logs', field: 'userId' },
        { name: 'gamification_logs', field: 'userUid' },
        { name: 'daily_quiz_logs', field: 'userId' },
        { name: 'daily_quiz_logs', field: 'userUid' },
        { name: 'user_engagement', directId: true },
        { name: 'leave_balances', directId: true },
        { name: 'leave_balances', field: 'employeeId' },
        { name: 'leave_ledger', field: 'employeeId' },
        { name: 'leave_ledger', field: 'employeeDocId' },
        { name: 'complaints', field: 'userId' },
        { name: 'reward_redemptions', field: 'userId' },
        { name: 'bgv_records', field: 'employeeId' },
        { name: 'bgv_records', field: 'employeeDocId' },
        { name: 'bgv_records', field: 'submissionId' },
        { name: 'legacy_employee_imports', field: 'finalEmployeeId' },
        { name: 'correction_requests', field: 'targetId' },
        { name: 'correction_requests', field: 'submissionId' },
        { name: 'draft_submissions', field: 'ownerUid' }
    ];

    const commitDeletesInChunks = async (docRefs, label) => {
        const CHUNK_SIZE = 450;
        let deleted = 0;
        for (let i = 0; i < docRefs.length; i += CHUNK_SIZE) {
            const slice = docRefs.slice(i, i + CHUNK_SIZE);
            const batch = db.batch();
            slice.forEach((ref) => batch.delete(ref));
            try {
                await batch.commit();
                deleted += slice.length;
            } catch (chunkErr) {
                console.error(`[permanentDeleteEmployeeServer] Failed batch delete in ${label} (${slice.length} docs):`, chunkErr);
            }
        }
        return deleted;
    };

    for (const target of collectionsToClean) {
        if (target.directId) {
            const refs = idList.map(id => db.collection(target.name).doc(id));
            if (refs.length > 0) {
                totalDeleted += await commitDeletesInChunks(refs, target.name);
            }
        } else {
            for (const id of idList) {
                const qSnap = await db.collection(target.name).where(target.field, '==', id).get();
                if (!qSnap.empty) {
                    const refs = qSnap.docs.map(docSnap => docSnap.ref);
                    totalDeleted += await commitDeletesInChunks(refs, `${target.name}.${target.field}`);
                }
            }
        }
    }

    // 2. Delete Primary Records & any legacy universal recycle_bin copies (UDF-AUD-38)
    const primaryRefs = [];
    for (const id of idList) {
        primaryRefs.push(db.collection('employees').doc(id));
        primaryRefs.push(db.collection('onboarding_submissions').doc(id));
    }
    const idArray = Array.from(idList).filter(Boolean);
    for (let i = 0; i < idArray.length; i += 10) {
        const chunk = idArray.slice(i, i + 10);
        try {
            const binSnap = await db.collection('recycle_bin').where('originalId', 'in', chunk).get();
            binSnap.docs.forEach((d) => {
                const t = String(d.data()?.itemType || '').toUpperCase();
                if (t === 'EMPLOYEE' || t === 'SUBMISSION') {
                    primaryRefs.push(d.ref);
                }
            });
        } catch (binCleanupErr) {
            console.warn('[permanentDeleteEmployeeServer] Non-fatal recycle_bin cleanup error:', binCleanupErr.message);
        }
    }
    // Fail before deleting Storage/Drive/Locks if primary record deletion fails
    for (let i = 0; i < primaryRefs.length; i += 450) {
        const batch = db.batch();
        primaryRefs.slice(i, i + 450).forEach(ref => batch.delete(ref));
        await batch.commit();
    }

    // AUD-2A & AUD-3A: Release _employee_id_locks and _identity_locks strictly AFTER primary docs are deleted,
    // verifying lock ownership so another active employee's lock can never be removed.
    const lockIdCandidates = new Set([
        ...idList,
        ...idList.map(id => id.toUpperCase()),
        ...(empData.submissionId ? [String(empData.submissionId).trim()] : [])
    ].filter(isSafeDeleteId));
    const locksToDelete = new Map();
    for (const lockId of lockIdCandidates) {
        const lockRef = db.collection('_employee_id_locks').doc(lockId);
        const lockSnap = await lockRef.get();
        if (lockSnap.exists) {
            const ownerSubId = String(lockSnap.data()?.submissionId || '').trim();
            if (ownerSubId && lockIdCandidates.has(ownerSubId)) {
                locksToDelete.set(lockRef.path, lockRef);
            }
        }
    }
    for (const id of idList) {
        const [bySub, byEmp, idLocksBySub] = await Promise.all([
            db.collection('_employee_id_locks').where('submissionId', '==', id).get(),
            db.collection('_employee_id_locks').where('employeeId', '==', id).get(),
            db.collection('_identity_locks').where('submissionId', '==', id).get()
        ]);
        bySub.docs.forEach(d => locksToDelete.set(d.ref.path, d.ref));
        byEmp.docs.forEach(d => {
            const ownerSubId = String(d.data()?.submissionId || '').trim();
            if (ownerSubId && lockIdCandidates.has(ownerSubId)) locksToDelete.set(d.ref.path, d.ref);
        });
        idLocksBySub.docs.forEach(d => locksToDelete.set(d.ref.path, d.ref));
    }
    const lockRefs = Array.from(locksToDelete.values());
    for (let i = 0; i < lockRefs.length; i += 450) {
        const batch = db.batch();
        lockRefs.slice(i, i + 450).forEach(ref => batch.delete(ref));
        await batch.commit();
        totalDeleted += Math.min(450, lockRefs.length - i);
    }

    // 3. Storage & Drive Deletion strictly AFTER Firestore deletion succeeds
    if (deep !== false) {
        try {
            const bucket = admin.storage().bucket();
            const storageFolders = new Set();
            idList.forEach(id => {
                storageFolders.add(`employees/${id}/`);
                storageFolders.add(`onboarding/${id}/`);
                storageFolders.add(`draft_submissions/${id}/`);
            });

            await Promise.all(Array.from(storageFolders).map(prefix =>
                bucket.deleteFiles({ prefix, force: true }).catch(err => console.warn(`Storage delete failed for ${prefix}:`, err.message))
            ));
        } catch (storageErr) {
            console.warn(`[permanentDeleteEmployeeServer] Storage deletion non-fatal error:`, storageErr.message);
        }

        // Drive deletion via fallback if configured
        if (APPS_SCRIPT_FALLBACK_URL && APPS_SCRIPT_SERVER_SECRET) {
            try {
                await fetch(APPS_SCRIPT_FALLBACK_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain' },
                    body: JSON.stringify({
                        action: 'permanent_delete_employee',
                        employeeName: resolvedName,
                        uniqueId: employeeId,
                        token: APPS_SCRIPT_SERVER_SECRET
                    }),
                    signal: AbortSignal.timeout(15000)
                }).catch(() => { });
            } catch (driveErr) {
                console.warn(`[permanentDeleteEmployeeServer] Drive delete non-fatal error:`, driveErr.message);
            }
        }
    }

    // 3b. Delete linked employee Auth user(s) if not an active staff account
    const authUidsToDelete = Array.from(new Set(
        [empData.linkedUid, empData.uid, empData.googleUid, subData.linkedUid, subData.uid, subData.googleUid]
            .filter(u => u && typeof u === 'string' && u !== 'none' && u.length > 5)
    ));
    for (const authUid of authUidsToDelete) {
        try {
            const [staffCheck, userCheck] = await Promise.all([
                db.collection('staff_accounts').doc(authUid).get(),
                db.collection('users').doc(authUid).get()
            ]);
            if (!staffCheck.exists && !userCheck.exists) {
                await admin.auth().deleteUser(authUid);
            }
        } catch (authDelErr) {
            // Non-fatal if user already deleted or doesn't exist
        }
    }

    // 4. Server Audit Log
    await db.collection('audit_logs').add({
        action: 'PERMANENT_DELETE',
        actionType: 'DELETE',
        category: 'EMPLOYEES',
        targetModule: 'EMPLOYEES',
        targetId: employeeId,
        targetName: resolvedName,
        actorId: uid,
        actorEmail: authz.email || token.email || 'Admin',
        actorName: authz.name || token.name || token.email || 'Admin',
        details: `Permanently deleted employee ${resolvedName} (${employeeId}) and ${totalDeleted} associated record(s).`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        employeeId,
        resolvedName,
        deletedRecordsCount: totalDeleted
    };
});

/**
 * Synchronizes restored staff site links between staff_accounts.sitesManaged and settings/sites.
 */
async function syncRestoredStaffSitesServer(db, staffId, savedSiteIds, shouldRestoreLinks) {
    const targetIds = new Set((Array.isArray(savedSiteIds) ? savedSiteIds : []).filter(Boolean));
    const sitesRef = db.collection('settings').doc('sites');
    const sitesSnap = await sitesRef.get();
    if (!sitesSnap.exists) {
        return shouldRestoreLinks ? Array.from(targetIds) : [];
    }

    const currentSites = Array.isArray(sitesSnap.data().sites) ? sitesSnap.data().sites : [];
    let modified = false;
    const validSiteIds = [];

    const updatedSites = currentSites.map((s) => {
        if (!s || !s.id) return s;
        let supervisorIds = Array.isArray(s.supervisorIds)
            ? s.supervisorIds.filter(Boolean)
            : (s.supervisorId ? [s.supervisorId] : []);
        let supervisorId = s.supervisorId || '';

        if (shouldRestoreLinks && targetIds.has(s.id)) {
            validSiteIds.push(s.id);
            if (!supervisorIds.includes(staffId)) {
                supervisorIds = [...supervisorIds, staffId];
                modified = true;
            }
            if (!supervisorId) {
                supervisorId = staffId;
                modified = true;
            }
            return { ...s, supervisorId, supervisorIds };
        }

        if (!shouldRestoreLinks && (supervisorId === staffId || supervisorIds.includes(staffId))) {
            supervisorIds = supervisorIds.filter((id) => id !== staffId);
            if (supervisorId === staffId) {
                supervisorId = supervisorIds[0] || '';
            }
            modified = true;
            return { ...s, supervisorId, supervisorIds };
        }

        return s;
    });

    if (modified) {
        await sitesRef.update({ sites: updatedSites });
    }
    return shouldRestoreLinks ? validSiteIds : [];
}

/**
 * 1b. archiveToRecycleBinServer (CRIT-02)
 * Server-authoritative Recycle Bin archival: reads live Firestore documents so clients cannot forge payloads.
 */
exports.archiveToRecycleBinServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to archive records.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, token, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { itemType, originalId, name, siteId: reqSiteId, metadata: reqMetadata } = request.data || {};
    const normalizedType = String(itemType || '').trim().toUpperCase();
    const cleanOriginalId = String(originalId || '').trim();
    const ALLOWED_TYPES = new Set(['SITE', 'STAFF', 'EMPLOYEE', 'SUBMISSION', 'INVITE', 'ROLE', 'VACANCY', 'DESIGNATION']);

    if (!ALLOWED_TYPES.has(normalizedType)) {
        throw new functions.https.HttpsError('invalid-argument', `Unsupported itemType: "${itemType}".`);
    }
    if (!cleanOriginalId || cleanOriginalId.length > 200) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid originalId.');
    }
    if (normalizedType !== 'DESIGNATION' && (cleanOriginalId.includes('/') || cleanOriginalId.includes('..'))) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid originalId path characters.');
    }

    // Per-type permission checks
    if (['STAFF', 'ROLE'].includes(normalizedType) && !isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', `Only SuperAdmin can archive ${normalizedType} records.`);
    }
    if (normalizedType === 'DESIGNATION' && !isSuperAdmin && !permissions.includes('MANAGE_SYSTEM')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission MANAGE_SYSTEM to archive designations.');
    }
    if (normalizedType === 'SITE' && !isSuperAdmin && !permissions.includes('SITES_DELETE')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SITES_DELETE to archive sites.');
    }
    if (normalizedType === 'VACANCY' && !isSuperAdmin && !permissions.includes('VACANCIES_MANAGE')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission VACANCIES_MANAGE to archive vacancies.');
    }
    if (normalizedType === 'INVITE' && !isSuperAdmin && !permissions.includes('INVITES_DELETE') && !permissions.includes('INVITES_MANAGE')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to archive referral invites.');
    }
    if (normalizedType === 'SUBMISSION' && !isSuperAdmin && !permissions.includes('DELETE_SUBMISSION')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission DELETE_SUBMISSION to archive submissions.');
    }
    if (normalizedType === 'EMPLOYEE' && !isSuperAdmin && !permissions.includes('DELETE_EMPLOYEE')) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission DELETE_EMPLOYEE to archive employees.');
    }

    const assertSiteScope = (resolvedSiteId, globalPerms) => {
        if (isSuperAdmin) return;
        const hasGlobal = globalPerms.some(p => permissions.includes(p));
        if (!hasGlobal && (!resolvedSiteId || !authz.sitesManaged.includes(resolvedSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority to archive ${normalizedType} records for site "${resolvedSiteId || 'Unassigned'}".`);
        }
    };

    let originalCollection = '';
    let authoritativeData = null;
    let resolvedSiteId = '';
    let archiveName = String(name || '').trim().slice(0, 200) || cleanOriginalId;
    let metadata = {};

    switch (normalizedType) {
        case 'SITE': {
            originalCollection = 'settings/sites';
            assertSiteScope(cleanOriginalId, ['MANAGE_ALL_SITES', 'EMPLOYEES_VIEW_SCOPE_ALL']);
            const sitesSnap = await db.collection('settings').doc('sites').get();
            const sitesList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
            const siteDoc = sitesList.find(s => s && s.id === cleanOriginalId);
            if (!siteDoc) {
                throw new functions.https.HttpsError('not-found', `Site "${cleanOriginalId}" not found.`);
            }
            authoritativeData = siteDoc;
            resolvedSiteId = cleanOriginalId;
            archiveName = siteDoc.name || archiveName;
            const vacSnap = await db.collection('vacancies').where('siteId', '==', cleanOriginalId).get();
            if (!vacSnap.empty) {
                // F-04: Cap full vacancy snapshots at 100 docs to stay below Firestore's 1 MiB limit
                const linkedVacancyIds = vacSnap.docs.map(d => d.id);
                const linkedVacancies = vacSnap.docs.length <= 100
                    ? vacSnap.docs.map(d => ({ id: d.id, ...d.data() }))
                    : vacSnap.docs.slice(0, 100).map(d => ({ id: d.id, status: d.data()?.status || 'Open' }));
                metadata = {
                    linkedVacancies,
                    linkedVacancyIds: linkedVacancyIds.slice(0, 500),
                    linkedVacancyCount: vacSnap.docs.length
                };
            }
            break;
        }
        case 'DESIGNATION': {
            originalCollection = 'settings/portal_config';
            const [pcSnap, sitesSnap] = await Promise.all([
                db.collection('settings').doc('portal_config').get(),
                db.collection('settings').doc('sites').get()
            ]);
            const designations = pcSnap.exists ? (pcSnap.data().designations || []) : [];
            if (!designations.includes(cleanOriginalId)) {
                throw new functions.https.HttpsError('not-found', `Designation "${cleanOriginalId}" not found.`);
            }
            const sitesList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
            const affectedSiteIds = sitesList
                .filter(s => s && Array.isArray(s.allowedDesignations) && s.allowedDesignations.includes(cleanOriginalId))
                .map(s => s.id)
                .filter(Boolean);
            authoritativeData = { name: cleanOriginalId, allowedSiteIds: affectedSiteIds };
            archiveName = cleanOriginalId;
            metadata = { allowedSiteIds: affectedSiteIds, siteCount: affectedSiteIds.length };
            break;
        }
        case 'VACANCY': {
            originalCollection = 'vacancies';
            const snap = await db.collection('vacancies').doc(cleanOriginalId).get();
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Vacancy "${cleanOriginalId}" not found.`);
            }
            const vacData = snap.data() || {};
            resolvedSiteId = vacData.siteId || '';
            assertSiteScope(resolvedSiteId, ['MANAGE_ALL_SITES', 'EMPLOYEES_VIEW_SCOPE_ALL']);
            authoritativeData = { id: snap.id, ...vacData };
            archiveName = archiveName || `${vacData.title || 'Vacancy'} (${vacData.siteName || 'Site'})`;
            metadata = { siteId: resolvedSiteId, siteName: vacData.siteName || '' };
            break;
        }
        case 'INVITE': {
            originalCollection = 'referral_invites';
            const snap = await db.collection('referral_invites').doc(cleanOriginalId).get();
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Invite "${cleanOriginalId}" not found.`);
            }
            const invData = snap.data() || {};
            resolvedSiteId = invData.siteId || '';
            assertSiteScope(resolvedSiteId, ['INVITES_VIEW_SCOPE_ALL', 'EMPLOYEES_VIEW_SCOPE_ALL']);
            authoritativeData = { id: snap.id, ...invData };
            archiveName = invData.name || invData.title || archiveName;
            metadata = { siteId: resolvedSiteId };
            break;
        }
        case 'SUBMISSION': {
            originalCollection = 'onboarding_submissions';
            const snap = await db.collection('onboarding_submissions').doc(cleanOriginalId).get();
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Submission "${cleanOriginalId}" not found.`);
            }
            const subData = snap.data() || {};
            resolvedSiteId = subData.siteId || subData.currentSiteId || (subData.formData && subData.formData.siteId) || '';
            assertSiteScope(resolvedSiteId, ['SUBMISSIONS_VIEW_SCOPE_ALL', 'EMPLOYEES_VIEW_SCOPE_ALL']);
            authoritativeData = { id: snap.id, ...subData };
            archiveName = subData.applicantName || archiveName;
            metadata = {
                employeeId: subData.employeeId || cleanOriginalId,
                siteId: resolvedSiteId,
                siteName: subData.siteName || ''
            };
            break;
        }
        case 'EMPLOYEE': {
            originalCollection = 'employees';
            const snap = await db.collection('employees').doc(cleanOriginalId).get();
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Employee "${cleanOriginalId}" not found.`);
            }
            const empData = snap.data() || {};
            resolvedSiteId = empData.currentSiteId || empData.siteId || '';
            assertSiteScope(resolvedSiteId, ['EMPLOYEES_VIEW_SCOPE_ALL']);
            authoritativeData = { id: snap.id, ...empData };
            archiveName = empData.applicantName || empData.name || archiveName;
            metadata = {
                employeeId: empData.employeeId || cleanOriginalId,
                siteId: resolvedSiteId,
                siteName: empData.siteName || ''
            };
            break;
        }
        case 'STAFF': {
            originalCollection = 'staff_accounts';
            const [snap, sitesSnap] = await Promise.all([
                db.collection('staff_accounts').doc(cleanOriginalId).get(),
                db.collection('settings').doc('sites').get()
            ]);
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Staff account "${cleanOriginalId}" not found.`);
            }
            const staffData = snap.data() || {};
            const sitesList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
            const linkedSites = Array.from(new Set([
                ...sitesList
                    .filter(s => s && (s.supervisorId === cleanOriginalId || (Array.isArray(s.supervisorIds) && s.supervisorIds.includes(cleanOriginalId))))
                    .map(s => s.id),
                ...(Array.isArray(staffData.sitesManaged) ? staffData.sitesManaged : [])
            ])).filter(Boolean);
            authoritativeData = { id: snap.id, ...staffData };
            archiveName = staffData.name || archiveName;
            const empCount = Number(reqMetadata?.linkedEmployeesCount);
            metadata = {
                linkedSites,
                linkedEmployeesCount: Number.isFinite(empCount) && empCount >= 0 ? empCount : 0
            };
            break;
        }
        case 'ROLE': {
            originalCollection = 'roles';
            const snap = await db.collection('roles').doc(cleanOriginalId).get();
            if (!snap.exists) {
                throw new functions.https.HttpsError('not-found', `Role "${cleanOriginalId}" not found.`);
            }
            const roleData = snap.data() || {};
            authoritativeData = { id: snap.id, ...roleData };
            archiveName = roleData.name || archiveName;
            break;
        }
    }

    const now = new Date();
    const expires = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const binRef = db.collection('recycle_bin').doc();
    const binDoc = {
        itemType: normalizedType,
        name: archiveName,
        originalId: cleanOriginalId,
        originalCollection,
        data: authoritativeData,
        deletedAt: now.toISOString(),
        deletedByUid: request.auth.uid,
        deletedByName: token.name || token.email || (isSuperAdmin ? 'Super Admin' : 'Admin'),
        expiresAt: expires.toISOString(),
        ...(resolvedSiteId ? { siteId: resolvedSiteId } : (reqSiteId && isSuperAdmin ? { siteId: String(reqSiteId) } : {})),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {})
    };

    await binRef.set(binDoc);
    return { success: true, id: binRef.id };
});

/**
 * F-03: Roll back a newly-created Recycle Bin archive if the subsequent delete/cleanup fails.
 * Restricted to the archiver (matching per-type archive permission) or SuperAdmin.
 */
exports.rollbackRecycleBinArchiveServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to roll back archives.');
    }
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    const { recycleBinItemId } = request.data || {};
    if (!recycleBinItemId || typeof recycleBinItemId !== 'string' || recycleBinItemId.includes('/') || recycleBinItemId.includes('..')) {
        throw new functions.https.HttpsError('invalid-argument', 'Valid recycleBinItemId is required.');
    }
    const binRef = db.collection('recycle_bin').doc(recycleBinItemId);
    const binSnap = await binRef.get();
    if (!binSnap.exists) return { success: true, alreadyRemoved: true };
    const binData = binSnap.data() || {};
    const normalizedType = String(binData.itemType || '').toUpperCase();
    const perms = authz.permissions;
    const isOwner = binData.deletedByUid === request.auth.uid;
    if (!authz.isSuperAdmin && !isOwner) {
        throw new functions.https.HttpsError('permission-denied', 'Only the archiver or SuperAdmin can roll back this archive.');
    }
    if (!authz.isSuperAdmin) {
        const permOk =
            (normalizedType === 'VACANCY' && perms.includes('VACANCIES_MANAGE')) ||
            (normalizedType === 'DESIGNATION' && perms.includes('MANAGE_SYSTEM')) ||
            (normalizedType === 'SITE' && perms.includes('SITES_DELETE')) ||
            (normalizedType === 'INVITE' && (perms.includes('INVITES_DELETE') || perms.includes('INVITES_MANAGE'))) ||
            (normalizedType === 'SUBMISSION' && perms.includes('DELETE_SUBMISSION')) ||
            (normalizedType === 'EMPLOYEE' && perms.includes('DELETE_EMPLOYEE')) ||
            (normalizedType === 'STAFF' && (perms.includes('MANAGE_STAFF') || perms.includes('STAFF_DELETE') || perms.includes('STAFF_MANAGE')));
        if (!permOk) {
            throw new functions.https.HttpsError('permission-denied', `Missing permission to roll back ${normalizedType} archive.`);
        }
    }
    await binRef.delete();
    return { success: true };
});

/**
 * F-11: Public, rate-limited referral invite lookup for /join (returns only non-PII fields needed by the form).
 */
exports.getPublicReferralInviteServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    const { refId } = request.data || {};
    if (!refId || typeof refId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'refId is required.');
    }
    const cleanRefId = refId.trim();
    if (!cleanRefId || cleanRefId.includes('/') || cleanRefId.includes('..') || cleanRefId.length > 150) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid referral invite ID.');
    }
    const db = admin.firestore();
    const rl = await checkDistributedRateLimit(db, `invite_get_${resolveClientIp(request)}`, 30, 60 * 1000);
    if (!rl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many requests. Please wait a minute and try again.');
    }
    const snap = await db.collection('referral_invites').doc(cleanRefId).get();
    if (!snap.exists) {
        return { invite: null };
    }
    const d = snap.data() || {};
    const isReusable = d.isReusable !== undefined ? Boolean(d.isReusable) : true;
    const joined = Number(d.joined || 0);
    const isExpired = Boolean(d.expiresAt && new Date(d.expiresAt).getTime() < Date.now());
    const isUsed = !isReusable && joined >= 1;
    const isUsable = d.status === 'Active' && !isExpired && !isUsed;
    // P7-8-B5: Never expose PII/prefill metadata for revoked, expired, or consumed single-use invites
    if (!isUsable) {
        return {
            invite: {
                id: snap.id,
                status: d.status || null,
                expiresAt: d.expiresAt || null,
                isReusable,
                joined
            }
        };
    }
    return {
        invite: {
            id: snap.id,
            status: d.status || null,
            expiresAt: d.expiresAt || null,
            isReusable,
            joined,
            siteId: d.siteId || '',
            siteName: d.siteName || '',
            designation: d.designation || '',
            prefillFields: (d.prefillFields && typeof d.prefillFields === 'object') ? d.prefillFields : {},
            lockPrefilledFields: Boolean(d.lockPrefilledFields),
            lockedPhoneNumber: d.lockedPhoneNumber || null,
            phoneNumberLock: Boolean(d.phoneNumberLock),
            createdByName: d.createdByName || ''
        }
    };
});

/**
 * 2. restoreRecycleBinServer
 * Server-enforced restoration of items from Recycle Bin with validation and sanitization.
 */
exports.restoreRecycleBinServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to restore records.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, token, { includeSupervisorSites: true });
    // #494: Explicitly require active staff status
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { recycleBinItemId, restoreSiteLinks = true } = request.data || {};
    if (!recycleBinItemId || typeof recycleBinItemId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'recycleBinItemId is required.');
    }

    // Authorization: SuperAdmin or EMPLOYEES_TAB_RECYCLE_BIN / DELETE_EMPLOYEE / EMPLOYEES_ACTION_RESTORE
    const hasRestorePerm = isSuperAdmin ||
        permissions.includes('EMPLOYEES_TAB_RECYCLE_BIN') ||
        permissions.includes('DELETE_EMPLOYEE') ||
        permissions.includes('EMPLOYEES_ACTION_RESTORE');

    if (!hasRestorePerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to restore items from Recycle Bin.');
    }

    const binSnap = await db.collection('recycle_bin').doc(recycleBinItemId).get();
    if (!binSnap.exists) {
        throw new functions.https.HttpsError('not-found', 'Record not found in Recycle Bin or already restored.');
    }

    const binItem = binSnap.data() || {};
    const { itemType, originalId, data, metadata } = binItem;
    const normalizedType = String(itemType || '').toUpperCase();
    const cleanOriginalId = String(originalId || '').trim();
    if (!cleanOriginalId || (normalizedType !== 'DESIGNATION' && (cleanOriginalId.includes('/') || cleanOriginalId.includes('..')))) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid recycle bin target identifier.');
    }

    // SEC-07: Restoring STAFF or ROLE documents is strictly SuperAdmin only
    if (['STAFF', 'ROLE', 'USER', 'WORKFLOW'].includes(normalizedType) && !isSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Only SuperAdmin can restore Staff accounts or Roles.');
    }
    if (normalizedType === 'SITE' && !isSuperAdmin && !permissions.includes('SITES_MANAGE') && !permissions.includes('MANAGE_SITES')) {
        throw new functions.https.HttpsError('permission-denied', 'Only authorized staff can restore Sites.');
    }
    if (normalizedType === 'DESIGNATION' && !isSuperAdmin && !permissions.includes('MANAGE_SYSTEM')) {
        throw new functions.https.HttpsError('permission-denied', 'Only authorized staff can restore Designations.');
    }
    if (normalizedType === 'VACANCY' && !isSuperAdmin && !permissions.includes('VACANCIES_MANAGE')) {
        throw new functions.https.HttpsError('permission-denied', 'Only authorized staff can restore Vacancies.');
    }
    if (normalizedType === 'INVITE' && !isSuperAdmin && !permissions.includes('INVITES_REACTIVATE') && !permissions.includes('INVITES_MANAGE')) {
        throw new functions.https.HttpsError('permission-denied', 'Only authorized staff can restore Referral Invites.');
    }

    // Site-scoping authorization for non-SuperAdmins across EMPLOYEE, SUBMISSION, SITE, VACANCY, and INVITE (#494: per-type global scope)
    const validatedItemSiteId = normalizedType === 'SITE'
        ? (originalId || data?.id || binItem.siteId || '')
        : (data?.currentSiteId || data?.siteId || metadata?.siteId || binItem.siteId || '');
    if (!isSuperAdmin && ['EMPLOYEE', 'SUBMISSION', 'SITE', 'VACANCY', 'INVITE'].includes(normalizedType)) {
        const hasGlobalScope =
            (normalizedType === 'EMPLOYEE' && permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL')) ||
            (normalizedType === 'SUBMISSION' && permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL')) ||
            (normalizedType === 'SITE' && permissions.includes('MANAGE_ALL_SITES')) ||
            (normalizedType === 'VACANCY' && (permissions.includes('MANAGE_ALL_SITES') || permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL'))) ||
            (normalizedType === 'INVITE' && permissions.includes('INVITES_VIEW_SCOPE_ALL'));

        if (!hasGlobalScope) {
            if (!validatedItemSiteId || !authz.sitesManaged.includes(validatedItemSiteId)) {
                throw new functions.https.HttpsError('permission-denied', `You do not have management authority to restore ${normalizedType} records for site "${validatedItemSiteId || 'Unassigned'}".`);
            }
        }
    }

    const nowIso = new Date().toISOString();

    // Phase 5 (#5): Atomically claim restore lock on binSnap to prevent concurrent double-restore races
    await db.runTransaction(async (tx) => {
        const freshBin = await tx.get(binSnap.ref);
        if (!freshBin.exists) {
            throw new functions.https.HttpsError('not-found', 'Recycle bin item was already restored or deleted.');
        }
        const binData = freshBin.data() || {};
        const lockAgeMs = binData._restoringAt ? (Date.now() - Date.parse(binData._restoringAt)) : Infinity;
        if (binData._restoring === true && Number.isFinite(lockAgeMs) && lockAgeMs < 300000) {
            throw new functions.https.HttpsError('already-exists', 'This item is already being restored. Please wait.');
        }
        tx.update(binSnap.ref, { _restoring: true, _restoringAt: nowIso });
    });

    // C-02 & CRIT-02: Strip auth, role, privilege, site-assignment, profile-approval, and internal lock fields
    const SENSITIVE_RESTORE_KEYS = new Set([
        'passwordHash', 'mockPassword', 'isDefaultPassword', 'authProvider',
        'uid', 'linkedUid', 'googleUid', 'linkedGoogleEmail',
        'roleId', 'roles', 'isSuperAdmin', 'permissionOverrides', 'permissions',
        'sitesManaged', 'assignedSiteIds', 'currentSiteId',
        'profileStatus', 'needsProfileCompletion', 'profileCompletionStatus',
        'isBlocked', 'isDisabled', 'claimsUpdatedAt',
        '_restoring', '_restoringAt', 'deletedAt', 'deletedBy', 'isDeleted'
    ]);
    const sanitizeRestoredData = (raw, extraBlocked = []) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
        const blocked = new Set([...SENSITIVE_RESTORE_KEYS, ...extraBlocked]);
        return Object.fromEntries(
            Object.entries(raw).filter(([k]) => !blocked.has(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype')
        );
    };

    try {
        switch (String(itemType || '').toUpperCase()) {
        case 'SITE': {
            const sitesRef = db.collection('settings').doc('sites');
            await db.runTransaction(async (tx) => {
                const sitesSnap = await tx.get(sitesRef);
                const existingSites = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
                // #494: Refuse overwriting an already-active site with the same ID
                if (existingSites.some(s => s && s.id === cleanOriginalId)) {
                    throw new functions.https.HttpsError('already-exists', `An active site with ID "${cleanOriginalId}" already exists.`);
                }
                const restoredSite = {
                    ...sanitizeRestoredData(data, isSuperAdmin ? [] : ['supervisorId', 'supervisorIds']),
                    id: cleanOriginalId,
                    isActive: true,
                    restoredAt: nowIso
                };
                tx.set(sitesRef, { sites: [...existingSites, restoredSite] }, { merge: true });
            });
            invalidateServerCache('doc:settings/sites');

            // Restore linked vacancies if present (CRIT-02: non-SuperAdmins only flip isDeleted/status on existing docs instead of replacing data)
            if (metadata && Array.isArray(metadata.linkedVacancies)) {
                for (const vac of metadata.linkedVacancies) {
                    if (vac && vac.id && /^[a-zA-Z0-9_-]{3,128}$/.test(String(vac.id))) {
                        const vacRef = db.collection('vacancies').doc(vac.id);
                        if (isSuperAdmin) {
                            await vacRef.set({
                                ...sanitizeRestoredData(vac),
                                status: (vac.status === 'Closed' ? 'Closed' : 'Open'),
                                isDeleted: false,
                                restoredAt: nowIso
                            }, { merge: true }).catch(() => { });
                        } else {
                            await vacRef.update({
                                isDeleted: false,
                                restoredAt: nowIso
                            }).catch(() => { });
                        }
                    }
                }
            }
            break;
        }

        case 'STAFF': {
            const shouldRestoreSites = restoreSiteLinks !== false;
            const savedSiteIds = Array.from(new Set([
                ...(Array.isArray(metadata?.linkedSites) ? metadata.linkedSites : []),
                ...(Array.isArray(data?.sitesManaged) ? data.sitesManaged : [])
            ])).filter(Boolean);
            const finalSiteIds = await syncRestoredStaffSitesServer(db, originalId, savedSiteIds, shouldRestoreSites);

            const staffRef = db.collection('staff_accounts').doc(originalId);
            const safeStaffData = (data && typeof data === 'object' && !Array.isArray(data))
                ? Object.fromEntries(Object.entries(data).filter(([k]) => !['isSuperAdmin', '_restoring', '_restoringAt', 'deletedAt', 'isDeleted', '__proto__', 'constructor', 'prototype'].includes(k)))
                : {};
            await staffRef.set({
                ...safeStaffData,
                id: originalId,
                sitesManaged: finalSiteIds,
                isDisabled: false,
                isActive: true,
                status: 'Active',
                restoredAt: nowIso
            }, { merge: true });
            await computeAndApplyUserClaims(originalId).catch(() => { });
            await admin.auth().updateUser(originalId, { disabled: false }).catch(() => { });
            break;
        }

        case 'EMPLOYEE': {
            // CRIT-02: Read live employee doc first; never trust client-archived lifecycle, site-assignment, or profile-approval flags
            const empRef = db.collection('employees').doc(originalId);
            const liveEmpSnap = await empRef.get();
            const liveEmp = liveEmpSnap.exists ? (liveEmpSnap.data() || {}) : null;
            const wasRelieved = liveEmp
                ? !!(liveEmp.isRelieved === true || liveEmp.status === 'Relieved' || liveEmp.relievingDate)
                : false;
            const protectedEmpKeys = isSuperAdmin
                ? ['status', 'isActive', 'isRelieved']
                : ['status', 'isActive', 'isRelieved', 'relievingDate', 'relievingReason', 'assignedSiteIds', 'currentSiteId', 'siteId', 'profileStatus', 'needsProfileCompletion', 'profileCompletionStatus', 'pendingProfileFields', 'pendingProfileNote'];
            await empRef.set({
                ...sanitizeRestoredData(data, protectedEmpKeys),
                id: originalId,
                ...(!liveEmp && validatedItemSiteId ? { siteId: validatedItemSiteId, currentSiteId: validatedItemSiteId } : {}),
                isActive: !wasRelieved,
                status: wasRelieved ? 'Relieved' : 'Active',
                isRelieved: wasRelieved,
                isDeleted: false,
                deletedAt: null,
                restoredAt: nowIso
            }, { merge: true });

            // Also re-activate onboarding_submissions if present (Phase 5 #5: validate subDocId from live doc first)
            const subDocId = String((liveEmp && (liveEmp.submissionId || liveEmp.portalId)) || data?.submissionId || data?.portalId || originalId || '').trim();
            if (/^[a-zA-Z0-9_-]{3,128}$/.test(subDocId)) {
                const subRef = db.collection('onboarding_submissions').doc(subDocId);
                const subSnap = await subRef.get();
                if (subSnap.exists) {
                    await subRef.update({
                        isActive: !wasRelieved,
                        isRelieved: wasRelieved,
                        isDeleted: false,
                        deletedAt: null,
                        restoredAt: nowIso
                    }).catch(() => { });
                }
            }

            // Phase 5 (#5): Never blindly re-enable a staff/admin UID when restoring an employee (read authoritative live doc)
            const empAuthUid = String((liveEmp && (liveEmp.uid || liveEmp.linkedUid)) || originalId || '').trim();
            if (!wasRelieved && /^[a-zA-Z0-9_-]{6,128}$/.test(empAuthUid) && empAuthUid.toLowerCase() !== 'none') {
                const [stChk, usChk] = await Promise.all([
                    db.collection('staff_accounts').doc(empAuthUid).get(),
                    db.collection('users').doc(empAuthUid).get()
                ]);
                if (!stChk.exists && !usChk.exists) {
                    await admin.auth().updateUser(empAuthUid, { disabled: false }).catch(() => { });
                }
            }
            break;
        }

        case 'SUBMISSION': {
            const subRef = db.collection('onboarding_submissions').doc(originalId);
            const liveSubSnap = await subRef.get();
            const liveSub = liveSubSnap.exists ? (liveSubSnap.data() || {}) : null;
            const protectedSubKeys = isSuperAdmin
                ? ['status']
                : ['status', 'siteId', 'currentSiteId', 'assignedSiteIds', 'profileStatus', 'needsProfileCompletion', 'profileCompletionStatus', 'pendingProfileFields', 'pendingProfileNote', 'employeeId'];
            const restoredStatus = (liveSub && liveSub.status && liveSub.status !== 'Archived')
                ? liveSub.status
                : ((data && data.status === 'Archived') ? 'Pending Review' : (isSuperAdmin ? (data?.status || 'Pending Review') : 'Pending Review'));
            await subRef.set({
                ...sanitizeRestoredData(data, protectedSubKeys),
                id: originalId,
                ...(!liveSub && validatedItemSiteId ? { siteId: validatedItemSiteId } : {}),
                status: restoredStatus,
                isDeleted: false,
                deletedAt: null,
                restoredAt: nowIso
            }, { merge: true });
            break;
        }

        case 'ROLE': {
            await db.collection('roles').doc(originalId).set({
                ...(data || {}),
                id: originalId,
                restoredAt: nowIso
            }, { merge: true });
            break;
        }

        case 'INVITE': {
            await db.collection('referral_invites').doc(originalId).set({
                ...sanitizeRestoredData(data),
                id: originalId,
                status: 'Active',
                isDeleted: false,
                deletedAt: null,
                restoredAt: nowIso
            }, { merge: true });
            break;
        }

        case 'VACANCY': {
            await db.collection('vacancies').doc(originalId).set({
                ...sanitizeRestoredData(data),
                id: originalId,
                status: (data && data.status === 'Closed') ? 'Closed' : (data?.status || 'Open'),
                isDeleted: false,
                restoredAt: nowIso
            }, { merge: true });
            break;
        }

        case 'DESIGNATION': {
            const portalConfigRef = db.collection('settings').doc('portal_config');
            const pcSnap = await portalConfigRef.get();
            const designations = pcSnap.exists ? (pcSnap.data().designations || []) : [];
            const desName = data?.name || originalId;
            if (!designations.includes(desName)) {
                designations.push(desName);
                await portalConfigRef.update({ designations });
                invalidateServerCache('doc:settings/portal_config');
            }
            break;
        }

            default: {
                throw new functions.https.HttpsError('invalid-argument', `Unknown itemType: "${itemType}".`);
            }
        }
    } catch (restoreErr) {
        await binSnap.ref.update({ _restoring: false }).catch(() => { });
        throw restoreErr;
    }

    // Delete item from Recycle Bin
    await binSnap.ref.delete();

    // Server Audit Log
    await db.collection('audit_logs').add({
        action: 'RESTORE',
        actionType: 'STATUS_CHANGE',
        category: 'RECYCLE_BIN',
        targetModule: 'RECYCLE_BIN',
        targetId: originalId,
        itemType,
        actorId: request.auth.uid,
        actorEmail: token.email || 'Admin',
        actorName: authz.name || token.name || token.email || 'Admin',
        details: `Restored ${itemType} "${originalId}" from Recycle Bin.`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        itemType,
        originalId,
        message: `Successfully restored ${itemType} "${originalId}".`
    };
});

/**
 * Server-scoped active guard headcounts per site for AdminStaffProfilePage (avoids client
 * getCountFromServer static rule-planner rejections and stale JWT sitesManaged claims).
 */
exports.getSiteHeadcountsServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to view site headcounts.');
    }
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, request.auth.token || {}, { includeSupervisorSites: true });
    if (!authz.isSuperAdmin && !authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Active staff access required.');
    }

    const rawSiteIds = Array.isArray(request.data?.siteIds) ? request.data.siteIds : [];
    const cleanIds = Array.from(new Set(rawSiteIds.filter(id => typeof id === 'string' && id.trim().length > 0).map(id => id.trim()))).slice(0, 50);
    if (cleanIds.length === 0) {
        return { counts: {} };
    }

    const hasGlobalScope = authz.isSuperAdmin
        || authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL')
        || authz.permissions.includes('MANAGE_ALL_SITES');
    const managedSet = new Set(authz.sitesManaged || []);
    const allowedIds = hasGlobalScope ? cleanIds : cleanIds.filter(id => managedSet.has(id));

    const counts = {};
    await Promise.all(allowedIds.map(async (siteId) => {
        const snap = await db.collection('employees')
            .where('isActive', '==', true)
            .where('currentSiteId', '==', siteId)
            .count()
            .get();
        counts[siteId] = Number(snap.data().count || 0);
    }));

    return { counts };
});

async function notifyWorkflowApproversServer(moduleId, siteId, message, link, type = 'info') {
    const db = admin.firestore();
    try {
        const wfSnap = await db.collection('settings').doc('workflows').get();
        const configs = wfSnap.exists ? (wfSnap.data()?.configs || wfSnap.data()?.workflows || []) : [];
        const cfg = Array.isArray(configs) ? configs.find(c => c && c.moduleId === moduleId) : null;
        const level1 = cfg && Array.isArray(cfg.levels) ? cfg.levels.find(l => l.level === 1) : null;
        const targetRoleId = level1?.roleId || '';

        const targetUids = new Set();
        if (targetRoleId) {
            const staffSnap = await db.collection('staff_accounts').where('roleId', '==', targetRoleId).get();
            staffSnap.forEach(d => {
                const s = d.data() || {};
                if (s.isDisabled) return;
                const managed = Array.isArray(s.sitesManaged) ? s.sitesManaged : [];
                if (!siteId || managed.length === 0 || managed.includes(siteId)) {
                    targetUids.add(d.id);
                }
            });
        }
        const batch = db.batch();
        const targets = targetUids.size > 0
            ? Array.from(targetUids)
            : (targetRoleId ? [`ROLE:${targetRoleId}`] : ['all_admins']);
        targets.forEach(targetUserId => {
            const ref = db.collection('notifications').doc();
            batch.set(ref, {
                id: ref.id,
                targetUserId,
                message,
                type,
                link,
                siteId: siteId || '',
                read: false,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                timestamp: new Date().toISOString()
            });
        });
        await batch.commit();
    } catch (err) {
        console.warn(`[notifyWorkflowApproversServer] Failed for ${moduleId}:`, err.message);
    }
}

exports.onComplaintCreated = onDocumentCreated('complaints/{complaintId}', async (event) => {
    const data = event.data?.data();
    if (!data) return;
    await notifyWorkflowApproversServer(
        'GRIEVANCES',
        data.siteId || '',
        `New Grievance from ${data.userName || 'Employee'}${data.siteName ? ` (${data.siteName})` : ''}`,
        'ADMIN_PORTAL_GRIEVANCES',
        'warning'
    );
});

exports.onLeaveRequestCreated = onDocumentCreated('leave_requests/{requestId}', async (event) => {
    const data = event.data?.data();
    if (!data) return;
    await notifyWorkflowApproversServer(
        'LEAVES',
        data.siteId || '',
        `New Leave Request from ${data.employeeName || 'Employee'} (${data.leaveType || 'Leave'})`,
        'ADMIN_PORTAL_LEAVE_MANAGEMENT',
        'info'
    );
});

exports.onAccountUpdateCreated = onDocumentCreated('account_updates/{requestId}', async (event) => {
    const data = event.data?.data();
    if (!data) return;
    await notifyWorkflowApproversServer(
        'ACCOUNT_UPDATES',
        data.siteId || '',
        `New Account Update Request from ${data.employeeName || 'Employee'}`,
        'ADMIN_PORTAL_ACCOUNT_UPDATE_MANAGEMENT',
        'info'
    );
});

exports.onResignationCreated = onDocumentCreated('resignations/{requestId}', async (event) => {
    const data = event.data?.data();
    if (!data) return;
    await notifyWorkflowApproversServer(
        'RESIGNATIONS',
        data.siteId || '',
        `New Resignation Request from ${data.employeeName || 'Employee'}`,
        'ADMIN_PORTAL_RESIGNATION_MANAGEMENT',
        'warning'
    );
});

Object.assign(exports, require('./modules/extendedHandlers')({
    functions,
    admin,
    hashPassword,
    invalidateServerCache,
    getCachedServerDoc,
    secureOnCall,
    NON_ADMIN_ROLE_IDS,
    SUPER_ADMIN_ROLE_IDS,
    resolveClientIp,
    checkDistributedRateLimit,
    resolveStaffAuthz,
    assertPortalWritable,
    computeAndApplyUserClaims,
    hasStaffAccessDowngraded,
    resolveEmployeeDocAdmin,
    resolveSubmissionDocAdmin,
    resolveLeaveBalanceKey,
    appendLeaveLedgerEntry
}));
