import { db, functions } from '../firebase/config';
import { httpsCallable } from 'firebase/functions';
import { 
    doc, 
    getDoc, 
    setDoc, 
    updateDoc, 
    deleteDoc,
    collection, 
    addDoc, 
    query, 
    where, 
    getDocs, 
    orderBy,
    limit,
    onSnapshot,
    serverTimestamp, 
    Timestamp,
    increment 
} from 'firebase/firestore';
import log from '../utils/logger';

// Helper to get YYYY-MM-DD date string in local timezone
export const getLocalDateString = (offsetDays = 0) => {
    // Force evaluation strictly under India Standard Time (IST = Asia/Kolkata)
    const now = new Date();
    const istString = now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const d = new Date(istString);
    if (offsetDays !== 0) {
        d.setDate(d.getDate() + offsetDays);
    }
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

export interface UserStreak {
    userId: string;
    userName: string;
    streakCount: number;
    lastVisitDate: string;
}

// 1. STREAK SERVICES
export const getUserStreak = async (userId: string): Promise<UserStreak | null> => {
    try {
        const docRef = doc(db, 'user_engagement', userId);
        const docSnap = await getDoc(docRef);
        if (docSnap.exists()) {
            return docSnap.data() as UserStreak;
        }
        return null;
    } catch (error) {
        log.error('Error fetching user streak:', error);
        return null;
    }
};

export const updateOrCreateStreak = async (userId: string, userName: string): Promise<UserStreak & { points?: number }> => {
    // #576: All user_engagement writes are strictly server-enforced; no denied client write fallback or fake streak return
    const recordStreakFn = httpsCallable<{ userId: string; userName: string }, { success: boolean; streak: any }>(functions, 'recordDailyStreakServer');
    const res = await recordStreakFn({ userId, userName });
    if (res.data?.streak) {
        log.log(`Server streak recorded for ${userName}: ${res.data.streak.streakCount} days, ${res.data.streak.points} pts`);
        return res.data.streak;
    }
    const existing = await getUserStreak(userId);
    if (existing) return existing;
    throw new Error('Could not record daily streak right now. Please try again.');
};

// 2. ATTENDANCE SERVICES
export interface AttendanceRecord {
    id?: string;
    userId: string;
    userName: string;
    date: string; // YYYY-MM-DD
    timestamp: any;
    status: 'P' | 'A' | 'W/O';
    idea?: string;
}

export const getEmployeeAttendanceForMonth = async (userId: string, year: number, month: number): Promise<AttendanceRecord[]> => {
    try {
        const monthStr = String(month).padStart(2, '0');
        const startOfMonth = `${year}-${monthStr}-01`;
        const endOfMonth = `${year}-${monthStr}-31`;

        const q = query(
            collection(db, 'attendance'),
            where('userId', '==', userId),
            where('date', '>=', startOfMonth),
            where('date', '<=', endOfMonth)
        );
        const querySnapshot = await getDocs(q);
        const records: AttendanceRecord[] = [];
        
        querySnapshot.forEach(docSnap => {
            const data = docSnap.data();
            records.push({
                id: docSnap.id,
                userId: data.userId,
                userName: data.userName,
                date: data.date,
                status: data.status || 'P',
                idea: data.idea || '',
                timestamp: data.timestamp
            });
        });
        return records;
    } catch (error) {
        log.error('Error fetching monthly attendance with range query, attempting fallback:', error);
        try {
            // Fallback: Query by userId and filter date range in memory
            const fallbackQ = query(
                collection(db, 'attendance'),
                where('userId', '==', userId)
            );
            const querySnapshot = await getDocs(fallbackQ);
            const monthStr = String(month).padStart(2, '0');
            const prefix = `${year}-${monthStr}`;
            const records: AttendanceRecord[] = [];

            querySnapshot.forEach(docSnap => {
                const data = docSnap.data();
                if (data.date && typeof data.date === 'string' && data.date.startsWith(prefix)) {
                    records.push({
                        id: docSnap.id,
                        userId: data.userId,
                        userName: data.userName,
                        date: data.date,
                        status: data.status || 'P',
                        idea: data.idea || '',
                        timestamp: data.timestamp
                    });
                }
            });
            return records;
        } catch (fallbackError) {
            log.error('Fallback attendance fetch also failed:', fallbackError);
            return [];
        }
    }
};

export const checkAttendanceMarkedForDate = async (userId: string, date: string): Promise<boolean> => {
    try {
        const q = query(
            collection(db, 'attendance'),
            where('userId', '==', userId),
            where('date', '==', date)
        );
        const querySnapshot = await getDocs(q);
        return !querySnapshot.empty;
    } catch (error) {
        log.error('Error checking attendance for date:', error);
        return false;
    }
};

export const checkAttendanceMarked = async (userId: string): Promise<boolean> => {
    return checkAttendanceMarkedForDate(userId, getLocalDateString());
};

export const markAttendanceForDate = async (
    userId: string, 
    userName: string, 
    date: string, 
    status: 'P' | 'A' | 'W/O', 
    idea = '',
    siteId?: string
): Promise<boolean> => {
    try {
        // #576: Persist siteId so site-scoped admins can read/manage attendance for their branch
        let resolvedSiteId = (siteId || '').trim();
        if (!resolvedSiteId) {
            try {
                const empSnap = await getDoc(doc(db, 'employees', userId));
                if (empSnap.exists()) {
                    const ed = empSnap.data() || {};
                    resolvedSiteId = String(ed.currentSiteId || ed.siteId || '').trim();
                }
            } catch (_) {}
        }

        // Deterministic document ID to prevent duplicate attendance on rapid double-taps (UDF-AUD-167)
        const cleanDocId = `${userId.replace(/\//g, '_')}_${date.replace(/[^0-9-]/g, '')}`;
        const attRef = doc(db, 'attendance', cleanDocId);
        await setDoc(attRef, {
            userId,
            userName,
            date,
            status,
            ...(resolvedSiteId ? { siteId: resolvedSiteId } : {}),
            idea: idea.trim(),
            timestamp: serverTimestamp()
        }, { merge: true });

        // Streak check - if marked as 'P' for today, update streak
        const today = getLocalDateString();
        if (date === today && status === 'P') {
            await updateOrCreateStreak(userId, userName);
        }

        log.log(`Attendance successfully marked for user ${userName} on ${date} as ${status}`);
        return true;
    } catch (error) {
        log.error('Error marking attendance for date:', error);
        return false;
    }
};

export const markAttendance = async (userId: string, userName: string, idea: string): Promise<boolean> => {
    return markAttendanceForDate(userId, userName, getLocalDateString(), 'P', idea);
};

/**
 * Records daily shift attendance points via secure server callable recordDailyStreakServer (UDF-AUD-16 & UDF-AUD-112).
 * Prevents client-side point manipulation and verifies points have not already been credited today.
 */
export const recordAttendancePoints = async (
    userId: string, 
    userName: string
): Promise<{ success: boolean; pointsAdded?: number; alreadyRecorded?: boolean }> => {
    try {
        const recordStreakFn = httpsCallable<
            { userId: string; userName: string; action: string; isAttendanceCheckIn: boolean },
            { success: boolean; streak: any }
        >(functions, 'recordDailyStreakServer');
        const res = await recordStreakFn({ userId, userName, action: 'attendance', isAttendanceCheckIn: true });
        if (res.data?.streak) {
            const alreadyRecorded = res.data.streak.alreadyRecordedAttendanceToday === true;
            log.log(`Server attendance points processed for ${userName}: total pts=${res.data.streak.points}, alreadyRecorded=${alreadyRecorded}`);
            return {
                success: true,
                pointsAdded: alreadyRecorded ? 0 : 5,
                alreadyRecorded
            };
        }
        return { success: true };
    } catch (serverErr) {
        log.error('Server recordDailyStreakServer failed to record attendance points:', serverErr);
        return { success: false };
    }
};

// 3. COMPLAINT & GRIEVANCE SERVICES
export interface ComplaintItem {
    id: string;
    userId: string;
    userName: string;
    text: string;
    timestamp: any;
    status: 'pending' | 'in-review' | 'resolved' | 'dismissed';
    priority?: 'low' | 'normal' | 'high' | 'urgent';
    siteId?: string;
    siteName?: string;
    resolvedBy?: string;
    resolutionNotes?: string;
    resolvedAt?: any;
}

export const submitComplaint = async (
    userId: string, 
    userName: string, 
    text: string, 
    priority: 'low' | 'normal' | 'high' | 'urgent' = 'normal',
    siteId?: string,
    siteName?: string
): Promise<boolean> => {
    try {
        let finalSiteId = siteId || '';
        let finalSiteName = siteName || '';

        // If site is not provided, look up from employee record including Form Builder UUID 52ae217b-2602-4337-a1cd-a1f9bd36a4b0 (UDF-AUD-167)
        if (!finalSiteId && userId) {
            try {
                const { resolveEmployeeDoc } = await import('./employeeService');
                const emp = await resolveEmployeeDoc(userId);
                if (emp?.data) {
                    const eData: any = emp.data;
                    const siteUuid = '52ae217b-2602-4337-a1cd-a1f9bd36a4b0';
                    finalSiteId = eData.currentSiteId ||
                        eData.siteId ||
                        eData.formData?.[siteUuid] ||
                        eData.data?.[siteUuid] ||
                        eData.profileData?.[siteUuid] ||
                        eData[siteUuid] ||
                        '';
                    finalSiteName = eData.siteName || eData.unit || '';
                }
            } catch (_) {}
        }

        await addDoc(collection(db, 'complaints'), {
            userId,
            userName,
            text: text.trim(),
            timestamp: serverTimestamp(),
            status: 'pending',
            priority,
            siteId: finalSiteId,
            siteName: finalSiteName
        });
        log.log(`Complaint submitted by ${userName}`);
        return true;
    } catch (error) {
        log.error('Error submitting complaint:', error);
        return false;
    }
};

export const subscribeToComplaints = (
    callback: (complaints: ComplaintItem[]) => void,
    allowedSiteIds?: string[],
    limitCount: number = 100,
    onError?: (error: any) => void
): (() => void) => {
    if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
        callback([]);
        return () => {};
    }
    if (allowedSiteIds && allowedSiteIds.length > 0) {
        const chunks: string[][] = [];
        for (let i = 0; i < allowedSiteIds.length; i += 10) {
            chunks.push(allowedSiteIds.slice(i, i + 10));
        }
        const perChunk = new Map<number, ComplaintItem[]>();
        const unsubs = chunks.map((chunk, idx) => {
            const q = query(collection(db, 'complaints'), where('siteId', 'in', chunk), limit(limitCount));
            return onSnapshot(q, (snapshot) => {
                perChunk.set(idx, snapshot.docs.map(d => ({ id: d.id, ...(d.data() as Omit<ComplaintItem, 'id'>) })));
                const merged: ComplaintItem[] = [];
                const seen = new Set<string>();
                perChunk.forEach(list => list.forEach(item => {
                    if (!seen.has(item.id)) { seen.add(item.id); merged.push(item); }
                }));
                merged.sort((a: any, b: any) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0));
                callback(merged.slice(0, limitCount));
            }, (error) => {
                log.error('Error in scoped complaints subscription:', error);
                onError?.(error);
            });
        });
        return () => unsubs.forEach(u => u());
    }
    const q = query(collection(db, 'complaints'), orderBy('timestamp', 'desc'), limit(limitCount));
    return onSnapshot(q, (snapshot) => {
        const complaints: ComplaintItem[] = snapshot.docs.map(d => ({
            id: d.id,
            ...(d.data() as Omit<ComplaintItem, 'id'>)
        }));
        callback(complaints);
    }, (error) => {
        log.error('Error in complaints subscription:', error);
        onError?.(error);
    });
};

