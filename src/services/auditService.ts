import { db, auth, functions } from '../firebase/config';
import {
    collection,
    doc,
    setDoc,
    query,
    orderBy,
    onSnapshot,
    limit,
    startAfter,
    getDocs,
    serverTimestamp,
    Timestamp,
    deleteDoc,
    updateDoc,
    where,
    QueryConstraint,
    QueryDocumentSnapshot,
    DocumentData
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { AuditLogEntry } from '../../types';

const AUDIT_LOGS_COLLECTION = 'audit_logs';

/** Generate a unique ID to avoid Firestore SDK retry collisions with addDoc */
const generateUniqueId = (): string => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const timestamp = Date.now().toString(36);
    let result = timestamp + '_';
    for (let i = 0; i < 12; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
};

// CLOUD-6: Server-Enforced Audit Event Callable
export const logClientAuditEvent = async (params: {
    action: string;
    module: string;
    details: string;
    targetId?: string;
    actorNameOverride?: string;
}): Promise<{ success: boolean; logId?: string }> => {
    const fn = httpsCallable<any, any>(functions, 'logClientAuditEvent');
    const res = await fn(params);
    return res.data;
};

export const logSystemAction = async (
    actionType: 'CREATE' | 'UPDATE' | 'DELETE' | 'STATUS_CHANGE' | 'APPROVAL' | 'REJECTION' | 'LOGIN' | 'LOGOUT' | 'SUBMIT' | 'EXPORT',
    targetModule: 'SITES' | 'STAFF' | 'ROLES' | 'LEAVES' | 'EMPLOYEES' | 'SYSTEM' | 'AUTH' | 'SUBMISSION' | 'BGV' | 'INVITES' | 'DISCIPLINARY' | 'SETTINGS',
    details: string,
    actorOverride?: { id: string; name: string },
    targetId?: string
) => {
    try {
        const currentUser = auth.currentUser;
        // Safeguard: audit_logs is strictly reserved for authenticated staff/admin actions.
        // Public/guest candidate and employee actions are tracked directly in their respective
        // collections or server-side triggers to prevent unauthorized writes and 403 console noise.
        if (!currentUser || currentUser.isAnonymous || actorOverride?.id === 'guest') {
            return;
        }
        const tokenRes = await currentUser.getIdTokenResult();
        if (tokenRes.claims?.isAdmin !== true && tokenRes.claims?.isSuperAdmin !== true) {
            return;
        }

        const formattedDetails = actorOverride?.name && !details.includes(actorOverride.name)
            ? `${details} [by ${actorOverride.name}]`
            : details;

        // CLOUD-6: Route through server-enforced callable that stamps verified UID, IP, and timestamp (UDF-AUD-160)
        await logClientAuditEvent({
            action: actionType,
            module: targetModule,
            details: formattedDetails,
            targetId: targetId || (actorOverride && currentUser.uid === actorOverride.id ? undefined : targetId),
            actorNameOverride: actorOverride?.name
        });
    } catch (error) {
        console.warn("Audit log notice (server callable):", error);
    }
};

export interface AuditLogQueryFilter {
    actorId?: string;
    targetModule?: string;
    startDate?: string; // YYYY-MM-DD
    endDate?: string;   // YYYY-MM-DD
}

export interface AuditLogPaginationMeta {
    lastDoc: QueryDocumentSnapshot<DocumentData> | null;
    hasMore: boolean;
}

const mapAuditLogDoc = (docSnap: QueryDocumentSnapshot<DocumentData>): AuditLogEntry => {
    const data = docSnap.data();
    const ts = data.timestamp as Timestamp;
    return {
        id: docSnap.id,
        actionType: data.actionType || data.action || 'LOG',
        targetModule: data.targetModule || data.module || data.category || 'SYSTEM',
        details: data.details || data.description || '',
        targetId: data.targetId || null,
        actorId: data.actorId || 'system',
        actorName: data.actorName || data.performedBy || data.actorEmail || 'System',
        actorRole: data.actorRole || 'Staff',
        ...data,
        timestamp: ts?.toDate ? ts.toDate().toISOString() : (data.timestamp || new Date().toISOString())
    } as AuditLogEntry;
};

const buildAuditConstraints = (
    filter: AuditLogQueryFilter | undefined,
    limitCount: number,
    cursor?: QueryDocumentSnapshot<DocumentData> | null
): QueryConstraint[] => {
    const constraints: QueryConstraint[] = [];

    if (filter?.actorId) {
        constraints.push(where('actorId', '==', filter.actorId));
    }

    if (filter?.targetModule && filter.targetModule !== 'ALL') {
        const cleanMod = filter.targetModule.trim().toUpperCase();
        if (cleanMod === 'SUBMISSION') {
            constraints.push(where('targetModule', 'in', ['SUBMISSION', 'ONBOARDING']));
        } else {
            constraints.push(where('targetModule', '==', cleanMod));
        }
    }

    if (filter?.startDate) {
        const startDt = new Date(`${filter.startDate}T00:00:00`);
        if (!isNaN(startDt.getTime())) {
            constraints.push(where('timestamp', '>=', Timestamp.fromDate(startDt)));
        }
    }

    if (filter?.endDate) {
        const endDt = new Date(`${filter.endDate}T23:59:59.999`);
        if (!isNaN(endDt.getTime())) {
            constraints.push(where('timestamp', '<=', Timestamp.fromDate(endDt)));
        }
    }

    constraints.push(orderBy('timestamp', 'desc'));
    if (cursor) {
        constraints.push(startAfter(cursor));
    }
    constraints.push(limit(limitCount));
    return constraints;
};

export const subscribeToAuditLogs = (
    callback: (logs: AuditLogEntry[], meta?: AuditLogPaginationMeta) => void,
    limitCount = 50,
    filter?: AuditLogQueryFilter,
    onError?: (err: any) => void
) => {
    // Server-side actor, module & date-range filtering with page-size probe (UDF-AUD-137, UDF-AUD-309)
    const fetchLimit = Math.max(1, limitCount);
    const q = query(
        collection(db, AUDIT_LOGS_COLLECTION),
        ...buildAuditConstraints(filter, fetchLimit + 1)
    );

    return onSnapshot(q, (snapshot) => {
        const hasMore = snapshot.docs.length > fetchLimit;
        const pageDocs = hasMore ? snapshot.docs.slice(0, fetchLimit) : snapshot.docs;
        let logs = pageDocs.map(mapAuditLogDoc);

        if (filter?.actorId) {
            logs = logs.filter(log => log.actorId === filter.actorId);
        }

        const lastDoc = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null;
        callback(logs, { lastDoc, hasMore });
    }, (error) => {
        console.error("Audit Log Subscription Error:", error);
        if (onError) onError(error);
    });
};

export const fetchMoreAuditLogs = async (
    cursor: QueryDocumentSnapshot<DocumentData>,
    pageSize = 50,
    filter?: AuditLogQueryFilter
): Promise<{ logs: AuditLogEntry[]; lastDoc: QueryDocumentSnapshot<DocumentData> | null; hasMore: boolean }> => {
    const fetchLimit = Math.max(1, pageSize);
    const q = query(
        collection(db, AUDIT_LOGS_COLLECTION),
        ...buildAuditConstraints(filter, fetchLimit + 1, cursor)
    );
    const snapshot = await getDocs(q);
    const hasMore = snapshot.docs.length > fetchLimit;
    const pageDocs = hasMore ? snapshot.docs.slice(0, fetchLimit) : snapshot.docs;
    let logs = pageDocs.map(mapAuditLogDoc);
    if (filter?.actorId) {
        logs = logs.filter(log => log.actorId === filter.actorId);
    }
    return {
        logs,
        lastDoc: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : null,
        hasMore
    };
};


