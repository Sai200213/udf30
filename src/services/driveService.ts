/**
 * DRIVE SERVICE - CLOUD MIGRATED (UDF-AUD-342)
 * All Google Drive & Sheets operations run strictly server-side via Google Cloud Functions.
 */
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase/config';
import log from "@/src/utils/logger";

const isValidDriveRecordId = (id: string): boolean => /^[a-zA-Z0-9_-]{3,128}$/.test(id);

export const renameEmployeeFolder = async (oldName: string, newName: string, recordId?: string): Promise<void> => {
    log.log(`[DRIVE_SERVICE] Renaming folder: ${oldName} -> ${newName} (server-managed).`);
    // #597: Require explicit valid recordId or safely validated extracted prefix (no slashes or whitespace)
    const candidate = (recordId || newName.split(' - ')[0] || '').trim();
    if (!isValidDriveRecordId(candidate)) {
        log.warn(`[DRIVE_SERVICE] Skipping rename sync due to invalid recordId: "${candidate}"`);
        return;
    }
    await syncEmployeeToGoogleDrive(candidate, 'employee');
};

export const approveEmployeeFolder = async (oldFolderName: string, newFolderName: string, recordId?: string): Promise<void> => {
    log.log(`[DRIVE_SERVICE] Approve folder: ${oldFolderName} -> ${newFolderName}`);
    const candidate = (recordId || (newFolderName ? newFolderName.split(' - ')[0] : '') || '').trim();
    if (!isValidDriveRecordId(candidate)) {
        log.warn(`[DRIVE_SERVICE] Skipping approve sync due to invalid recordId: "${candidate}"`);
        return;
    }
    await syncEmployeeToGoogleDrive(candidate, 'employee');
};

export const createEmployeeFolder = async (employeeName: string, uniqueId: string): Promise<void> => {
    log.log(`[DRIVE_SERVICE] createEmployeeFolder for ${employeeName} (${uniqueId})`);
    if (!uniqueId) return;
    await syncEmployeeToGoogleDrive(uniqueId, 'employee');
};

export const syncEmployeeToGoogleDrive = async (recordId: string, targetType?: string) => {
    const fn = httpsCallable<
        { recordId: string; targetType?: string },
        { success: boolean; status?: string; count: number; totalCount?: number; folderUrl?: string; sheetsStatus?: string }
    >(functions, 'syncEmployeeToGoogleDriveServer', { timeout: 300000 });
    return await fn({ recordId, targetType });
};

export const syncSubmissionToSheets = async (submissionId: string) => {
    const fn = httpsCallable<{ submissionId: string }, { success: boolean; status?: string }>(functions, 'syncSubmissionToSheetsServer');
    return await fn({ submissionId });
};
