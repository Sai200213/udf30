import log from "@/src/utils/logger";
import { db } from '../firebase/config';
import { doc, onSnapshot, setDoc, getDoc, updateDoc, collection, query, getDocs, writeBatch, deleteDoc, orderBy, limit } from 'firebase/firestore';
import { Role, Site, WorkflowConfig, PortalConfig } from '../../types';
import { logSystemAction } from './auditService';
import { defaultFormSections } from '../constants/defaults';
import { saveAllSites } from './siteService';
import {
    dedupConfigFetch,
    invalidateConfigCache,
    setCachedConfig,
    subscribeCachedConfig
} from './configCache';

export const SETTINGS_COLLECTION = 'settings';
const ROLES_DOC_ID = 'roles';
const SITES_DOC_ID = 'sites';
const WORKFLOWS_DOC_ID = 'workflows';
const PORTAL_CONFIG_DOC_ID = 'portal_config';
const LEAVE_POLICY_DOC_ID = 'leave_policy';

const FORM_SECTIONS_DOC_ID = 'form_sections';
const EDITABLE_FIELDS_DOC_ID = 'editable_fields';
const STAFF_COLLECTION_ID = 'staff_accounts';
const ROLES_COLLECTION = 'roles';
function convertToRole(doc: any): Role {
    const data = doc.data();
    return {
        id: data.id || doc.id,
        name: data.name,
        permissions: data.permissions || [],
        isDisabled: data.isDisabled || false,
        visibleMasterListFields: data.visibleMasterListFields || [],
        fieldVisibility: data.fieldVisibility || {},
        onboardingFieldVisibility: data.onboardingFieldVisibility || {},
        allowedPrefillFieldIds: data.allowedPrefillFieldIds || []
    };
}


// ... (existing constants)

const normalizeFormSections = (rawSections: any[]): any[] => {
    let sections = Array.isArray(rawSections) && rawSections.length > 0 ? rawSections : defaultFormSections;
    // Ensure Job Details has Unit or Facility before Post of Apply without order collisions (UDF-AUD-65)
    sections = sections.map((s: any) => {
        if ((s.name === 'Job Details' || s.id === 'eb4bf8a6-a8bd-4563-817d-792716e6474c') && Array.isArray(s.fields)) {
            const unitField = s.fields.find((f: any) => f.id === '52ae217b-2602-4337-a1cd-a1f9bd36a4b0' || f.label === 'Unit or Facility');
            const postField = s.fields.find((f: any) => f.id === 'db307195-cf54-4a6e-9056-f3974b050c4d' || f.label === 'Post of Apply' || f.label === 'Designation');
            if (unitField && postField) {
                const otherFields = s.fields.filter((f: any) => f !== unitField && f !== postField);
                const orderedFields = [unitField, postField, ...otherFields].map((f: any, idx: number) => ({
                    ...f,
                    order: idx + 1
                }));
                return { ...s, fields: orderedFields };
            }
        }
        return s;
    });
    return sections;
};

export const getFormSectionsOnce = async (): Promise<any[]> => {
    return dedupConfigFetch<any[]>('form_sections', async () => {
        const snap = await getDoc(doc(db, SETTINGS_COLLECTION, FORM_SECTIONS_DOC_ID));
        if (snap.exists()) {
            return normalizeFormSections(snap.data().sections || []);
        }
        return defaultFormSections;
    });
};

// --- Form Sections (Form Builder) ---
export const subscribeToFormSections = (callback: (sections: any[]) => void) => {
    return subscribeCachedConfig<any[]>(
        'form_sections',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, FORM_SECTIONS_DOC_ID));
            if (snap.exists()) {
                return normalizeFormSections(snap.data().sections || []);
            }
            return defaultFormSections;
        },
        defaultFormSections
    );
};

export const updateFormSections = async (sections: any[]) => {
    log.log("Saving form sections to Firestore:", sections);
    await setDoc(doc(db, SETTINGS_COLLECTION, FORM_SECTIONS_DOC_ID), { sections });
    setCachedConfig('form_sections', normalizeFormSections(sections));
    await logSystemAction('UPDATE', 'SYSTEM', `Updated onboarding form builder layout (${sections.length} sections)`);
};

// --- Editable Fields (Account Updates Config) ---
export const subscribeToEditableFields = (callback: (ids: string[]) => void) => {
    return subscribeCachedConfig<string[]>(
        'editable_fields',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, EDITABLE_FIELDS_DOC_ID));
            return snap.exists() ? (snap.data().ids || []) : [];
        },
        []
    );
};

