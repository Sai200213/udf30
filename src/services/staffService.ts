import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase/config';
import { logSystemAction } from './auditService';
import { invalidateConfigCache, setCachedConfig } from './configCache';

export interface CreateStaffUserData {
    email: string;
    password: string;
    name: string;
    username: string;
    roleId: string;
    phoneNumber?: string;
    sitesManaged?: string[];
}

export interface CreateStaffResult {
    success: boolean;
    uid?: string;
    email?: string;
    updatedSites?: any[] | null;
    message?: string;
}

export interface DeleteStaffResult {
    success: boolean;
    message?: string;
}

/**
 * Calls the Cloud Function `createStaffUser` (requires SuperAdmin).
 * Cloud Functions are IAM-protected and handle Firebase Auth user creation server-side.
 */
export const createStaffUser = async (data: CreateStaffUserData): Promise<CreateStaffResult> => {
    try {
                const createFn = httpsCallable<CreateStaffUserData, CreateStaffResult>(functions, 'createStaffUser');
        const result = await createFn(data);
        if (result.data?.success) {
            invalidateConfigCache('staff_accounts');
            if (Array.isArray(result.data.updatedSites)) {
                setCachedConfig('sites', result.data.updatedSites);
            }
            await logSystemAction('CREATE', 'STAFF', `Created staff user "${data.name}" (${data.email}, @${data.username}) with role ID: ${data.roleId}`);
        }
        return result.data;
    } catch (error: any) {
        console.error('Error creating staff user via Cloud Function:', error);
        throw new Error(error.message || 'Failed to create user');
    }
};

/**
 * Calls the Cloud Function `deleteStaffUser` (requires SuperAdmin).
 */
export const deleteStaffUser = async (uid: string): Promise<DeleteStaffResult> => {
    try {
                const deleteFn = httpsCallable<{ uid: string }, DeleteStaffResult>(functions, 'deleteStaffUser');
        const result = await deleteFn({ uid });
        if (result.data?.success) {
            invalidateConfigCache('staff_accounts');
            await logSystemAction('DELETE', 'STAFF', `Deleted staff user account with UID: ${uid}`);
        }
        return result.data;
    } catch (error: any) {
        console.error('Error deleting staff user via Cloud Function:', error);
        throw new Error(error.message || 'Failed to delete user');
    }
};

export interface SetStaffUserStatusOptions {
    siteAction?: 'clear-sites' | 'sync-sites';
    clearOverrides?: boolean;
    targetSitesForSync?: string[];
    cleanSiteLinks?: boolean;
    removeProfileDocs?: boolean;
}

export interface SetStaffUserStatusResult {
    success: boolean;
    updatedSites?: any[] | null;
    message?: string;
}

export interface ResetStaffUserPasswordResult {
    success: boolean;
    message?: string;
}

/**
 * Calls the Cloud Function `setStaffUserStatus` (requires SuperAdmin).
 */
export const setStaffUserStatus = async (uid: string, isDisabled: boolean, options?: SetStaffUserStatusOptions): Promise<SetStaffUserStatusResult> => {
    try {
        const setStatusFn = httpsCallable<{ uid: string; isDisabled: boolean } & SetStaffUserStatusOptions, SetStaffUserStatusResult>(functions, 'setStaffUserStatus');
        const result = await setStatusFn({ uid, isDisabled, ...(options || {}) });
        if (result.data?.success) {
            invalidateConfigCache('staff_accounts');
            if (Array.isArray(result.data.updatedSites)) {
                setCachedConfig('sites', result.data.updatedSites);
            }
            await logSystemAction('STATUS_CHANGE', 'STAFF', `${isDisabled ? 'Disabled' : 'Enabled'} staff account (UID: ${uid})`);
        }
        return result.data;
    } catch (error: any) {
        console.error('Error setting staff user status via Cloud Function:', error);
        throw new Error(error.message || 'Failed to update user status');
    }
};

/**
 * Calls the Cloud Function `resetStaffUserPassword` (requires SuperAdmin).
 */