export const updateComplaintStatus = async (
    complaintId: string, 
    status: 'pending' | 'in-review' | 'resolved' | 'dismissed',
    resolvedBy?: string,
    resolutionNotes?: string
): Promise<boolean> => {
    try {
        const docRef = doc(db, 'complaints', complaintId);
        const updates: any = {
            status,
            updatedAt: serverTimestamp()
        };
        if (resolvedBy) updates.resolvedBy = resolvedBy;
        if (resolutionNotes !== undefined) updates.resolutionNotes = resolutionNotes;
        if (status === 'resolved' || status === 'dismissed') {
            updates.resolvedAt = serverTimestamp();
        }
        await updateDoc(docRef, updates);
        return true;
    } catch (error) {
        log.error('Error updating complaint status:', error);
        return false;
    }
};

export const deleteComplaint = async (complaintId: string): Promise<boolean> => {
    try {
        await deleteDoc(doc(db, 'complaints', complaintId));
        return true;
    } catch (error) {
        log.error('Error deleting complaint:', error);
        return false;
    }
};

// 4. REWARD REDEMPTION SERVICES
export interface RewardRedemptionItem {
    id: string;
    userId: string;
    userName: string;
    rewardTitle: string;
    pointsSpent: number;
    timestamp: any;
    status: 'pending' | 'fulfilled' | 'rejected';
    fulfilledBy?: string;
    fulfillmentNotes?: string;
    fulfilledAt?: any;
}