export const updateEditableFields = async (ids: string[]) => {
    await setDoc(doc(db, SETTINGS_COLLECTION, EDITABLE_FIELDS_DOC_ID), { ids });
    setCachedConfig('editable_fields', ids);
    await logSystemAction('UPDATE', 'SYSTEM', `Updated employee editable self-service fields (${ids.length} fields)`);
};

// --- Roles ---

export const subscribeToRoles = (callback: (roles: Role[]) => void) => {
    return subscribeCachedConfig<Role[]>(
        'roles',
        callback,
        async () => {
            const snap = await getDocs(query(collection(db, ROLES_COLLECTION), limit(500)));
            return snap.docs.map(d => convertToRole(d));
        }
    );
};

export const updateRoles = async (roles: Role[]) => {
    log.log("Syncing roles to dedicated 'roles' collection...");
    const batch = writeBatch(db);

    // 1. Get all existing roles in the collection to handle deletions
    const snap = await getDocs(query(collection(db, ROLES_COLLECTION), limit(500)));
    const existingIds = snap.docs.map(d => d.id);
    const newIds = roles.map(r => r.id);

    // 2. Add or Update roles
    roles.forEach(role => {
        const roleRef = doc(db, ROLES_COLLECTION, role.id);
        batch.set(roleRef, { ...role });
    });

    // 3. Handle Deletions (roles removed from the UI list)
    existingIds.forEach(id => {
        if (!newIds.includes(id)) {
            const roleRef = doc(db, ROLES_COLLECTION, id);
            batch.delete(roleRef);
        }
    });

    await batch.commit();
    log.log("Roles successfully synced.");

    // Optional: Still update the legacy document for one version as backup
    await setDoc(doc(db, SETTINGS_COLLECTION, ROLES_DOC_ID), { roles });
    setCachedConfig('roles', roles);
    await logSystemAction('UPDATE', 'ROLES', `Synced roles list (${roles.length} roles total)`);
};

// --- Sites ---
export const subscribeToSites = (callback: (sites: Site[]) => void) => {
    return subscribeCachedConfig<Site[]>(
        'sites',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, SITES_DOC_ID));
            return snap.exists() ? (snap.data().sites || []) : [];
        },
        []
    );
};

export const updateSites = async (sites: Site[]) => {
    // Atomically save and clean site records to prevent document corruption (UDF-AUD-271)
    await saveAllSites(sites);
};

// --- Workflow Configs ---
export const subscribeToWorkflows = (callback: (configs: WorkflowConfig[]) => void) => {
    return subscribeCachedConfig<WorkflowConfig[]>(
        'workflows',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, WORKFLOWS_DOC_ID));
            return snap.exists() ? (snap.data().configs || []) : [];
        },
        []
    );
};

export const updateWorkflows = async (configs: WorkflowConfig[]) => {
    await setDoc(doc(db, SETTINGS_COLLECTION, WORKFLOWS_DOC_ID), { configs });
    setCachedConfig('workflows', configs);
    await logSystemAction('UPDATE', 'SYSTEM', `Updated approval workflow configurations (${configs.length} workflows)`);
};

// --- Portal Config ---
export const subscribeToPortalConfig = (callback: (config: PortalConfig | null) => void) => {
    return subscribeCachedConfig<PortalConfig | null>(
        'portal_config',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, PORTAL_CONFIG_DOC_ID));
            return snap.exists() ? (snap.data() as PortalConfig) : null;
        },
        null
    );
};

export const updatePortalConfig = async (config: PortalConfig) => {
    await setDoc(doc(db, SETTINGS_COLLECTION, PORTAL_CONFIG_DOC_ID), config);
    setCachedConfig('portal_config', config);
    await logSystemAction('UPDATE', 'SETTINGS', `Updated global portal settings and resource limits`);
};

// #556: Partial update strictly for BGV_CONFIGURE_FIELDS users (touches only bgvConfig & updatedAt)
export const updateBgvPortalConfig = async (bgvConfig: NonNullable<PortalConfig['bgvConfig']>) => {
    await setDoc(
        doc(db, SETTINGS_COLLECTION, PORTAL_CONFIG_DOC_ID),
        { bgvConfig, updatedAt: new Date().toISOString() },
        { merge: true }
    );
    await logSystemAction('UPDATE', 'SETTINGS', `Updated BGV dossier extraction fields (${bgvConfig.extractedFieldIds?.length || 0} fields)`);
};

