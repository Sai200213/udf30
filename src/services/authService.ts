import log from "@/src/utils/logger";
import {
    signInWithEmailAndPassword,
    signOut,
    onAuthStateChanged,
    User as FirebaseUser,
    GoogleAuthProvider,
    signInWithPopup,
    signInAnonymously,
    setPersistence,
    browserSessionPersistence,
    browserLocalPersistence,
    sendPasswordResetEmail
} from 'firebase/auth';
import { doc, getDoc, collection, query, where, getDocs, limit } from 'firebase/firestore';
import { auth, db, functions, ensureAuthenticated } from '../firebase/config';
import { httpsCallable } from 'firebase/functions';
import { User, UserType } from '../../types';
import { clearFileSession } from '../utils/fileSessionStore';
import { resolveEffectivePortalType } from '../utils/portalUtils';
import { clearSignedUrlCache } from './storageService';
import { clearPrivateConfigCaches } from './configCache';

/**
 * Stamps admin role, permissions, and sitesManaged into the user's JWT token.
 * Called once after any staff/admin login. After this, Firestore rules
 * read from the token — zero Firestore lookups per rule evaluation.
 */
const stampAdminClaims = async (firebaseUser: FirebaseUser): Promise<{
    isSuperAdmin?: boolean;
    isAdmin?: boolean;
    permissions?: string[];
    sitesManaged?: string[];
} | null> => {
    try {
        const setClaimsFn = httpsCallable<Record<string, never>, {
            success?: boolean;
            isSuperAdmin?: boolean;
            isAdmin?: boolean;
            permissions?: string[];
            sitesManaged?: string[];
        }>(functions, 'setAdminClaims');
        const res = await setClaimsFn({});
        // Force-refresh the token so new claims are available immediately
        await firebaseUser.getIdToken(true);
        log.log('[authService] Admin claims stamped and token refreshed.');
        return res.data || null;
    } catch (err) {
        // Non-blocking — login still succeeds even if claims fail to stamp
        log.warn('[authService] Could not stamp admin claims:', err);
        return null;
    }
};


/**
 * STRICT SCOPE: Search ONLY the 'employees' and 'submissions' collections.
 */
