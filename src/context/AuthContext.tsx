import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { User, UserType } from '../../types';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    setUser: (user: User | null) => void;
    /** Call this BEFORE signInWithCustomToken to prevent AuthContext from clearing the user during login */
    lockSession: () => void;
    /** Call this AFTER login is fully complete to release the lock */
    unlockSession: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

import { auth } from '../firebase/config';
import { onAuthStateChanged } from 'firebase/auth';
import { getEmployeeProfile, getAdminProfile, getStaffProfile } from '../services/authService';
import { resolveEffectivePortalType } from '../utils/portalUtils';
import { invalidateConfigCache, clearPrivateConfigCaches } from '../services/configCache';
import { clearSignedUrlCache } from '../services/storageService';
import log from '../utils/logger';

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const sessionLockRef = useRef(false);
    const hadAuthenticatedUserRef = useRef(false);

    const lockSession = useCallback(() => {
        log.log('AuthContext: Session LOCKED — suppressing profile resolution during login flow');
        sessionLockRef.current = true;
    }, []);

    const unlockSession = useCallback(() => {
        log.log('AuthContext: Session UNLOCKED');
        sessionLockRef.current = false;
    }, []);

    useEffect(() => {
        let isSubscribed = true;
        // G2-AUTH-01: Monotonic sequence guard prevents slow out-of-order profile lookups from overwriting newer auth state
        let authSeq = 0;

        const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
            const currentSeq = ++authSeq;
            const isStale = () => !isSubscribed || currentSeq !== authSeq;
            const portalType = resolveEffectivePortalType();

            if (portalType === 'onboarding') {
                log.log('AuthContext: Onboarding mode detected, suppressing profile restoration.');
                if (!isStale()) {
                    setUser(null);
                    setLoading(false);
                }
                return;
            }

            // KEY FIX: If session is locked, skip profile resolution entirely.
            // App.tsx's onLoginSuccess will set the user directly.
            if (sessionLockRef.current) {
                log.log('AuthContext: Session locked, skipping profile resolution. App.tsx will handle user state.');
                if (!isStale()) setLoading(false);
                return;
            }

            if (!isStale()) setLoading(true);

            if (firebaseUser && !firebaseUser.isAnonymous) {
                hadAuthenticatedUserRef.current = true;
                try {
                    let resolvedUser: User | null = null;

                    if (portalType === 'employee') {
                        resolvedUser = await getEmployeeProfile(firebaseUser);
                    } else if (portalType === 'management') {
                        resolvedUser = await getAdminProfile(firebaseUser);
                        if (isStale()) return;
                        if (!resolvedUser) {
                            resolvedUser = await getStaffProfile(firebaseUser);
                        }
                    } else {
                        resolvedUser = await getAdminProfile(firebaseUser);
                        if (isStale()) return;
                        if (!resolvedUser) resolvedUser = await getStaffProfile(firebaseUser);
                        if (isStale()) return;
                        if (!resolvedUser) resolvedUser = await getEmployeeProfile(firebaseUser);
                    }

                    if (!isStale()) {
                        if (resolvedUser) {
                            log.log(`AuthContext: Restored session for ${resolvedUser.name} (${resolvedUser.type})`);
                            setUser(resolvedUser);
                        } else {
                            log.log('AuthContext: Authenticated but no profile found in collections. Resolving as Public User.');
                            setUser({
                                type: UserType.PUBLIC,
                                id: firebaseUser.uid,
                                name: firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'Guest User',
                                roleId: 'guest'
                            });
                        }
                    }
                } catch (error) {
                    log.error('AuthContext: Profile restoration error', error);
                    if (!isStale()) setUser(null);
                }
            } else {
                // Always clear stale private config & signed-URL caches when unauthenticated (B2: covers fresh reload after revocation)
                clearPrivateConfigCaches();
                clearSignedUrlCache();
                if (hadAuthenticatedUserRef.current) {
                    hadAuthenticatedUserRef.current = false;
                    try {
                        sessionStorage.removeItem('activeTimelineEmployeeId');
                        sessionStorage.clear();
                    } catch {}
                }
                if (!isStale()) setUser(null);
            }

            if (!isStale()) setLoading(false);
        });

        return () => {
            isSubscribed = false;
            unsubscribe();
        };
    }, []);

    // CLOUD-3 & #569: Real-time custom claims, permissions, and existence/deactivation sync listener for Admin/Staff AND Employees
    useEffect(() => {
        if (!user || !user.id) return;
        // Phase 0 Critical: Never attach employee deactivation listener to PUBLIC onboarding applicants
        if (user.type !== UserType.ADMIN && user.type !== UserType.EMPLOYEE) return;
        const isAdminUser = user.type === UserType.ADMIN;
        const loginRedirectPath = isAdminUser ? '/' : '/login';

        let unsubPrimary: (() => void) | null = null;
        let unsubFallback: (() => void) | null = null;
        let cancelled = false;
        let isSigningOut = false;

        const forceSignOut = async (reason: string) => {
            // H-20 & B4: Re-entrancy + session-lock guard (suppresses redirect during intentional forced password-change handoff)
            if (isSigningOut || cancelled || sessionLockRef.current) return;
            isSigningOut = true;
            log.warn(`AuthContext: ${reason}. Terminating session immediately.`);
            const currentPath = `${window.location.pathname || ''}${window.location.search || ''}`;
            const shouldPreserveRedirect =
                Boolean(currentPath) &&
                currentPath.startsWith('/') &&
                !currentPath.startsWith('//') &&
                currentPath !== '/' &&
                currentPath !== '/login' &&
                !currentPath.startsWith('/?redirect=') &&
                !currentPath.startsWith('/login?redirect=');
            const targetLoginUrl = shouldPreserveRedirect
                ? `${loginRedirectPath}?redirect=${encodeURIComponent(currentPath)}`
                : loginRedirectPath;
            clearPrivateConfigCaches();
            clearSignedUrlCache();
            try {
                const keysToClear = [
                    'activeAdminView', 'activeEmployeeView', 'activeTimelineEmployeeId',
                    'adminTimelineSearchQuery', 'activeStaffProfileId',
                    'udf_onboarding_draft', 'portalType'
                ];
                keysToClear.forEach(k => {
                    sessionStorage.removeItem(k);
                    localStorage.removeItem(k);
                });
            } catch (_) {}
            try {
                await auth.signOut();
            } catch (_) {}
            setUser(null);
            window.location.href = targetLoginUrl;
        };

        const listenForClaimUpdates = async () => {
            try {
                const { db } = await import('../firebase/config');
                const { doc, onSnapshot } = await import('firebase/firestore');
                if (cancelled) return;

                if (user.type === UserType.EMPLOYEE) {
                    // #569 + Phase 0 Critical: Live deactivation/relief/deletion listener for Employees only.
                    // Track sawRecord so mismatched-ID legacy employees aren't falsely kicked out on initial miss;
                    // server login already blocks deleted/missing accounts, and live deletions still kick out immediately.
                    let sawRecord = false;
                    const checkEmployeeData = async (data: Record<string, any>) => {
                        const statusLower = String(data.status || '').toLowerCase().trim();
                        if (
                            data.isDisabled === true ||
                            data.isActive === false ||
                            data.isRelieved === true ||
                            data.isBlocked === true ||
                            statusLower === 'relieved' ||
                            statusLower === 'terminated' ||
                            statusLower === 'rejected' ||
                            Boolean(data.deletedAt)
                        ) {
                            await forceSignOut('Employee account disabled, blocked, relieved, or deleted');
                        }
                    };
                    const empRef = doc(db, 'employees', user.id);
                    unsubPrimary = onSnapshot(empRef, async (snap) => {
                        if (cancelled) return;
                        if (snap.exists()) {
                            sawRecord = true;
                            if (unsubFallback) { unsubFallback(); unsubFallback = null; }
                            await checkEmployeeData(snap.data());
                        } else if (sawRecord) {
                            await forceSignOut('Employee record no longer exists');
                        } else if (!unsubFallback) {
                            const subRef = doc(db, 'onboarding_submissions', user.id);
                            unsubFallback = onSnapshot(subRef, async (sSnap) => {
                                if (cancelled) return;
                                if (sSnap.exists()) {
                                    sawRecord = true;
                                    await checkEmployeeData(sSnap.data());
                                } else if (sawRecord) {
                                    await forceSignOut('Employee record no longer exists');
                                }
                            }, (sErr) => {
                                log.warn('AuthContext: employee fallback listener warning:', sErr);
                            });
                        }
                    }, (err) => {
                        log.warn('AuthContext: employee status listener warning:', err);
                    });
                    return;
                }

                let lastClaimsSig: string | null = null;
                let sawStaffRecord = false;

                const handleProfileData = async (data: Record<string, any>) => {
                    if (cancelled) return;
                    // Check if account has been disabled, deleted, or suspended (UDF-AUD-179 / #569)
                    if (
                        data.isDisabled === true ||
                        data.status === 'suspended' ||
                        data.status === 'inactive' ||
                        data.isActive === false ||
                        Boolean(data.deletedAt)
                    ) {
                        await forceSignOut('Staff account has been disabled, deleted, or suspended');
                        return;
                    }

                    // Update local user state immediately if role, permissionOverrides, sites, name, email, photo, status, or password reset flag changed (UDF-AUD-302, UDF-AUD-400)
                    setUser(prev => {
                        if (!prev) return null;
                        const roleChanged = data.roleId !== undefined && data.roleId !== prev.roleId;
                        const sitesChanged = data.sitesManaged !== undefined && JSON.stringify(data.sitesManaged) !== JSON.stringify(prev.sitesManaged);
                        const overridesChanged = data.permissionOverrides !== undefined && JSON.stringify(data.permissionOverrides) !== JSON.stringify(prev.permissionOverrides);
                        const statusChanged = data.isDisabled !== undefined && data.isDisabled !== (prev as any).isDisabled;
                        const nameChanged = data.name !== undefined && data.name !== prev.name;
                        const emailChanged = data.email !== undefined && data.email !== prev.email;
                        const photoChanged = data.profilePhotoURL !== undefined && data.profilePhotoURL !== prev.profilePhotoURL;
                        const mustChangePasswordChanged = data.mustChangePassword !== undefined && (data.mustChangePassword === true) !== (prev.mustChangePassword === true);

                        if (roleChanged || sitesChanged || overridesChanged || statusChanged || nameChanged || emailChanged || photoChanged || mustChangePasswordChanged) {
                            return {
                                ...prev,
                                roleId: data.roleId !== undefined ? data.roleId : prev.roleId,
                                sitesManaged: data.sitesManaged !== undefined ? data.sitesManaged : prev.sitesManaged,
                                permissionOverrides: data.permissionOverrides !== undefined ? data.permissionOverrides : prev.permissionOverrides,
                                isDisabled: data.isDisabled !== undefined ? data.isDisabled : (prev as any).isDisabled,
                                name: data.name !== undefined ? data.name : prev.name,
                                email: data.email !== undefined ? data.email : prev.email,
                                profilePhotoURL: data.profilePhotoURL !== undefined ? data.profilePhotoURL : prev.profilePhotoURL,
                                mustChangePassword: data.mustChangePassword !== undefined ? (data.mustChangePassword === true) : prev.mustChangePassword
                            };
                        }
                        return prev;
                    });

                    // Refresh JWT token and cached role definitions only when claims/role/overrides/sites actually update after mount
                    const rawTs = data.claimsUpdatedAt;
                    const claimsTs = rawTs && typeof rawTs.toMillis === 'function'
                        ? rawTs.toMillis()
                        : (rawTs?.seconds ?? rawTs ?? '');
                    const claimsSig = JSON.stringify({
                        claimsTs,
                        roleId: data.roleId || '',
                        ovr: data.permissionOverrides || {},
                        sites: Array.isArray(data.sitesManaged) ? data.sitesManaged : []
                    });
                    const hasChangedSinceMount = lastClaimsSig !== null && claimsSig !== lastClaimsSig;
                    lastClaimsSig = claimsSig;

                    if (hasChangedSinceMount) {
                        try {
                            log.log('AuthContext: Detected permissions/claims/sites update, refreshing JWT and role cache...');
                            await auth.currentUser?.getIdToken(true);
                            if (cancelled) return;
                            invalidateConfigCache('roles');
                            invalidateConfigCache('staff_accounts');
                        } catch (tokenErr: any) {
                            if (cancelled) return;
                            log.warn('AuthContext: Could not refresh token on claims change:', tokenErr);
                            const errCode = String(tokenErr?.code || '');
                            const errMsg = String(tokenErr?.message || '');
                            if (errCode === 'auth/user-token-expired' || errCode === 'auth/id-token-revoked' || errMsg.includes('TOKEN_EXPIRED')) {
                                await forceSignOut('Session token expired/revoked after privilege downgrade');
                            }
                        }
                    }
                };

                const staffRef = doc(db, 'staff_accounts', user.id);
                unsubPrimary = onSnapshot(staffRef, async (snap) => {
                    if (cancelled) return;
                    if (snap.exists()) {
                        sawStaffRecord = true;
                        if (unsubFallback) { unsubFallback(); unsubFallback = null; }
                        await handleProfileData(snap.data());
                    } else if (!unsubFallback) {
                        // M-26: Track sawStaffRecord so transient users/ misses do not falsely sign out on initial mount
                        const userDocRef = doc(db, 'users', user.id);
                        unsubFallback = onSnapshot(userDocRef, async (uSnap) => {
                            if (cancelled) return;
                            if (uSnap.exists()) {
                                sawStaffRecord = true;
                                await handleProfileData(uSnap.data());
                            } else if (sawStaffRecord) {
                                await forceSignOut('Staff account record was deleted from both staff_accounts and users');
                            }
                        }, (uErr) => {
                            log.warn('AuthContext: users claim listener warning:', uErr);
                        });
                    }
                }, (err) => {
                    log.warn('AuthContext: staff_accounts claim listener warning:', err);
                });
            } catch (setupErr) {
                log.warn('AuthContext: Could not attach account listener:', setupErr);
            }
        };

        listenForClaimUpdates();
        return () => {
            cancelled = true;
            if (unsubPrimary) unsubPrimary();
            if (unsubFallback) unsubFallback();
        };
    }, [user?.id, user?.type]);

    return (
        <AuthContext.Provider value={{ user, loading, setUser, lockSession, unlockSession }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