// --- Leave Policy ---
export const subscribeToLeavePolicy = (callback: (policy: any | null) => void) => {
    return subscribeCachedConfig<any | null>(
        'leave_policy',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, LEAVE_POLICY_DOC_ID));
            return snap.exists() ? snap.data() : null;
        },
        null
    );
};

export const updateLeavePolicy = async (policy: any) => {
    await setDoc(doc(db, SETTINGS_COLLECTION, LEAVE_POLICY_DOC_ID), policy);
    setCachedConfig('leave_policy', policy);
    await logSystemAction('UPDATE', 'LEAVES', `Updated organization leave policy`);
};

// --- Staff Users (Collection-based) ---
export const subscribeToStaffUsers = (callback: (users: any[]) => void) => {
    return subscribeCachedConfig<any[]>(
        'staff_accounts',
        callback,
        async () => {
            const snap = await getDocs(query(collection(db, STAFF_COLLECTION_ID), limit(500)));
            return snap.docs.map(d => ({
                ...d.data(),
                id: d.id
            }));
        },
        []
    );
};

/** Recursively strips `undefined` properties before writing to Firestore. */
function stripUndefinedFields<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.filter(v => v !== undefined).map(v => stripUndefinedFields(v)) as unknown as T;
    }
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
        const cleaned: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) {
            if (v !== undefined) {
                cleaned[k] = stripUndefinedFields(v);
            }
        }
        return cleaned as T;
    }
    return value;
}

export const updateStaffUsers = async (users: any[]) => {
    // Phase 1 (#3): Direct staff_accounts writes are SuperAdmin-only bootstrap; fail fast otherwise.
    const { auth } = await import('../firebase/config');
    const tokenRes = await auth.currentUser?.getIdTokenResult();
    if (tokenRes?.claims?.isSuperAdmin !== true) {
        throw new Error('Staff account updates must be performed via server functions (SuperAdmin only for initial seeding).');
    }
    // Use writeBatch for atomicity and speed (up to 500 ops per batch)
    const BATCH_LIMIT = 490;
    const validUsers = users.filter(u => u.id);

    for (let i = 0; i < validUsers.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        const chunk = validUsers.slice(i, i + BATCH_LIMIT);
        chunk.forEach(user => {
            batch.set(doc(db, STAFF_COLLECTION_ID, user.id), stripUndefinedFields(user), { merge: true });
        });
        await batch.commit();
    }
    invalidateConfigCache('staff_accounts');
};

