import log from "@/src/utils/logger";

import { db, functions } from '../firebase/config';
import { doc, getDoc, setDoc, runTransaction } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { Site, SubUnit } from '../../types';
import { logSystemAction } from './auditService';
import { dedupConfigFetch, getCachedConfig, invalidateConfigCache, setCachedConfig } from './configCache';

const SETTINGS_COLLECTION = 'settings';
const SITES_DOC_ID = 'sites';

/**
 * Recursively strips undefined values from an object so Firestore doesn't reject it.
 */
const stripUndefined = (obj: any): any => {
    if (Array.isArray(obj)) return obj.map(stripUndefined);
    if (obj !== null && typeof obj === 'object') {
        return Object.fromEntries(
            Object.entries(obj)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => [k, stripUndefined(v)])
        );
    }
    return obj;
};

/**
 * Updates allowed operational details for a single site via updateSiteInfoServer (UDF-AUD-494).
 */
export const updateSiteDetails = async (
    siteId: string,
    updates: {
        name?: string;
        location?: string;
        address?: string;
        googleMapsLink?: string;
        contactNumber?: string;
        allowedDesignations?: string[];
        subUnits?: SubUnit[];
    }
): Promise<Site> => {
    try {
        const cleanedUpdates = stripUndefined(updates);
        const fn = httpsCallable<
            { siteId: string; updates: Record<string, any> },
            { success: boolean; site: Site }
        >(functions, 'updateSiteInfoServer');
        const res = await fn({ siteId, updates: cleanedUpdates });
        const updatedSite = res.data?.site;
        if (!updatedSite) {
            throw new Error("Updated site payload was not returned by server.");
        }

        const cachedSites = getCachedConfig<Site[]>('sites');
        if (Array.isArray(cachedSites)) {
            const nextSites = cachedSites.map(s => s.id === updatedSite.id ? updatedSite : s);
            setCachedConfig('sites', nextSites);
        } else {
            invalidateConfigCache('sites');
        }
        log.log(`Updated site details for ${siteId}`);
        return updatedSite;
    } catch (error) {
        console.error("Error updating site details:", error);
        throw error;
    }
};

// #570: Merge changes against the fresh transaction snapshot by site ID so concurrent edits/additions are not lost
export const saveAllSites = async (sites: Site[]): Promise<void> => {
    const sitesRef = doc(db, SETTINGS_COLLECTION, SITES_DOC_ID);
    const cleanedSites = stripUndefined(sites);
    let mergedSites: Site[] = cleanedSites;
    await runTransaction(db, async (tx) => {
        const snap = await tx.get(sitesRef);
        const existingSites: Site[] = snap.exists() && Array.isArray(snap.data()?.sites) ? snap.data().sites : [];
        const byId = new Map<string, Site>(existingSites.filter(s => s && s.id).map(s => [s.id, s]));
        cleanedSites.forEach(s => {
            if (!s || !s.id) return;
            const existing = byId.get(s.id);
            byId.set(s.id, existing ? { ...existing, ...s } : s);
        });
        mergedSites = Array.from(byId.values());
        tx.set(sitesRef, { sites: mergedSites }, { merge: true });
    });
    setCachedConfig('sites', mergedSites);
    await logSystemAction('UPDATE', 'SITES', `Updated sites portfolio configuration (${mergedSites.length} sites total)`);
};

export const getSiteById = async (siteId: string): Promise<Site | undefined> => {
    const sites = await getSites();
    return sites.find(s => s.id === siteId);
}

export const getSites = async (): Promise<Site[]> => {
    return dedupConfigFetch<Site[]>('sites', async () => {
        const sitesRef = doc(db, SETTINGS_COLLECTION, SITES_DOC_ID);
        const snap = await getDoc(sitesRef);
        if (!snap.exists()) return [];
        return (snap.data().sites as Site[]) || [];
    });
};