export const getEmployeeProfile = async (firebaseUser: FirebaseUser): Promise<User | null> => {
    try {
        let empData: any = null;
        let empDocId: string | null = null;
        let finalUid = firebaseUser.uid;
        let collectionSource = 'employees';

        // 1. Check 'employees' collection by document ID (UID as doc ID)
        const employeeDocRef = doc(db, 'employees', firebaseUser.uid);
        const employeeDoc = await getDoc(employeeDocRef);
        
        if (employeeDoc.exists()) {
            empData = employeeDoc.data();
            empDocId = employeeDoc.id;
        }

        // 2. Fallback: Query by 'uid' or 'linkedUid' field (for records stored under Employee ID)
        if (!empData) {
            const uidQuery = query(collection(db, 'employees'), where("uid", "==", firebaseUser.uid), limit(1));
            const uidSnap = await getDocs(uidQuery);
            if (!uidSnap.empty) {
                empData = uidSnap.docs[0].data();
                empDocId = uidSnap.docs[0].id;
            } else {
                try {
                    const linkedUidQuery = query(collection(db, 'employees'), where("linkedUid", "==", firebaseUser.uid), limit(1));
                    const linkedUidSnap = await getDocs(linkedUidQuery);
                    if (!linkedUidSnap.empty) {
                        empData = linkedUidSnap.docs[0].data();
                        empDocId = linkedUidSnap.docs[0].id;
                    }
                } catch (lErr) {
                    log.debug('[authService] linkedUid lookup error:', lErr);
                }
            }
        }

        // 3. Fallback: Check 'onboarding_submissions' (for approved users)
        if (!empData) {
            const subRef = doc(db, 'onboarding_submissions', firebaseUser.uid);
            let subSnap = await getDoc(subRef);
            
            if (!subSnap.exists()) {
                try {
                    const { query: fbQuery, collection: fbCollection, where: fbWhere, getDocs: fbGetDocs, limit: fbLimit } = await import('firebase/firestore');
                    const qSubUid = fbQuery(fbCollection(db, 'onboarding_submissions'), fbWhere("uid", "==", firebaseUser.uid), fbLimit(1));
                    const snapSubUid = await fbGetDocs(qSubUid);
                    if (!snapSubUid.empty) {
                        subSnap = snapSubUid.docs[0];
                    } else {
                        const qSub = fbQuery(fbCollection(db, 'onboarding_submissions'), fbWhere("linkedUid", "==", firebaseUser.uid), fbLimit(1));
                        const snapSub = await fbGetDocs(qSub);
                        if (!snapSub.empty) {
                            subSnap = snapSub.docs[0];
                        }
                    }
                } catch (err) {
                    log.debug('[authService] Onboarding uid/linkedUid lookup skipped:', err);
                }
            }
            
            if (subSnap.exists() && subSnap.data().status === 'Approved' && subSnap.data().isRelieved !== true && subSnap.data().isActive !== false) {
                empData = subSnap.data();
                empDocId = subSnap.id;
                collectionSource = 'onboarding_submissions';
            }
        }

        if (empData) {
            const normStatus = String(empData.status || '').trim().toLowerCase();
            if (
                empData.isDisabled === true ||
                empData.isActive === false ||
                empData.isBlocked === true ||
                empData.isRelieved === true ||
                Boolean(empData.deletedAt) ||
                ['relieved', 'terminated', 'deleted', 'blocked', 'disabled'].includes(normStatus)
            ) {
                await auth.signOut();
                throw new Error("This account does not exist or has been deactivated. Please contact the administrator.");
            }

            // Determine name safely across schemas
            const name = empData.applicantName || empData.name || empData?.profileData?.personalDetails?.fullName || empData?.data?.personalDetails?.fullName || 'User';

            // Resolve global Portal ID (onboarding submission ID)
            let portalId = finalUid;
            if (collectionSource === 'onboarding_submissions') {
                portalId = empDocId || finalUid;
            } else if (collectionSource === 'employees') {
                try {
                    const { query: fbQuery, collection: fbCollection, where: fbWhere, getDocs: fbGetDocs, limit: fbLimit } = await import('firebase/firestore');
                    const subQuery = fbQuery(fbCollection(db, 'onboarding_submissions'), fbWhere("employeeId", "==", empData.employeeId || empDocId), fbLimit(1));
                    const subSnap = await fbGetDocs(subQuery);
                    if (!subSnap.empty) {
                        portalId = subSnap.docs[0].id;
                    } else {
                        portalId = empData.employeeId || empDocId || finalUid;
                    }
                } catch (e) {
                    log.warn('[authService] Could not resolve portalId for employee:', e);
                    portalId = empData.employeeId || empDocId || finalUid;
                }
            }

            return {
                type: UserType.EMPLOYEE,
                id: finalUid,
                employeeId: empData.employeeId || finalUid,
                portalId: portalId,
                name: name,
                isDefaultPassword: empData.isDefaultPassword || false,
                authProvider: empData.authProvider || 'manual',
                linkedGoogleEmail: empData.linkedGoogleEmail || null,
                status: empData.status || 'Approved',
                collection: collectionSource
            } as any;
        }

        return null;
    } catch (error) {
        log.error("Error fetching employee profile:", error);
        throw error;
    }
};

/**
 * STRICT SCOPE: Search 'staff_accounts' AND 'staff' (due to legacy naming split).
 */