export const createRewardRedemption = async (
    userId: string,
    userName: string,
    rewardTitle: string,
    pointsSpent: number
): Promise<boolean> => {
    // 1. Route strictly and atomically through server function (UDF-AUD-273)
    try {
        const redeemFn = httpsCallable<{ userId: string; userName: string; rewardTitle: string; pointsSpent: number }, { success: boolean; voucherCode?: string; remainingPoints?: number }>(functions, 'redeemRewardServer');
        const res = await redeemFn({ userId, userName, rewardTitle, pointsSpent });
        if (res.data?.success) {
            log.log(`Reward redemption created via server for ${userName}: ${rewardTitle} (${pointsSpent} pts, voucher: ${res.data.voucherCode})`);
            return true;
        }
        return false;
    } catch (serverErr: any) {
        log.error('Server redeemRewardServer failed:', serverErr?.message || serverErr);
        // UDF-AUD-273: NEVER attempt client-side fallback deduction! Client deduction followed by addDoc fails firestore.rules
        // and burns employee points with no voucher!
        return false;
    }
};

export const subscribeToRewardRedemptions = (
    callback: (redemptions: RewardRedemptionItem[]) => void,
    allowedSiteIds?: string[],
    limitCount: number = 100,
    onError?: (error: any) => void
): (() => void) => {
    if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
        callback([]);
        return () => {};
    }
    if (allowedSiteIds && allowedSiteIds.length > 0) {
        const chunks: string[][] = [];
        for (let i = 0; i < allowedSiteIds.length; i += 10) {
            chunks.push(allowedSiteIds.slice(i, i + 10));
        }
        const perChunk = new Map<number, RewardRedemptionItem[]>();
        const unsubs = chunks.map((chunk, idx) => {
            const q = query(collection(db, 'reward_redemptions'), where('siteId', 'in', chunk), limit(limitCount));
            return onSnapshot(q, (snapshot) => {
                perChunk.set(idx, snapshot.docs.map(d => ({ id: d.id, ...(d.data() as Omit<RewardRedemptionItem, 'id'>) })));
                const merged: RewardRedemptionItem[] = [];
                const seen = new Set<string>();
                perChunk.forEach(list => list.forEach(item => {
                    if (!seen.has(item.id)) { seen.add(item.id); merged.push(item); }
                }));
                merged.sort((a: any, b: any) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0));
                callback(merged.slice(0, limitCount));
            }, (error) => {
                log.error('Error in scoped reward redemptions subscription:', error);
                onError?.(error);
            });
        });
        return () => unsubs.forEach(u => u());
    }
    const q = query(collection(db, 'reward_redemptions'), orderBy('timestamp', 'desc'), limit(limitCount));
    return onSnapshot(q, (snapshot) => {
        const redemptions: RewardRedemptionItem[] = snapshot.docs.map(d => ({
            id: d.id,
            ...(d.data() as Omit<RewardRedemptionItem, 'id'>)
        }));
        callback(redemptions);
    }, (error) => {
        log.error('Error in reward redemptions subscription:', error);
        onError?.(error);
    });
};

