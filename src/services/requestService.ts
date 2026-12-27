import log from "@/src/utils/logger";
import { db, auth, functions } from '../firebase/config';
import { collection, doc, onSnapshot, setDoc, query, where, getDocs, limit, orderBy, startAfter, QueryConstraint, QueryDocumentSnapshot, DocumentData } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { LeaveRequest, AccountUpdateRequest, ResignationRequest, DisciplinaryAction, RequestStatus } from '../../types';
import { uploadFile } from './storageService';
import { logSystemAction } from './auditService';

// Collections
const LEAVE_REQ_COL = 'leave_requests';
const ACCOUNT_UPD_COL = 'account_updates';
const RESIGNATION_COL = 'resignations';
const DISCIPLINARY_COL = 'disciplinary_actions';

const chunkSiteIds = (siteIds: string[], size = 30): string[][] => {
    const chunks: string[][] = [];
    for (let i = 0; i < siteIds.length; i += size) {
        chunks.push(siteIds.slice(i, i + size));
    }
    return chunks;
};

/**
 * Shared capped site-scoped stream helper (COST-06 + UDF-AUD-492):
 * Chunks allowedSiteIds in slices of 30 so Firestore `in` queries work for 31+ sites
 * without falling back to full-collection scans or permission errors.
 */
function subscribeSiteScopedCollection<T extends { id: string }>(
    collectionName: string,
    callback: (items: T[]) => void,
    options: {
        allowedSiteIds?: string[];
        baseConstraints?: QueryConstraint[];
        orderByField?: string;
        globalOrderByField?: string;
        maxItems?: number;
        sortMerged?: (a: T, b: T) => number;
        logLabel?: string;
    } = {}
): () => void {
    const {
        allowedSiteIds,
        baseConstraints = [],
        orderByField,
        globalOrderByField,
        maxItems = 200,
        sortMerged,
        logLabel = collectionName
    } = options;

    const effectiveGlobalOrderField = orderByField || globalOrderByField;

    if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
        callback([]);
        return () => {};
    }

    if (allowedSiteIds && allowedSiteIds.length > 0) {
        const chunks = chunkSiteIds(allowedSiteIds, 30);
        const perChunk = new Map<number, T[]>();
        const emitMerged = () => {
            const combined = Array.from(perChunk.values()).flat();
            const unique = Array.from(new Map(combined.map(item => [item.id, item])).values());
            if (sortMerged) unique.sort(sortMerged);
            callback(unique);
        };

        const unsubs = chunks.map((chunk, idx) => {
            const chunkConstraints: QueryConstraint[] = [
                ...baseConstraints,
                where('siteId', 'in', chunk),
            ];
            // #571: Apply orderBy before limit on site-scoped streams so newest requests are never dropped
            if (orderByField) {
                chunkConstraints.push(orderBy(orderByField, 'desc'));
            }
            chunkConstraints.push(limit(maxItems));
            const q = query(collection(db, collectionName), ...chunkConstraints);
            return onSnapshot(q, (snap) => {
                perChunk.set(idx, snap.docs.map(d => ({ ...d.data(), id: d.id } as T)));
                emitMerged();
            }, (error) => {
                log.error(`Error subscribing to ${logLabel} (site chunk ${idx}):`, error);
            });
        });

        return () => unsubs.forEach(u => u());
    }

    const constraints: QueryConstraint[] = [...baseConstraints];
    if (effectiveGlobalOrderField) {
        constraints.push(orderBy(effectiveGlobalOrderField, 'desc'));
    }
    constraints.push(limit(maxItems));

    return onSnapshot(query(collection(db, collectionName), ...constraints), (snap) => {
        const items = snap.docs.map(d => ({ ...d.data(), id: d.id } as T));
        if (sortMerged && !effectiveGlobalOrderField) items.sort(sortMerged);
        log.log(`Synced ${items.length} ${logLabel}`);
        callback(items);
    }, (error) => {
        log.error(`Error subscribing to ${logLabel}:`, error);
    });
}