export const getStaffProfile = async (firebaseUser: FirebaseUser): Promise<User | null> => {
    const collNames = ['staff_accounts', 'staff'];
    
    try {
        for (const collName of collNames) {
            // 1. Try by UID
            const staffRef = doc(db, collName, firebaseUser.uid);
            const snap = await getDoc(staffRef);

            if (snap.exists()) {
                const data = snap.data();
                if (data.isDisabled === true || data.isActive === false) {
                    await auth.signOut();
                    throw new Error("This account does not exist or has been disabled. Please contact the administrator.");
                }
                // Stamp admin claims into JWT so Firestore rules need 0 lookups
                const claimSummary = await stampAdminClaims(firebaseUser);
                return {
                    type: UserType.ADMIN,
                    id: data.id || firebaseUser.uid,
                    name: data.name || 'Staff',
                    email: data.email || firebaseUser.email || '',
                    roleId: data.roleId,
                    sitesManaged: data.sitesManaged || [],
                    permissionOverrides: data.permissionOverrides || {},
                    profilePhotoURL: data.profilePhotoURL || undefined,
                    mustChangePassword: data.mustChangePassword === true,
                    ...(claimSummary ? {
                        effectivePermissions: claimSummary.permissions,
                        serverIsSuperAdmin: claimSummary.isSuperAdmin
                    } : {})
                };
            }

            // 2. Try by Email
            if (firebaseUser.email) {
                const q = query(collection(db, collName), where("email", "==", firebaseUser.email.toLowerCase().trim()), limit(1));
                const qSnap = await getDocs(q);
                if (!qSnap.empty) {
                    const data = qSnap.docs[0].data();
                    if (data.isDisabled === true || data.isActive === false) {
                        await auth.signOut();
                        throw new Error("This account does not exist or has been disabled. Please contact the administrator.");
                    }

                    // Key fix for Finding 10: If logging in via Google and doc ID does not match firebaseUser.uid,
                    // sync the record so doc(db, 'staff_accounts', firebaseUser.uid) exists for Firestore security rules!
                    if (qSnap.docs[0].id !== firebaseUser.uid) {
                        try {
                            const { httpsCallable } = await import('firebase/functions');
                            const { functions } = await import('../firebase/config');
                            const syncFn = httpsCallable(functions, 'syncStaffGoogleLogin');
                            await syncFn({});
                            log.log(`[authService] Synced Google UID ${firebaseUser.uid} to staff_accounts.`);
                        } catch (syncErr) {
                            log.warn("[authService] Failed to auto-sync staff Google UID:", syncErr);
                        }
                    }

                    // Stamp admin claims into JWT so Firestore rules need 0 lookups
                    const claimSummary = await stampAdminClaims(firebaseUser);
                    return {
                        type: UserType.ADMIN,
                        id: firebaseUser.uid,
                        name: data.name || 'Staff',
                        email: data.email || firebaseUser.email || '',
                        roleId: data.roleId,
                        sitesManaged: data.sitesManaged || [],
                        permissionOverrides: data.permissionOverrides || {},
                        profilePhotoURL: data.profilePhotoURL || undefined,
                        mustChangePassword: data.mustChangePassword === true,
                        ...(claimSummary ? {
                            effectivePermissions: claimSummary.permissions,
                            serverIsSuperAdmin: claimSummary.isSuperAdmin
                        } : {})
                    };
                }
            }
        }
        return null;
    } catch (e) {
        log.error("getStaffProfile Error:", e);
        throw e;
    }
};

/**
 * STRICT SCOPE: Search ONLY 'users'.
 */
export const getAdminProfile = async (firebaseUser: FirebaseUser): Promise<User | null> => {
    try {
        const adminRef = doc(db, 'users', firebaseUser.uid);
        const snap = await getDoc(adminRef);

        if (snap.exists()) {
            const data = snap.data();
            if (data.isDisabled === true || data.isActive === false) {
                await auth.signOut();
                throw new Error("This account does not exist or has been disabled. Please contact the administrator.");
            }
            // Stamp admin claims into JWT so Firestore rules need 0 lookups
            const claimSummary = await stampAdminClaims(firebaseUser);
            return {
                type: UserType.ADMIN,
                id: firebaseUser.uid,
                name: data.name || data.displayName || 'Admin',
                email: data.email || firebaseUser.email || '',
                roleId: data.roleId,
                permissionOverrides: data.permissionOverrides || {},
                profilePhotoURL: data.profilePhotoURL || undefined,
                mustChangePassword: data.mustChangePassword === true,
                ...(claimSummary ? {
                    effectivePermissions: claimSummary.permissions,
                    serverIsSuperAdmin: claimSummary.isSuperAdmin
                } : {})
            };
        }

        if (firebaseUser.email) {
            const q = query(collection(db, 'users'), where("email", "==", firebaseUser.email.toLowerCase().trim()), limit(1));
            const qSnap = await getDocs(q);
            if (!qSnap.empty) {
                const data = qSnap.docs[0].data();
                if (data.isDisabled === true || data.isActive === false) {
                    await auth.signOut();
                    throw new Error("This account does not exist or has been disabled. Please contact the administrator.");
                }
                const claimSummary = await stampAdminClaims(firebaseUser);
                return {
                    type: UserType.ADMIN,
                    id: firebaseUser.uid,
                    name: data.name || 'Admin',
                    email: data.email || firebaseUser.email || '',
                    roleId: data.roleId,
                    permissionOverrides: data.permissionOverrides || {},
                    profilePhotoURL: data.profilePhotoURL || undefined,
                    mustChangePassword: data.mustChangePassword === true,
                    ...(claimSummary ? {
                        effectivePermissions: claimSummary.permissions,
                        serverIsSuperAdmin: claimSummary.isSuperAdmin
                    } : {})
                };
            }
        }
        return null;
    } catch (e) {
        log.error("getAdminProfile Error:", e);
        throw e;
    }
};