export const updateRewardRedemptionStatus = async (
    redemptionId: string,
    status: 'pending' | 'fulfilled' | 'rejected',
    fulfilledBy?: string,
    fulfillmentNotes?: string
): Promise<boolean> => {
    if (status === 'pending') {
        log.warn('[engagementService] Reverting redemption back to pending is not permitted.');
        return false;
    }
    try {
        // #457: Atomic server-enforced status transition and one-time point refund
        const updateFn = httpsCallable<
            { redemptionId: string; status: 'fulfilled' | 'rejected'; fulfillmentNotes?: string },
            { success: boolean }
        >(functions, 'updateRewardRedemptionServer');
        const res = await updateFn({
            redemptionId,
            status,
            ...(fulfillmentNotes !== undefined ? { fulfillmentNotes } : {})
        });
        return Boolean(res.data?.success);
    } catch (error) {
        log.error('Error updating reward redemption status:', error);
        return false;
    }
};

// 7. BUSINESS CONTACT INQUIRIES SERVICES
export interface ContactInquiryItem {
    id: string;
    name: string;
    email: string;
    phone: string;
    subject?: string;
    message: string;
    timestamp: any;
    status?: 'new' | 'contacted' | 'closed';
    notes?: string;
    updatedAt?: any;
    updatedBy?: string;
}