/**
 * Recursively scans an object or array for File instances, uploads them to Firebase Storage,
 * and replaces them with their download URLs while stripping undefined fields (UDF-AUD-91, UDF-AUD-165).
 */
async function uploadFilesInObject(obj: Record<string, any>, storagePath: string): Promise<Record<string, any>> {
  const processValue = async (val: any, keyPath: string): Promise<any> => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (val instanceof File) {
      const safeName = `${Date.now()}_${val.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const url = await uploadFile(val, `${storagePath}/${keyPath}`, safeName);
      log.log(`[Storage] ✅ Uploaded ${keyPath}: ${val.name}`);
      return url;
    }
    if (Array.isArray(val)) {
      const mapped = await Promise.all(
        val
          .map((item, idx) => (item === undefined ? Promise.resolve(undefined) : processValue(item, `${keyPath}_${idx}`)))
      );
      return mapped.filter(v => v !== undefined);
    }
    if (typeof val === 'object' && !(val instanceof Date)) {
      const cleanObj: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined) continue;
        cleanObj[k] = await processValue(v, `${keyPath}_${k}`);
      }
      return cleanObj;
    }
    return val;
  };

  const result: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    result[key] = await processValue(value, key);
  }
  return result;
}


export interface PaginatedRequestResult<T> {
    items: T[];
    lastDoc: QueryDocumentSnapshot<DocumentData> | null;
    hasMore: boolean;
}

const fetchPaginatedCollection = async <T>(
    collectionName: string,
    status: string | undefined,
    allowedSiteIds: string[] | undefined,
    pageSize = 50,
    cursorDoc: QueryDocumentSnapshot<DocumentData> | null = null
): Promise<PaginatedRequestResult<T>> => {
    if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
        return { items: [], lastDoc: null, hasMore: false };
    }

    const baseConstraints: QueryConstraint[] = [];
    if (status && status !== 'ALL') {
        baseConstraints.push(where('status', '==', status));
    }

    const fetchChunkWithFallback = async (constraints: QueryConstraint[]) => {
        try {
            const snap = await getDocs(
                query(
                    collection(db, collectionName),
                    ...constraints,
                    orderBy('submissionDate', 'desc'),
                    ...(cursorDoc ? [startAfter(cursorDoc)] : []),
                    limit(pageSize + 1)
                )
            );
            return snap;
        } catch (err: any) {
            if (err?.code === 'failed-precondition' || String(err?.message || '').toLowerCase().includes('index')) {
                return await getDocs(
                    query(
                        collection(db, collectionName),
                        ...constraints,
                        ...(cursorDoc ? [startAfter(cursorDoc)] : []),
                        limit(pageSize + 1)
                    )
                );
            }
            throw err;
        }
    };

    if (allowedSiteIds && allowedSiteIds.length > 30) {
        // Chunk into 30-site Firestore `in` queries so `canStaffViewSite` list rules always pass (UDF-AUD-492)
        const chunks: string[][] = [];
        for (let i = 0; i < allowedSiteIds.length; i += 30) {
            chunks.push(allowedSiteIds.slice(i, i + 30));
        }
        const snaps = await Promise.all(
            chunks.map(chunk => fetchChunkWithFallback([...baseConstraints, where('siteId', 'in', chunk)]))
        );
        const merged = snaps
            .flatMap(s => s.docs.map(d => ({ ...d.data(), id: d.id } as T)))
            .sort((a: any, b: any) => String(b.submissionDate || '').localeCompare(String(a.submissionDate || '')));
        return { items: merged, lastDoc: null, hasMore: false };
    }

    const scopedConstraints: QueryConstraint[] = [...baseConstraints];
    if (allowedSiteIds && allowedSiteIds.length > 0) {
        scopedConstraints.push(where('siteId', 'in', allowedSiteIds));
    }

    const snap = await fetchChunkWithFallback(scopedConstraints);
    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const items = pageDocs.map(d => ({ ...d.data(), id: d.id } as T));
    return {
        items,
        lastDoc: pageDocs.length > 0 ? pageDocs[pageDocs.length - 1] : cursorDoc,
        hasMore
    };
};

// Cursor-paginated leave requests fetcher (UDF-AUD-133)
export const fetchLeaveRequestsPage = async (
    status?: string,
    allowedSiteIds?: string[],
    pageSize = 50,
    cursorDoc: QueryDocumentSnapshot<DocumentData> | null = null
): Promise<PaginatedRequestResult<LeaveRequest>> => {
    return fetchPaginatedCollection<LeaveRequest>(LEAVE_REQ_COL, status, allowedSiteIds, pageSize, cursorDoc);
};

// Fetch leave requests by status (one-time query, capped with limit to prevent unbounded reads) (UDF-AUD-268)
export const fetchLeaveRequestsByStatus = async (status?: string, allowedSiteIds?: string[], limitCount = 200): Promise<LeaveRequest[]> => {
    const res = await fetchLeaveRequestsPage(status, allowedSiteIds, limitCount, null);
    return res.items;
};

// --- Leave Requests (Pending real-time stream scoped by site when restricted) ---
export const subscribeToLeaveRequests = (callback: (reqs: LeaveRequest[]) => void, allowedSiteIds?: string[]) => {
    return subscribeSiteScopedCollection<LeaveRequest>(LEAVE_REQ_COL, callback, {
        allowedSiteIds,
        baseConstraints: [where('status', '==', 'Pending')],
        orderByField: 'submissionDate',
        sortMerged: (a, b) => new Date(b.submissionDate || 0).getTime() - new Date(a.submissionDate || 0).getTime(),
        maxItems: 200,
        logLabel: 'pending leave requests'
    });
};

const buildEmployeeIdQuery = (collPath: string, employeeId: string | string[], maxItems = 100) => {
    const ids = (Array.isArray(employeeId) ? employeeId : [employeeId]).filter(Boolean);
    if (ids.length === 0) {
        return query(collection(db, collPath), where("employeeId", "==", "___dummy_nonexistent_id___"), limit(1));
    }
    if (ids.length === 1) {
        return query(collection(db, collPath), where("employeeId", "==", ids[0]), limit(maxItems));
    }
    return query(collection(db, collPath), where("employeeId", "in", ids.slice(0, 30)), limit(maxItems));
};

const subscribeToMyCollection = <T extends { id: string }>(
    collPath: string,
    employeeId: string | string[],
    callback: (items: T[]) => void,
    options: { extraField?: string; logLabel?: string; maxItems?: number } = {}
) => {
    const { extraField, logLabel = collPath, maxItems = 100 } = options;
    const ids = Array.from(new Set((Array.isArray(employeeId) ? employeeId : [employeeId]).filter(Boolean)));
    const currentUid = auth.currentUser?.uid || '';
    const listeners: Array<{ field: string; value: string }> = [];
    if (currentUid) listeners.push({ field: 'uid', value: currentUid });
    ids.forEach(id => listeners.push({ field: 'employeeId', value: id }));
    if (extraField) {
        if (currentUid) listeners.push({ field: extraField, value: currentUid });
        ids.forEach(id => listeners.push({ field: extraField, value: id }));
    }
    if (listeners.length === 0) {
        callback([]);
        return () => {};
    }
    const perQuery = new Map<number, T[]>();
    const emitMerged = () => {
        const merged = new Map<string, T>();
        perQuery.forEach(list => list.forEach(item => merged.set(item.id, item)));
        callback(Array.from(merged.values()));
    };
    const unsubs = listeners.map((l, idx) => {
        const q = query(collection(db, collPath), where(l.field, '==', l.value), limit(maxItems));
        return onSnapshot(q, (snap) => {
            perQuery.set(idx, snap.docs.map(d => ({ ...d.data(), id: d.id } as T)));
            emitMerged();
        }, (error: any) => {
            // Secondary claim/ID queries can legally be rejected when only uid or portalId claim matches.
            if (error?.code !== 'permission-denied') {
                log.error(`Error subscribing to my ${logLabel} (${l.field}):`, error);
            }
            perQuery.set(idx, []);
            emitMerged();
        });
    });
    return () => unsubs.forEach(u => u());
};

export const subscribeToMyLeaveRequests = (employeeId: string | string[], callback: (reqs: LeaveRequest[]) => void) => {
    return subscribeToMyCollection<LeaveRequest>(LEAVE_REQ_COL, employeeId, callback, { logLabel: 'leave requests' });
};

export const submitLeaveRequest = async (request: LeaveRequest) => {
    const folderId = (request as any).portalId || request.employeeId;
    const safe = await uploadFilesInObject(
        request as unknown as Record<string, any>,
        `employees/${folderId}/requests/leave/${request.id}`
    );
    const uid = auth.currentUser?.uid;
    const payload = uid ? { ...safe, uid } : safe;
    await setDoc(doc(db, LEAVE_REQ_COL, request.id), payload);
    await logSystemAction('CREATE', 'LEAVES', `Submitted leave request for ${request.employeeName} (${request.employeeId}) [${request.leaveType}: ${request.startDate} to ${request.endDate}]`);
};

// Phase 4 (#1): Strip server/rules-locked fields before client setDoc merges
const LOCKED_WORKFLOW_FIELDS = new Set([
    'status', 'currentLevel', 'approvedBy', 'rejectedBy', 'approvalHistory',
    'adminComments', 'deductedDays', 'isProcessed', 'employeeId', 'uid', 'siteId', 'portalId'
]);
const stripLockedRequestFields = (obj: Record<string, any>): Record<string, any> => {
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
        if (!LOCKED_WORKFLOW_FIELDS.has(k) && v !== undefined) {
            clean[k] = v;
        }
    }
    return clean;
};

export const updateLeaveRequest = async (request: LeaveRequest) => {
    const safeUpdate = stripLockedRequestFields(request as unknown as Record<string, any>);
    if (Object.keys(safeUpdate).length > 0) {
        await setDoc(doc(db, LEAVE_REQ_COL, request.id), safeUpdate, { merge: true });
    }
    const action = request.status === 'Approved' ? 'APPROVAL' : request.status === 'Rejected' ? 'REJECTION' : 'STATUS_CHANGE';
    await logSystemAction(action, 'LEAVES', `Leave request for ${request.employeeName} (${request.employeeId}) updated to ${request.status} (level ${request.currentLevel})`);
};

// Cursor-paginated account update requests fetcher (UDF-AUD-131)
export const fetchAccountUpdateRequestsPage = async (
    status?: string,
    allowedSiteIds?: string[],
    pageSize = 50,
    cursorDoc: QueryDocumentSnapshot<DocumentData> | null = null
): Promise<PaginatedRequestResult<AccountUpdateRequest>> => {
    return fetchPaginatedCollection<AccountUpdateRequest>(ACCOUNT_UPD_COL, status, allowedSiteIds, pageSize, cursorDoc);
};

// --- Account Update Requests (Pending real-time stream scoped by site when restricted) ---
export const subscribeToAccountUpdates = (callback: (reqs: AccountUpdateRequest[]) => void, allowedSiteIds?: string[]) => {
    return subscribeSiteScopedCollection<AccountUpdateRequest>(ACCOUNT_UPD_COL, callback, {
        allowedSiteIds,
        baseConstraints: [where('status', '==', 'Pending')],
        orderByField: 'submissionDate',
        sortMerged: (a, b) => new Date(b.submissionDate || 0).getTime() - new Date(a.submissionDate || 0).getTime(),
        maxItems: 200,
        logLabel: 'pending account updates'
    });
};

export const subscribeToMyAccountUpdates = (employeeId: string | string[], callback: (reqs: AccountUpdateRequest[]) => void) => {
    return subscribeToMyCollection<AccountUpdateRequest>(ACCOUNT_UPD_COL, employeeId, callback, { logLabel: 'account updates' });
};

export const submitAccountUpdateRequest = async (request: AccountUpdateRequest) => {
    const folderId = (request as any).portalId || request.employeeId;
    const safe = await uploadFilesInObject(
        request as unknown as Record<string, any>,
        `employees/${folderId}/requests/account_updates/${request.id}`
    );
    const uid = auth.currentUser?.uid;
    const payload = uid ? { ...safe, uid } : safe;
    await setDoc(doc(db, ACCOUNT_UPD_COL, request.id), payload);
    await logSystemAction('CREATE', 'EMPLOYEES', `Submitted profile update request for ${request.employeeName} (${request.employeeId}): ${request.fieldLabel}`);
};

export const updateAccountUpdateRequest = async (request: AccountUpdateRequest) => {
    const safeUpdate = stripLockedRequestFields(request as unknown as Record<string, any>);
    if (Object.keys(safeUpdate).length > 0) {
        await setDoc(doc(db, ACCOUNT_UPD_COL, request.id), safeUpdate, { merge: true });
    }
    const action = request.status === 'Approved' ? 'APPROVAL' : request.status === 'Rejected' ? 'REJECTION' : 'STATUS_CHANGE';
    await logSystemAction(action, 'EMPLOYEES', `Account update request for ${request.employeeName} (${request.employeeId}) [${request.fieldLabel}] updated to ${request.status}`);
};

// --- Resignation Requests (Pending real-time stream scoped & capped — COST-06) ---
export const subscribeToResignationRequests = (callback: (reqs: ResignationRequest[]) => void, allowedSiteIds?: string[]) => {
    return subscribeSiteScopedCollection<ResignationRequest>(RESIGNATION_COL, callback, {
        allowedSiteIds,
        baseConstraints: [where('status', '==', 'Pending')],
        orderByField: 'submissionDate',
        sortMerged: (a, b) => new Date(b.submissionDate || 0).getTime() - new Date(a.submissionDate || 0).getTime(),
        maxItems: 150,
        logLabel: 'pending resignations'
    });
};

export const subscribeToMyResignations = (employeeId: string | string[], callback: (reqs: ResignationRequest[]) => void) => {
    return subscribeToMyCollection<ResignationRequest>(RESIGNATION_COL, employeeId, callback, { logLabel: 'resignation requests' });
};

export const submitResignationRequest = async (request: ResignationRequest) => {
    const folderId = (request as any).portalId || request.employeeId;
    const safe = await uploadFilesInObject(
        request as unknown as Record<string, any>,
        `employees/${folderId}/requests/resignations/${request.id}`
    );
    const uid = auth.currentUser?.uid;
    const payload = uid ? { ...safe, uid } : safe;
    await setDoc(doc(db, RESIGNATION_COL, request.id), payload);
    await logSystemAction('CREATE', 'EMPLOYEES', `Submitted resignation request for ${request.employeeName} (${request.employeeId}), relieving date: ${request.relievingDate}`);
};

export const updateResignationRequest = async (request: ResignationRequest) => {
    const safeUpdate = stripLockedRequestFields(request as unknown as Record<string, any>);
    if (Object.keys(safeUpdate).length > 0) {
        await setDoc(doc(db, RESIGNATION_COL, request.id), safeUpdate, { merge: true });
    }
    const action = request.status === 'Approved' ? 'APPROVAL' : request.status === 'Rejected' ? 'REJECTION' : 'STATUS_CHANGE';
    await logSystemAction(action, 'EMPLOYEES', `Resignation request for ${request.employeeName} (${request.employeeId}) updated to ${request.status} (relieving: ${request.relievingDate})`);
};

// #592: Parse date strings/objects strictly into IST ISO YYYY-MM-DD (returns null if unparseable)
const parseDateToIstYmd = (raw: unknown): string | null => {
    if (!raw) return null;
    if (typeof (raw as any)?.toDate === 'function') {
        const d = (raw as any).toDate();
        return isNaN(d.getTime()) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
    }
    if (raw instanceof Date) {
        return isNaN(raw.getTime()) ? null : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(raw);
    }
    const str = String(raw).trim();
    if (!str) return null;

    const isoDateOnly = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (isoDateOnly) {
        const [, y, m, d] = isoDateOnly;
        const mm = m.padStart(2, '0');
        const dd = d.padStart(2, '0');
        const parsed = new Date(`${y}-${mm}-${dd}T00:00:00+05:30`);
        if (!isNaN(parsed.getTime()) &&
            new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed) === `${y}-${mm}-${dd}`) {
            return `${y}-${mm}-${dd}`;
        }
        return null;
    }

    const dmyMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmyMatch) {
        const [, d, m, y] = dmyMatch;
        const mm = m.padStart(2, '0');
        const dd = d.padStart(2, '0');
        const parsed = new Date(`${y}-${mm}-${dd}T00:00:00+05:30`);
        if (!isNaN(parsed.getTime()) &&
            new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed) === `${y}-${mm}-${dd}`) {
            return `${y}-${mm}-${dd}`;
        }
        return null;
    }

    const parsed = new Date(str);
    if (!isNaN(parsed.getTime())) {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(parsed);
    }
    return null;
};

// #592: Client-side auto-relieve is disabled; automatic notice-period exits are executed solely by processNoticePeriodExitsCron
export const processDueResignations = async (requests: ResignationRequest[]): Promise<void> => {
    if (!requests || requests.length === 0) return;
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

    let dueCount = 0;
    for (const req of requests) {
        if (req.status === 'Approved' && !req.isProcessed && req.relievingDate) {
            const relDateStr = parseDateToIstYmd(req.relievingDate);
            if (relDateStr && relDateStr <= todayStr) {
                dueCount++;
            }
        }
    }
    if (dueCount > 0) {
        log.log(`[AutoRelieve] ${dueCount} approved resignation(s) are due as of ${todayStr}; automatic relieving is handled by the nightly server job.`);
    }
};

// #593: Treat undefined (not []) as global scope; return [] immediately for 0-site staff; sort newest-first by submissionDate
export const fetchResignationRequestsByStatus = async (
    status: RequestStatus | 'ALL',
    allowedSiteIds?: string[],
    limitCount: number = 100
): Promise<ResignationRequest[]> => {
    try {
        if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
            return [];
        }

        const colRef = collection(db, RESIGNATION_COL);
        const baseConstraints: QueryConstraint[] = [];

        if (status !== 'ALL') {
            baseConstraints.push(where('status', '==', status));
        }

        if (allowedSiteIds && allowedSiteIds.length > 0) {
            const chunks = chunkSiteIds(allowedSiteIds, 30);
            const snaps = await Promise.all(
                chunks.map(chunk =>
                    getDocs(query(colRef, ...baseConstraints, where('siteId', 'in', chunk), orderBy('submissionDate', 'desc'), limit(limitCount)))
                )
            );
            const combined = snaps.flatMap(s => s.docs.map(d => ({ ...d.data(), id: d.id } as ResignationRequest)));
            return Array.from(new Map(combined.map(r => [r.id, r])).values())
                .sort((a, b) => new Date(b.submissionDate || 0).getTime() - new Date(a.submissionDate || 0).getTime())
                .slice(0, limitCount);
        }

        const q = query(colRef, ...baseConstraints, orderBy('submissionDate', 'desc'), limit(limitCount));
        const snap = await getDocs(q);
        return snap.docs.map(d => ({ ...d.data(), id: d.id } as ResignationRequest));
    } catch (err) {
        log.error(`Error fetching resignation requests for status ${status}:`, err);
        return [];
    }
};

// --- Disciplinary Actions (Scoped & capped — COST-06) ---
export const subscribeToDisciplinaryActions = (callback: (actions: DisciplinaryAction[]) => void, allowedSiteIds?: string[]) => {
    return subscribeSiteScopedCollection<DisciplinaryAction>(DISCIPLINARY_COL, callback, {
        allowedSiteIds,
        globalOrderByField: 'date',
        maxItems: 150,
        sortMerged: (a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime(),
        logLabel: 'disciplinary actions'
    });
};

export const subscribeToMyDisciplinaryActions = (employeeId: string | string[], callback: (actions: DisciplinaryAction[]) => void) => {
    return subscribeToMyCollection<DisciplinaryAction>(DISCIPLINARY_COL, employeeId, callback, { extraField: 'portalId', logLabel: 'disciplinary actions' });
};

export const addDisciplinaryAction = async (action: DisciplinaryAction): Promise<DisciplinaryAction> => {
    const folderId = (action as any).portalId || action.employeeId;
    const safe = await uploadFilesInObject(
        action as unknown as Record<string, any>,
        `employees/${folderId}/requests/disciplinary/${action.id}`
    );
    const uploadedDocUrl = typeof safe.documentUrl === 'string' && safe.documentUrl
        ? safe.documentUrl
        : (typeof safe.document === 'string' && safe.document ? safe.document : undefined);

    const createFn = httpsCallable<
        {
            id?: string;
            employeeId: string;
            employeeName?: string;
            actionType: string;
            date: string;
            description: string;
            siteId?: string;
            documentUrl?: string;
        },
        { success: boolean; action: DisciplinaryAction }
    >(functions, 'createDisciplinaryActionServer');

    const res = await createFn({
        id: action.id,
        employeeId: action.employeeId,
        employeeName: action.employeeName,
        actionType: action.actionType,
        date: action.date,
        description: action.description,
        siteId: action.siteId,
        documentUrl: uploadedDocUrl
    });

    if (!res.data?.success || !res.data?.action) {
        throw new Error('Failed to save disciplinary action on the server.');
    }
    return res.data.action;
};

export const deleteDisciplinaryActionServerCall = async (actionId: string): Promise<void> => {
    const deleteFn = httpsCallable<{ actionId: string }, { success: boolean; actionId: string }>(
        functions,
        'deleteDisciplinaryActionServer'
    );
    const res = await deleteFn({ actionId });
    if (!res.data?.success) {
        throw new Error('Failed to delete disciplinary action on the server.');
    }
};

export const deleteWorkflowRequestServerCall = async (
    requestType: 'LEAVES' | 'ACCOUNT_UPDATES' | 'RESIGNATIONS',
    requestId: string
): Promise<{ success: boolean; requestId: string; refundedDays: number }> => {
    const deleteFn = httpsCallable<
        { requestType: 'LEAVES' | 'ACCOUNT_UPDATES' | 'RESIGNATIONS'; requestId: string },
        { success: boolean; requestId: string; refundedDays: number }
    >(functions, 'deleteWorkflowRequestServer');
    const res = await deleteFn({ requestType, requestId });
    if (!res.data?.success) {
        throw new Error('Failed to delete request on the server.');
    }
    return res.data;
};

// --- CLOUD-4: Multi-Level Approval Engine (Server-Enforced) ---
export interface ProcessRequestReviewParams {
    requestType: 'LEAVES' | 'ACCOUNT_UPDATES' | 'RESIGNATIONS';
    requestId: string;
    action: 'APPROVE' | 'REJECT' | 'REVERT';
    comment?: string;
    isBypass?: boolean;
    updatedRelievingDate?: string;
    targetLevel?: number;
}

export interface ProcessRequestReviewResult {
    success: boolean;
    requestId: string;
    status: string;
    currentLevel: number;
}

export const processRequestReview = async (
    params: ProcessRequestReviewParams
): Promise<ProcessRequestReviewResult> => {
    const fn = httpsCallable<ProcessRequestReviewParams, ProcessRequestReviewResult>(
        functions,
        'processRequestReviewServer'
    );
    const res = await fn(params);
    return res.data;
};

// --- Universal Workflow Revert ---
export const revertWorkflowRequest = async (
    collectionId: 'leave_requests' | 'account_updates' | 'resignations',
    id: string,
    targetLevel: number
) => {
    const typeMap = {
        'leave_requests': 'LEAVES',
        'account_updates': 'ACCOUNT_UPDATES',
        'resignations': 'RESIGNATIONS'
    } as const;

    // Strictly enforce server-side revert so approvalHistory, leave refunds, and Auth re-enable stay atomic (UDF-AUD-165, UDF-AUD-270)
    await processRequestReview({
        requestType: typeMap[collectionId],
        requestId: id,
        action: 'REVERT',
        targetLevel
    });
};