/**
 * NEW JOINING SEARCH: Searches the ENTIRE database for email conflicts using Cloud Function.
 */
export const checkEmailUniquenessGlobal = async (email: string, options: { excludeAdmin?: boolean; uid?: string } = {}): Promise<boolean> => {
    const cleanEmail = email ? email.trim() : '';
    if (!cleanEmail && !options.uid) return true;
    try {
        const { httpsCallable } = await import('firebase/functions');
        const checkFn = httpsCallable<{ email?: string; uid?: string; options?: { excludeAdmin?: boolean } }, { unique: boolean, conflict: string | null }>(functions, 'checkGlobalUniqueness');

        const result = await checkFn({ email: cleanEmail || undefined, uid: options.uid, options: { excludeAdmin: options.excludeAdmin } });
        const { unique, conflict } = result.data;

        if (conflict) {
            log.warn(`Identity collision detected for ${cleanEmail || options.uid}: ${conflict}`);
        }

        return unique;
    } catch (e) {
        log.warn("Global email uniqueness check service error:", e);
        throw new Error('Unable to verify email uniqueness right now. Please try again.');
    }
};

export const loginUser = async (userInput: string, password: string): Promise<User | null> => {
    try {
        let loginEmail = userInput;
        if (!userInput.includes('@')) {
            const portalType = resolveEffectivePortalType() || 'management';
            let foundEmail: string | null = null;
            let lookupFailed = false;

            try {
                const { httpsCallable } = await import('firebase/functions');
                const resolveFn = httpsCallable<{ username: string; portalType: string }, { email: string | null }>(functions, 'resolveUsernameToEmail');
                const result = await resolveFn({ username: userInput, portalType });
                foundEmail = result.data.email;
            } catch (err: any) {
                lookupFailed = true;
                log.warn('[loginUser] Cloud Function resolveUsernameToEmail failed.', err?.message || err);
            }

            if (!foundEmail) {
                const authErr: any = new Error(
                    lookupFailed
                        ? 'Unable to verify username right now. Try logging in with your email address.'
                        : 'Username not found or account is disabled.'
                );
                authErr.code = lookupFailed ? 'auth/username-lookup-failed' : 'auth/username-unavailable';
                throw authErr;
            }

            loginEmail = foundEmail;
        }

        const userCredential = await signInWithEmailAndPassword(auth, loginEmail, password);
        const admin = await getAdminProfile(userCredential.user) || await getStaffProfile(userCredential.user);
        return admin || await getEmployeeProfile(userCredential.user);
    } catch (error) {
        log.error("Login error:", error);
        throw error;
    }
};

export const loginWithGoogle = async (): Promise<FirebaseUser | null> => {
    try {
        await setPersistence(auth, browserLocalPersistence);
        const { googleSignIn } = await import('../utils/googleAuthHelper');
        const result = await googleSignIn();
        return result.user;
    } catch (error: any) {
        log.error("Google login error:", error);
        throw error;
    }
};