export const resetStaffUserPassword = async (uid: string, password: string): Promise<ResetStaffUserPasswordResult> => {
    try {
                const resetPasswordFn = httpsCallable<{ uid: string; password: string }, ResetStaffUserPasswordResult>(functions, 'resetStaffUserPassword');
        const result = await resetPasswordFn({ uid, password });
        if (result.data?.success) {
            await logSystemAction('UPDATE', 'AUTH', `Reset password for staff user account (UID: ${uid})`);
        }
        return result.data;
    } catch (error: any) {
        console.error('Error resetting staff user password via Cloud Function:', error);
        throw new Error(error.message || 'Failed to reset password');
    }
};


/**
 * Calls the Cloud Function `refreshAdminClaims` to immediately sync custom claims on token. (UDF-AUD-18)
 */
export const refreshStaffClaims = async (targetUid: string): Promise<boolean> => {
    try {
        const refreshFn = httpsCallable<{ targetUid: string }, { success: boolean }>(functions, 'refreshAdminClaims');
        const result = await refreshFn({ targetUid });
        return result.data?.success === true;
    } catch (error) {
        console.warn(`[refreshStaffClaims] Failed to refresh claims for ${targetUid}:`, error);
        return false;
    }
};

export interface UpdateStaffUserPayload {
    uid: string;
    name: string;
    email: string;
    username: string;
    roleId: string;
    phoneNumber?: string;
    sitesManaged: string[];
    allowedPrefillFieldIds?: string[];
}

/**
 * Calls `updateStaffUserServer` to atomically update allowlisted staff profile fields,
 * sync Firebase Auth email when edited, and atomically update settings/sites. (UDF-AUD-127, 292, 293)
 */
export const updateStaffUserServer = async (payload: UpdateStaffUserPayload): Promise<{ success: boolean; uid: string; emailChanged: boolean; updatedSites?: any[] | null }> => {
    const updateFn = httpsCallable<
        UpdateStaffUserPayload,
        { success: boolean; uid: string; emailChanged: boolean; updatedSites?: any[] | null }
    >(functions, 'updateStaffUserServer');
    const result = await updateFn(payload);
    if (result.data?.success) {
        invalidateConfigCache('staff_accounts');
        if (Array.isArray(result.data.updatedSites)) {
            setCachedConfig('sites', result.data.updatedSites);
        }
    }
    return result.data;
};

export interface UpdateStaffUserOverridesPayload {
    uid: string;
    permissionOverrides: Record<string, boolean>;
    allowedPrefillFieldIds?: string[];
}

/**
 * Calls `updateStaffUserServer` in `overridesOnly` mode to persist user permissionOverrides and
 * allowedPrefillFieldIds through server-enforced validation and claims synchronization (UDF-AUD-126).
 */
export const updateStaffUserOverridesServer = async (
    payload: UpdateStaffUserOverridesPayload
): Promise<{ success: boolean; uid: string }> => {
    const updateFn = httpsCallable<
        UpdateStaffUserOverridesPayload & { overridesOnly: true },
        { success: boolean; uid: string }
    >(functions, 'updateStaffUserServer');
    const result = await updateFn({
        overridesOnly: true,
        uid: payload.uid,
        permissionOverrides: payload.permissionOverrides || {},
        allowedPrefillFieldIds: payload.allowedPrefillFieldIds || []
    });
    if (result.data?.success) {
        invalidateConfigCache('staff_accounts');
    }
    return result.data;
};

/**
 * Completes the mandatory first-login / post-reset staff password change on the server
 * after recent re-authentication, updating Firebase Auth and clearing `mustChangePassword`. (UDF-AUD-400)
 */
export const completeOwnStaffPasswordChange = async (newPassword: string): Promise<{ success: boolean }> => {
    const completeFn = httpsCallable<{ newPassword: string }, { success: boolean }>(
        functions,
        'completeOwnStaffPasswordChange'
    );
    const result = await completeFn({ newPassword });
    return result.data;
};