export const subscribeToContactInquiries = (
    callback: (inquiries: ContactInquiryItem[]) => void,
    limitCount: number = 100
): (() => void) => {
    const q = query(collection(db, 'contact_messages'), orderBy('timestamp', 'desc'), limit(limitCount));
    return onSnapshot(q, (snapshot) => {
        const inquiries: ContactInquiryItem[] = snapshot.docs.map(d => ({
            id: d.id,
            status: d.data().status || 'new',
            ...(d.data() as Omit<ContactInquiryItem, 'id' | 'status'>)
        }));
        callback(inquiries);
    }, (error) => {
        log.error('Error in contact inquiries subscription:', error);
    });
};

export const updateContactInquiryStatus = async (
    inquiryId: string,
    status: 'new' | 'contacted' | 'closed',
    notes?: string,
    updatedBy?: string
): Promise<boolean> => {
    try {
        const docRef = doc(db, 'contact_messages', inquiryId);
        const updates: any = {
            status,
            updatedAt: serverTimestamp()
        };
        if (notes !== undefined) updates.notes = notes;
        if (updatedBy) updates.updatedBy = updatedBy;
        await updateDoc(docRef, updates);
        return true;
    } catch (error) {
        log.error('Error updating contact inquiry status:', error);
        return false;
    }
};

export const deleteContactInquiry = async (inquiryId: string): Promise<boolean> => {
    try {
        await deleteDoc(doc(db, 'contact_messages', inquiryId));
        return true;
    } catch (error) {
        log.error('Error deleting contact inquiry:', error);
        return false;
    }
};