export const loginWithGoogleForOnboarding = async () => {
    try {
        const { googleSignInForOnboarding } = await import('../utils/googleAuthHelper');
        return await googleSignInForOnboarding();
    } catch (error: any) {
        log.error("Google onboarding login error:", error);
        throw error;
    }
};

export const linkWithGoogleForOnboarding = async () => {
    try {
        const { googleLinkForOnboarding } = await import('../utils/googleAuthHelper');
        return await googleLinkForOnboarding();
    } catch (error: any) {
        log.error("Google onboarding link error:", error);
        throw error;
    }
};

export const loginAnonymously = async () => {
    try {
        await setPersistence(auth, browserSessionPersistence);
        const result = await signInAnonymously(auth);
        return result.user;
    } catch (error: any) {
        log.error("Anonymous login error:", error);
        throw error;
    }
};

export const logoutUser = async () => {
    try {
        const keysToRemove = [
            'portalType',
            'activeTimelineEmployeeId',
            'adminInvitesActiveTab',
            'onboarding_savedDraftId',
            'udf_user_last_active',
            'masterListColumnPrefs'
        ];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith('masterListColumnPrefs_')) {
                keysToRemove.push(k);
            }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch {}
    try {
        clearSignedUrlCache();
        clearPrivateConfigCaches();
    } catch {}
    try {
        sessionStorage.clear();
    } catch {}
    try {
        await clearFileSession();
    } catch (e) {
        log.warn("[authService] Failed to clear file session during logout:", e);
    }
    await signOut(auth);
};

export const getCurrentUser = (timeoutMs: number = 5000): Promise<User | null> => {
    return new Promise((resolve) => {
        let resolved = false;
        let unsubscribe: (() => void) | undefined;
        const cleanupUnsub = () => {
            if (unsubscribe) {
                try { unsubscribe(); } catch {}
                unsubscribe = undefined;
            } else {
                queueMicrotask(() => {
                    if (unsubscribe) {
                        try { unsubscribe(); } catch {}
                        unsubscribe = undefined;
                    }
                });
            }
        };
        const timeout = setTimeout(() => {
            if (!resolved) {
                resolved = true;
                cleanupUnsub();
                resolve(null);
            }
        }, timeoutMs);

        unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
            if (resolved) { cleanupUnsub(); return; }
            if (firebaseUser) {
                try {
                    // ABSOLUTE ISOLATION: Resolve effective portal type from host/target/path before localStorage hint
                    const portalType = resolveEffectivePortalType();

                    if (portalType === 'onboarding') {
                        // IDENTITY CHECK ONLY: Do not resolve profile to avoid global state leakage
                        // returning null ensures AuthContext.user stays null
                        resolve(null);
                        resolved = true;
                        cleanupUnsub();
                        clearTimeout(timeout);
                        return;
                    }

                    if (portalType === 'employee') {
                        const employee = await getEmployeeProfile(firebaseUser);
                        if (employee) { resolve(employee); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }
                    } else if (portalType === 'management') {
                        const admin = await getAdminProfile(firebaseUser);
                        if (admin) { resolve(admin); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }

                        const staff = await getStaffProfile(firebaseUser);
                        if (staff) { resolve(staff); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }
                    } else {
                        // FALLBACK: If no hint, check all but favor Admin/Staff for web portal
                        const admin = await getAdminProfile(firebaseUser);
                        if (admin) { resolve(admin); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }

                        const staff = await getStaffProfile(firebaseUser);
                        if (staff) { resolve(staff); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }

                        const employee = await getEmployeeProfile(firebaseUser);
                        if (employee) { resolve(employee); resolved = true; cleanupUnsub(); clearTimeout(timeout); return; }
                    }
                } catch (e) {
                    log.error("Auth state check error", e);
                }
            }
            resolved = true;
            clearTimeout(timeout);
            cleanupUnsub();
            resolve(null);
        });
    });
};

export const sendPasswordReset = async (email: string): Promise<void> => {
    try {
        await sendPasswordResetEmail(auth, email);
        log.log(`Password reset email sent to ${email}`);
    } catch (error) {
        log.error("Password reset error:", error);
        throw error;
    }
};