// --- Initial Data Seeding ---
// --- Initial Data Seeding ---
export const seedInitialData = async (
    defaultRoles: Role[],
    defaultSites: Site[],
    defaultWorkflows: WorkflowConfig[],
    defaultPortalConfig: PortalConfig,
    defaultLeavePolicy: any,
    defaultStaff: any[],
    defaultSections: any[],
    defaultEditableFields: string[]
) => {
    try {
        const rolesColSnap = await getDocs(query(collection(db, ROLES_COLLECTION), limit(1)));
        if (rolesColSnap.empty) {
            await updateRoles(defaultRoles);
            log.log("Seeded Roles");
        }

        const [sitesSnap, workflowsSnap, configSnap, policySnap, sectionsSnap, fieldsSnap] = await Promise.all([
            getDoc(doc(db, SETTINGS_COLLECTION, SITES_DOC_ID)),
            getDoc(doc(db, SETTINGS_COLLECTION, WORKFLOWS_DOC_ID)),
            getDoc(doc(db, SETTINGS_COLLECTION, PORTAL_CONFIG_DOC_ID)),
            getDoc(doc(db, SETTINGS_COLLECTION, LEAVE_POLICY_DOC_ID)),
            getDoc(doc(db, SETTINGS_COLLECTION, FORM_SECTIONS_DOC_ID)),
            getDoc(doc(db, SETTINGS_COLLECTION, EDITABLE_FIELDS_DOC_ID))
        ]);

        const seedTasks: Promise<any>[] = [];
        if (!sitesSnap.exists()) seedTasks.push(updateSites(defaultSites).then(() => log.log("Seeded Sites")));
        if (!workflowsSnap.exists()) seedTasks.push(updateWorkflows(defaultWorkflows).then(() => log.log("Seeded Workflows")));
        if (!configSnap.exists()) seedTasks.push(updatePortalConfig(defaultPortalConfig).then(() => log.log("Seeded Portal Config")));
        if (!policySnap.exists()) seedTasks.push(updateLeavePolicy(defaultLeavePolicy).then(() => log.log("Seeded Leave Policy")));
        if (!sectionsSnap.exists()) seedTasks.push(updateFormSections(defaultSections).then(() => log.log("Seeded Form Sections")));
        if (!fieldsSnap.exists()) seedTasks.push(updateEditableFields(defaultEditableFields).then(() => log.log("Seeded Editable Fields")));
        if (Array.isArray(defaultStaff) && defaultStaff.length > 0) {
            seedTasks.push(
                getDocs(query(collection(db, STAFF_COLLECTION_ID), limit(1))).then((staffSnap) => {
                    if (staffSnap.empty) {
                        return updateStaffUsers(defaultStaff).then(() => log.log("Seeded Default Staff"));
                    }
                })
            );
        }
        await Promise.all(seedTasks);
    } catch (error) {
        log.error("Error seeding initial data:", error);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY PROFILE CLAIM — Settings & Imports
// ─────────────────────────────────────────────────────────────────────────────

const LEGACY_CONFIG_DOC_ID = 'legacy_claim_config';
const LEGACY_IMPORTS_COLLECTION = 'legacy_employee_imports';

import { LegacyClaimConfig, LegacyImportedEmployee } from '../../types';

/** Subscribe to Legacy Claim Config (one-time cached fetch + local event sync) */
export const subscribeToLegacyClaimConfig = (callback: (config: LegacyClaimConfig | null) => void) => {
    return subscribeCachedConfig<LegacyClaimConfig | null>(
        'legacy_claim_config',
        callback,
        async () => {
            const snap = await getDoc(doc(db, SETTINGS_COLLECTION, LEGACY_CONFIG_DOC_ID));
            return snap.exists() ? (snap.data() as LegacyClaimConfig) : null;
        },
        null
    );
};

/** Update Legacy Claim Config */
export const updateLegacyClaimConfig = async (config: LegacyClaimConfig) => {
    await setDoc(doc(db, SETTINGS_COLLECTION, LEGACY_CONFIG_DOC_ID), config);
    setCachedConfig('legacy_claim_config', config);
};

/** Subscribe to Legacy Imported Employees (capped to prevent unbounded reads — COST-06) */
export const subscribeToLegacyImports = (callback: (imports: LegacyImportedEmployee[]) => void, maxImports: number = 150) => {
    const q = query(collection(db, LEGACY_IMPORTS_COLLECTION), orderBy('importedAt', 'desc'), limit(maxImports));
    return onSnapshot(q, (snap) => {
        const imports = snap.docs.map(d => ({
            ...d.data(),
            id: d.id,
        })) as LegacyImportedEmployee[];
        callback(imports);
    }, (error) => {
        console.error("Error subscribing to legacy imports:", error);
    });
};

/** Bulk upload legacy employees from parsed CSV/Excel (#498: capped at 450 & validates doc IDs) */
export const bulkUploadLegacyImports = async (rows: LegacyImportedEmployee[]) => {
    const BATCH_LIMIT = 450;
    for (let i = 0; i < rows.length; i += BATCH_LIMIT) {
        const batch = writeBatch(db);
        const chunk = rows.slice(i, i + BATCH_LIMIT);
        chunk.forEach(row => {
            const rawId = typeof row.id === 'string' ? row.id.trim() : '';
            const safeId = rawId && !rawId.includes('/') && !rawId.includes('..') && rawId.length <= 128 ? rawId : '';
            const ref = safeId ? doc(db, LEGACY_IMPORTS_COLLECTION, safeId) : doc(collection(db, LEGACY_IMPORTS_COLLECTION));
            batch.set(ref, { ...row, id: ref.id });
        });
        await batch.commit();
    }
};

/** Delete a single legacy import */
export const deleteLegacyImport = async (id: string) => {
    await deleteDoc(doc(db, LEGACY_IMPORTS_COLLECTION, id));
};

/** Update a single legacy import record */
export const updateLegacyImport = async (id: string, data: Partial<LegacyImportedEmployee>) => {
    await updateDoc(doc(db, LEGACY_IMPORTS_COLLECTION, id), data);
};

/** Clear all legacy imports in bounded batches (L-05) */
export const clearAllLegacyImports = async () => {
    const BATCH_LIMIT = 490;
    while (true) {
        const snap = await getDocs(query(collection(db, LEGACY_IMPORTS_COLLECTION), limit(BATCH_LIMIT)));
        if (snap.empty) break;
        const batch = writeBatch(db);
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        if (snap.size < BATCH_LIMIT) break;
    }
};
