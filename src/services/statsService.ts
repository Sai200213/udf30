import log from "@/src/utils/logger";

import { db } from '../firebase/config';
import { doc, getDoc, setDoc, collection, getCountFromServer, query, where } from 'firebase/firestore';

const SETTINGS_COLLECTION = 'settings';
const STATS_DOC_ID = 'public_stats';
const EMPLOYEES_COLLECTION = 'employees';

export interface PublicStats {
    totalEmployees: number;
    lastUpdated: string;
}

export const getPublicStats = async (): Promise<PublicStats> => {
    try {
        const docRef = doc(db, SETTINGS_COLLECTION, STATS_DOC_ID);
        const snap = await getDoc(docRef);
        if (snap.exists()) {
            return snap.data() as PublicStats;
        }
        return { totalEmployees: 0, lastUpdated: new Date().toISOString() };
    } catch (error) {
        console.error("Error fetching public stats:", error);
        return { totalEmployees: 0, lastUpdated: new Date().toISOString() };
    }
};

export const updatePublicStats = async (): Promise<void> => {
    // Only administrators or scheduled triggers with SETTINGS_MANAGE permission can update settings/public_stats
    try {
        // P4-APP-01: Subtract relieved & deleted without double-subtracting docs that have BOTH isRelieved && isDeleted
        const empColl = collection(db, EMPLOYEES_COLLECTION);
        const qActive = query(empColl, where("isActive", "==", true));
        const qRelievedStillActive = query(empColl, where("isActive", "==", true), where("isRelieved", "==", true));
        const qDeletedStillActive = query(empColl, where("isActive", "==", true), where("isDeleted", "==", true));
        const qBothRelievedAndDeleted = query(empColl, where("isActive", "==", true), where("isRelieved", "==", true), where("isDeleted", "==", true));

        const [activeSnap, relievedSnap, deletedSnap, bothSnap] = await Promise.all([
            getCountFromServer(qActive),
            getCountFromServer(qRelievedStillActive).catch(() => null),
            getCountFromServer(qDeletedStillActive).catch(() => null),
            getCountFromServer(qBothRelievedAndDeleted).catch(() => null)
        ]);
        const rawActive = activeSnap.data().count;
        const excludedCount = (relievedSnap?.data().count || 0) + (deletedSnap?.data().count || 0) - (bothSnap?.data().count || 0);
        const count = Math.max(0, rawActive - Math.max(0, excludedCount));

        const stats: PublicStats = {
            totalEmployees: count,
            lastUpdated: new Date().toISOString()
        };

        await setDoc(doc(db, SETTINGS_COLLECTION, STATS_DOC_ID), stats, { merge: true });
        log.log("Public stats updated:", stats);

    } catch (error: any) {
        if (error?.code === 'permission-denied' || error?.message?.includes('permission')) {
            log.debug("Public stats update skipped: caller lacks SETTINGS_MANAGE permissions.");
        } else {
            console.warn("Error updating public stats:", error);
        }
    }
};
