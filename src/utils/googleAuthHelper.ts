import { Capacitor } from '@capacitor/core';
import { GoogleAuth } from '@codetrix-studio/capacitor-google-auth';
import {
    GoogleAuthProvider,
    signInWithPopup,
    signInWithCredential,
    linkWithPopup,
    linkWithCredential,
    UserCredential,
    getAuth,
    setPersistence,
    inMemoryPersistence
} from 'firebase/auth';
import { initializeApp, getApp, deleteApp } from 'firebase/app';
import { auth } from '../firebase/config';
import log from './logger';
const GOOGLE_CLIENT_ID = (import.meta as any).env?.VITE_GOOGLE_CLIENT_ID || '1020534793994-rgenpapsrvjdbt2r6hicnkolfd28rdup.apps.googleusercontent.com';


/**
 * Creates lazy-loaded secondary Firebase Auth instance so we can pop up
 * the Google Sign-In window WITHOUT terminating the user's primary
 * Custom Token session in the main Auth context.
 */
const createSecondaryAuth = () => {
    const mainApp = getApp();
    const appName = `GoogleLinkerApp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const secApp = initializeApp(mainApp.options, appName);
    return { secApp, secAuth: getAuth(secApp) };
};

export interface SafeGoogleResult {
    uid: string;
    email: string;
    idToken?: string;
}

/**
 * Safely fetches a Google UID and Email.
 * DOES NOT affect the main auth.currentUser session.
 */
export const getGoogleCredentialSafely = async (): Promise<SafeGoogleResult> => {
    const { secApp, secAuth } = createSecondaryAuth();
    if (Capacitor.isNativePlatform()) {
        try {
            await GoogleAuth.initialize({
                clientId: GOOGLE_CLIENT_ID,
                scopes: ['profile', 'email'],
            });
            const result = await GoogleAuth.signIn();
            if (!result.authentication?.idToken) throw new Error('No ID token');

            const credential = GoogleAuthProvider.credential(result.authentication.idToken);
            await setPersistence(secAuth, inMemoryPersistence);
            const userCred = await signInWithCredential(secAuth, credential);
            if (!userCred.user.email) throw new Error('Google account did not return an email address.');
            const idToken = await userCred.user.getIdToken();
            const res = { uid: userCred.user.uid, email: userCred.user.email, idToken };
            return res;
        } catch (error: any) {
            log.error('Native Safe Google error:', error);
            throw error;
        } finally {
            try {
                await secAuth.signOut().catch(() => {});
                await deleteApp(secApp);
            } catch {}
        }
    } else {
        try {
            await setPersistence(secAuth, inMemoryPersistence);
            const provider = new GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            const userCred = await signInWithPopup(secAuth, provider);
            if (!userCred.user.email) throw new Error('Google account did not return an email address.');
            const idToken = await userCred.user.getIdToken();
            const res = { uid: userCred.user.uid, email: userCred.user.email, idToken };
            return res;
        } catch (error: any) {
            log.error('Web Safe Google error:', error);
            throw error;
        } finally {
            try {
                await secAuth.signOut().catch(() => {});
                await deleteApp(secApp);
            } catch {}
        }
    }
};

/**
 * Universal Google Account Linking helper.

/**
 * Universal Google Sign-In helper.
 * - On native (Capacitor): Uses native Google Sign-In SDK via plugin
 * - On web: Falls back to Firebase signInWithPopup
 * 
 * Returns a Firebase UserCredential in both cases.
 */
export const googleSignIn = async (): Promise<UserCredential> => {
    if (Capacitor.isNativePlatform()) {
        return nativeGoogleSignIn();
    } else {
        return webGoogleSignIn();
    }
};

/**
 * Native Google Sign-In using Capacitor plugin.
 * Gets an ID token from the native SDK, then converts it to a Firebase credential.
 */
const nativeGoogleSignIn = async (): Promise<UserCredential> => {
    try {
        // Initialize the plugin with the Web Client ID
        await GoogleAuth.initialize({
            clientId: GOOGLE_CLIENT_ID,
            scopes: ['profile', 'email'],
        });

        const result = await GoogleAuth.signIn();
        log.log('Native Google Sign-In result:', result.email);

        if (!result.authentication?.idToken) {
            throw new Error('No ID token received from native Google Sign-In');
        }

        // Convert the native token to a Firebase credential
        const credential = GoogleAuthProvider.credential(result.authentication.idToken);
        const userCredential = await signInWithCredential(auth, credential);

        return userCredential;
    } catch (error: any) {
        log.error('Native Google Sign-In error:', error);
        throw error;
    }
};

/**
 * Web fallback using Firebase signInWithPopup.
 */
const webGoogleSignIn = async (): Promise<UserCredential> => {
    try {
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({
            prompt: 'select_account'
        });
        const result = await signInWithPopup(auth, provider);
        return result;
    } catch (error: any) {
        log.error('Web Google Sign-In error:', error);
        throw error;
    }
};

/**
 * Google Sign-In for onboarding flow.
 * Signs into the main Firebase auth instance (preserving existing persistence) so Firestore/Storage calls succeed.
 */
export const googleSignInForOnboarding = async () => {
    if (Capacitor.isNativePlatform()) {
        try {
            await GoogleAuth.initialize({
                clientId: GOOGLE_CLIENT_ID,
                scopes: ['profile', 'email'],
            });
            const result = await GoogleAuth.signIn();

            if (!result.authentication?.idToken) {
                throw new Error('No ID token received');
            }

            // Create a temporary credential to get user info
            const credential = GoogleAuthProvider.credential(result.authentication.idToken);
            const userCredential = await signInWithCredential(auth, credential);
            return userCredential.user;
        } catch (error: any) {
            await GoogleAuth.signOut().catch(() => {});
            log.error('Native Google onboarding sign-in error:', error);
            throw error;
        }
    } else {
        // Web fallback — avoid downgrading global auth singleton persistence (UDF-AUD-148)
        const { signInWithPopup: popup } = await import('firebase/auth');
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({
            prompt: 'select_account'
        });
        const result = await popup(auth, provider);
        return result.user;
    }
};

/**
 * Links the current anonymous onboarding user to a Google account.
 * When the user is already signed in anonymously, linking preserves their existing UID!
 * This ensures the draft in Firestore remains 100% owned by the same UID with zero permission errors.
 */
export const googleLinkForOnboarding = async (): Promise<{ user: any; wasLinked: boolean; prevAnonIdToken?: string }> => {
    const { linkWithPopup, signInWithPopup, GoogleAuthProvider } = await import('firebase/auth');

    if (Capacitor.isNativePlatform()) {
        await GoogleAuth.initialize({
            clientId: GOOGLE_CLIENT_ID,
            scopes: ['profile', 'email'],
        });
        const result = await GoogleAuth.signIn();
        if (!result.authentication?.idToken) {
            throw new Error('No ID token received from native Google Sign-In');
        }
        const credential = GoogleAuthProvider.credential(result.authentication.idToken);
        const currentUser = auth.currentUser;
        if (currentUser && currentUser.isAnonymous) {
            try {
                const linked = await linkWithCredential(currentUser, credential);
                return { user: linked.user, wasLinked: true };
            } catch (linkError: any) {
                if (linkError?.code === 'auth/credential-already-in-use') {
                    const prevAnonIdToken = await currentUser.getIdToken().catch(() => undefined);
                    const signedIn = await signInWithCredential(auth, credential);
                    return { user: signedIn.user, wasLinked: false, prevAnonIdToken };
                }
                throw linkError;
            }
        }
        const signedIn = await signInWithCredential(auth, credential);
        return { user: signedIn.user, wasLinked: false };
    }

    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    const currentUser = auth.currentUser;
    if (currentUser && currentUser.isAnonymous) {
        try {
            const result = await linkWithPopup(currentUser, provider);
            return { user: result.user, wasLinked: true };
        } catch (linkError: any) {
            if (linkError?.code === 'auth/credential-already-in-use') {
                // Capture the Guest session ID token before switching accounts on either branch
                const prevAnonIdToken = await currentUser.getIdToken().catch(() => undefined);
                // Reuse the credential from the first popup instead of opening a blocked second popup
                const credential = GoogleAuthProvider.credentialFromError(linkError);
                if (credential) {
                    const result = await signInWithCredential(auth, credential);
                    return { user: result.user, wasLinked: false, prevAnonIdToken };
                }
                const result = await signInWithPopup(auth, provider);
                return { user: result.user, wasLinked: false, prevAnonIdToken };
            }
            throw linkError;
        }
    } else {
        const result = await signInWithPopup(auth, provider);
        return { user: result.user, wasLinked: false };
    }
};

/**
 * Sign out from Google (clears native session too).
 */
export const googleSignOut = async (): Promise<void> => {
    if (Capacitor.isNativePlatform()) {
        try {
            await GoogleAuth.signOut();
        } catch (e) {
            // Non-critical — Firebase signOut handles the main session
        }
    }
};
