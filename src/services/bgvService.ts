import { db, storage, functions } from '../firebase/config';
import { httpsCallable } from 'firebase/functions';
import { 
  collection, 
  doc, 
  getDoc, 
  setDoc, 
  updateDoc, 
  query, 
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot
} from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { BgvRecord, BgvStatus, FirestoreEmployee, Site, FormSection } from '../../types';
import { autoCompressFile, uploadFile } from './storageService';
import { logSystemAction } from './auditService';
import log from '../utils/logger';

const BGV_COLLECTION = 'bgv_records';
const FINAL_BGV_STATUSES = new Set(['completed', 'failed', 'rejected', 'verified', 'cleared']);

const normalizeBgvStatus = (raw: unknown): BgvStatus => {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'completed' || s === 'verified' || s === 'cleared') return BgvStatus.COMPLETED;
  if (s === 'failed' || s === 'rejected') return BgvStatus.FAILED;
  if (s === 'vendor_submitted' || s === 'vendor submitted') return BgvStatus.VENDOR_SUBMITTED;
  if (s === 'under_process' || s === 'under process' || s === 'in-progress') return BgvStatus.UNDER_PROCESS;
  return BgvStatus.PENDING;
};

const sanitizeBgvId = (raw: string): string => String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_');

const chunkSiteIds = (siteIds: string[], size = 30): string[][] => {
  const chunks: string[][] = [];
  for (let i = 0; i < siteIds.length; i += size) {
    chunks.push(siteIds.slice(i, i + size));
  }
  return chunks;
};

/**
 * Subscribe in real time to all BGV records.
 * #497: Chunks allowedSiteIds in slices of 30 with consistent createdAt DESC ordering.
 * When vendorUid is provided (BGV_VENDOR mode), subscribes strictly to cases dispatched to that vendor.
 */
export const subscribeToBgvRecords = (
  callback: (records: BgvRecord[]) => void,
  allowedSiteIds?: string[],
  vendorUid?: string
) => {
  if (vendorUid) {
    const q = query(
      collection(db, BGV_COLLECTION),
      where('vendorId', '==', vendorUid),
      limit(500)
    );
    return onSnapshot(q, (snapshot) => {
      const records = snapshot.docs
        .map(docSnap => {
          const data = docSnap.data();
          return { id: docSnap.id, ...data, status: normalizeBgvStatus(data.status) } as BgvRecord;
        })
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      callback(records);
    }, (err) => {
      log.error('Failed to subscribe to vendor BGV records:', err);
      callback([]);
    });
  }
  if (allowedSiteIds !== undefined && allowedSiteIds.length === 0) {
    callback([]);
    return () => {};
  }
  if (allowedSiteIds && allowedSiteIds.length > 0) {
    const chunks = chunkSiteIds(allowedSiteIds, 30);
    const perChunk = new Map<number, BgvRecord[]>();
    const emitMerged = () => {
      const combined = Array.from(perChunk.values()).flat();
      const unique = Array.from(new Map(combined.map(r => [r.id, r])).values())
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
        .slice(0, 500);
      callback(unique);
    };
    const unsubs = chunks.map((chunk, idx) => {
      const q = query(
        collection(db, BGV_COLLECTION),
        where('siteId', 'in', chunk),
        orderBy('createdAt', 'desc'),
        limit(500)
      );
      return onSnapshot(q, (snapshot) => {
        const chunkRecords: BgvRecord[] = [];
        snapshot.forEach(docSnap => {
          const data = docSnap.data();
          chunkRecords.push({ id: docSnap.id, ...data, status: normalizeBgvStatus(data.status) } as BgvRecord);
        });
        perChunk.set(idx, chunkRecords);
        emitMerged();
      }, (err) => {
        log.error(`Failed to subscribe to BGV records (chunk ${idx}):`, err);
      });
    });
    return () => unsubs.forEach(u => u());
  }
  const q = query(collection(db, BGV_COLLECTION), orderBy('createdAt', 'desc'), limit(500));
  return onSnapshot(q, (snapshot) => {
    const records: BgvRecord[] = [];
    snapshot.forEach(docSnap => {
      const data = docSnap.data();
      records.push({
        id: docSnap.id,
        ...data,
        status: normalizeBgvStatus(data.status)
      } as BgvRecord);
    });
    callback(records);
  }, (err) => {
    log.error('Failed to subscribe to BGV records:', err);
  });
};

/**
 * Helper to extract configured fields from employee data based on SuperAdmin config.
 */
export const extractCustomFieldsFromEmployee = (
  emp: any,
  extractedFieldIds: string[] | undefined,
  formSections: FormSection[] | undefined
): Record<string, { label: string; value: any; isFile?: boolean }> => {
  if (!extractedFieldIds || extractedFieldIds.length === 0 || !formSections) {
    return {};
  }

  const fieldsMap = new Map<string, any>();
  formSections.forEach(s => s.fields?.forEach(f => fieldsMap.set(f.id, f)));

  const allData = {
    ...(emp.formData || {}),
    ...(emp.data || {}),
    ...(emp.profileData || {}),
    ...(emp.profileData?.personalDetails || {}),
    ...(emp.data?.personalDetails || {}),
    ...(emp.profileData?.bankDetails || {}),
    ...(emp.profileData?.documents || {})
  };

  const customFields: Record<string, { label: string; value: any; isFile?: boolean }> = {};

  extractedFieldIds.forEach(fieldId => {
    const fieldDef = fieldsMap.get(fieldId);
    if (!fieldDef) return;

    let rawVal = allData[fieldId] ?? (emp as any)[fieldId] ?? (emp.formData && emp.formData[fieldId]);

    // Check by field label lowercase match if UUID key not present in flattened data
    if (rawVal === undefined || rawVal === null || rawVal === '') {
      const labelLower = fieldDef.label.toLowerCase();
      for (const [key, val] of Object.entries(allData)) {
        if (key.toLowerCase().includes(labelLower) || labelLower.includes(key.toLowerCase())) {
          rawVal = val;
          break;
        }
      }
    }

    if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
      const isFile =
        fieldDef.type === 'File Upload' ||
        fieldDef.type === 'file' ||
        fieldDef.type === 'FILE_UPLOAD' ||
        (typeof rawVal === 'string' && (
          rawVal.includes('firebasestorage') ||
          rawVal.endsWith('.pdf') ||
          rawVal.endsWith('.jpg') ||
          rawVal.endsWith('.png') ||
          rawVal.startsWith('http') ||
          rawVal.startsWith('data:')
        )) ||
        (typeof rawVal === 'object' && rawVal !== null && (
          'storagePath' in rawVal ||
          'path' in rawVal ||
          'url' in rawVal ||
          'downloadUrl' in rawVal ||
          'name' in rawVal
        ));

      customFields[fieldId] = {
        label: fieldDef.label,
        value: rawVal,
        isFile: Boolean(isFile)
      };
    }
  });

  return customFields;
};

/**
 * Automatically syncs active employees assigned to BGV-mandated sites into the BGV pipeline.
 * Extracts details configured by SuperAdmin.
 * Returns the count of newly enrolled candidates.
 */
export const syncBgvCandidates = async (
  sites: Site[],
  existingRecords: BgvRecord[],
  passedEmployees?: FirestoreEmployee[],
  extractedFieldIds?: string[],
  formSections?: FormSection[],
  scopedSiteIds?: string[]
): Promise<number> => {
  if (scopedSiteIds !== undefined && scopedSiteIds.length === 0) return 0;
  const scopedSet = scopedSiteIds ? new Set(scopedSiteIds) : null;
  const bgvSites = sites.filter(s => s && s.requiresBgv === true && (!scopedSet || scopedSet.has(s.id)));
  if (bgvSites.length === 0) return 0;

  const bgvSiteIds = new Set(bgvSites.map(s => s.id));
  const bgvSiteNames = new Set(bgvSites.map(s => s.name.trim().toLowerCase()));

  const existingMap = new Map<string, BgvRecord>();
  existingRecords.forEach(r => {
    existingMap.set(r.employeeDocId, r);
    if (r.employeeId) existingMap.set(r.employeeId, r);
  });

  let employeesList: any[] = passedEmployees || [];
  if (employeesList.length === 0) {
    try {
      const seenEmp = new Map<string, any>();
      if (scopedSiteIds && scopedSiteIds.length > 0) {
        // #589: Query only the caller's authorized BGV sites (never full-collection scan)
        const chunks = chunkSiteIds(Array.from(bgvSiteIds), 30);
        const snaps = await Promise.all(
          chunks.flatMap(chunk => [
            getDocs(query(collection(db, 'employees'), where('currentSiteId', 'in', chunk), where('isActive', '==', true), limit(1000))),
            getDocs(query(collection(db, 'employees'), where('currentSiteId', 'in', chunk), where('isRelieved', '==', true), limit(1000))).catch(() => ({ docs: [] } as any))
          ])
        );
        snaps.forEach(snap => snap.docs.forEach((d: any) => {
          if (!seenEmp.has(d.id)) seenEmp.set(d.id, { id: d.id, ...d.data() });
        }));
      } else {
        // Query both active and relieved/inactive employees so existing BGV records get relieved-status updates (UDF-AUD-281, UDF-AUD-455)
        const qActive = query(collection(db, 'employees'), where('isActive', '==', true), limit(1000));
        const qRelieved = query(collection(db, 'employees'), where('isRelieved', '==', true), limit(1000));
        const [activeSnap, relievedSnap] = await Promise.all([
          getDocs(qActive),
          getDocs(qRelieved).catch(() => ({ docs: [] } as any))
        ]);
        activeSnap.docs.forEach((d: any) => seenEmp.set(d.id, { id: d.id, ...d.data() }));
        relievedSnap.docs.forEach((d: any) => {
          if (!seenEmp.has(d.id)) seenEmp.set(d.id, { id: d.id, ...d.data() });
        });
      }
      employeesList = Array.from(seenEmp.values());
    } catch (err) {
      log.error('Failed to fetch employees for BGV sync:', err);
    }
  }

  const activeEmployees = employeesList.filter(e => {
    const isRelieved = e.isActive === false || (e as any).isRelieved === true;
    if (isRelieved && !existingMap.has(e.id) && !existingMap.has((e as any).employeeId)) return false;

    // Check if employee is assigned to a BGV site
    const currentSiteId = (e as any).currentSiteId || (e as any).siteId;
    if (currentSiteId && bgvSiteIds.has(currentSiteId)) return true;

    const unitName = (e as any).unit || (e as any).siteName || (e as any).currentSiteName || '';
    if (unitName && bgvSiteNames.has(unitName.trim().toLowerCase())) return true;

    const assignedIds: string[] = (e as any).assignedSiteIds || [];
    if (assignedIds.some(id => bgvSiteIds.has(id))) return true;

    return false;
  });

  let addedCount = 0;

  for (const emp of activeEmployees) {
    const docId = emp.id;
    const badgeId = (emp as any).employeeId || docId;

    // Extract dynamic custom fields configured by SuperAdmin
    const customFields = extractCustomFieldsFromEmployee(emp, extractedFieldIds, formSections);

    // Extract details across formData, data, and profileData plus Form Builder UUIDs (UDF-AUD-163)
    const rawFormData = (emp as any).formData || {};
    const rawData = (emp as any).data || {};
    const rawProfile = (emp as any).profileData || {};
    const flatAll = { ...rawFormData, ...rawData, ...rawProfile };
    const personal = rawProfile.personalDetails || rawData.personalDetails || rawFormData.personalDetails || {};

    const fullName = (emp as any).name || (emp as any).applicantName || flatAll['7debf274-baee-4bac-a137-4b4b46719874'] || personal.fullName || 'Employee';
    const phone = (emp as any).phone || (emp as any).phoneNumber || personal.phoneNumber || personal.mobileNumber || flatAll.phoneNumber || flatAll.phone || '';
    const aadhaar = (emp as any).aadhaarNumber || personal.aadhaarNumber || personal.aadhar || flatAll.aadhaarNumber || '';
    let dob = (emp as any).dateOfBirth || (emp as any).dob || personal.dob || personal.dateOfBirth || flatAll.dob || '';
    let fatherName = personal.fatherName || (emp as any).fatherName || flatAll.fatherName || '';
    const address = personal.permanentAddress || (emp as any).address || flatAll.permanentAddress || '';

    // Photos and Aadhaar files (require real storage path or URL, never raw 12-digit Aadhaar number)
    const isFilePathOrUrl = (val: unknown): val is string => {
      if (typeof val !== 'string') return false;
      const trimmed = val.trim();
      return trimmed.includes('/') || trimmed.startsWith('http://') || trimmed.startsWith('https://');
    };
    const extractFilePath = (val: unknown): string => {
      if (typeof val === 'string') return isFilePathOrUrl(val) ? val.trim() : '';
      if (val && typeof val === 'object') {
        const candidate = (val as any).storagePath || (val as any).path || (val as any).url || (val as any).downloadUrl || '';
        return isFilePathOrUrl(candidate) ? candidate.trim() : '';
      }
      return '';
    };

    let photo = extractFilePath((emp as any).profilePhotoURL || (emp as any).photoUrl || personal.profilePhotoURL || '');
    let aadhaarDoc = extractFilePath((emp as any).aadhaarDocPath || (emp as any).aadhaarUrl || personal.aadhaarDoc || '');
    let resolvedDesignation = '';

    // Resolve Designation, Photo, and Aadhaar file from Form Builder definitions first
    if (formSections && Array.isArray(formSections)) {
      for (const sec of formSections) {
        for (const field of (sec.fields || [])) {
          const labelLower = String(field.label || '').toLowerCase();
          const val = flatAll[field.id];
          if (!val) continue;
          if (!resolvedDesignation && labelLower === 'designation' && typeof val === 'string' && val.trim()) {
            resolvedDesignation = val.trim();
          }
          const fTypeStr = String(field.type || '');
          const isUploadField = fTypeStr === 'File Upload' || fTypeStr === 'file' || fTypeStr === 'FILE_UPLOAD';
          if (isUploadField) {
            const p = extractFilePath(val);
            if (p) {
              if (!photo && labelLower.includes('photo')) photo = p;
              if (!aadhaarDoc && (labelLower.includes('aadhar') || labelLower.includes('aadhaar'))) aadhaarDoc = p;
            }
          }
        }
      }
    }

    // Scan combined formData / data / profileData if still missing
    if (!photo || !aadhaarDoc) {
      const dataEntries = Object.entries(flatAll);
      for (const [key, val] of dataEntries) {
        const keyLower = key.toLowerCase();
        if (typeof val === 'string' && isFilePathOrUrl(val)) {
          const valLower = val.toLowerCase();
          if (!photo && (keyLower.includes('photo') || valLower.includes('/photo') || valLower.includes('profilephoto'))) {
            photo = val.trim();
          }
          if (!aadhaarDoc && (keyLower.includes('aadhaar') || keyLower.includes('aadhar') || valLower.includes('aadhaar') || valLower.includes('aadhar'))) {
            aadhaarDoc = val.trim();
          }
        } else if (val && typeof val === 'object' && val !== null) {
          const rawPath = extractFilePath(val);
          if (!rawPath) continue;
          const nameLower = String((val as any).name || '').toLowerCase();
          if (!photo && (keyLower.includes('photo') || nameLower.includes('photo'))) photo = rawPath;
          if (!aadhaarDoc && (keyLower.includes('aadhaar') || keyLower.includes('aadhar') || nameLower.includes('aadhaar') || nameLower.includes('aadhar'))) aadhaarDoc = rawPath;
        }
      }
    }

    // Fallback from customFields if primary fields were empty
    if (!dob) {
      for (const item of Object.values(customFields)) {
        if (item.label.toLowerCase().includes('birth') || item.label.toLowerCase().includes('dob')) {
          dob = String(item.value);
          break;
        }
      }
    }
    if (!fatherName) {
      for (const item of Object.values(customFields)) {
        if (item.label.toLowerCase().includes('father')) {
          fatherName = String(item.value);
          break;
        }
      }
    }
    if (!aadhaarDoc) {
      for (const item of Object.values(customFields)) {
        if (item.isFile && (item.label.toLowerCase().includes('aadhar') || item.label.toLowerCase().includes('aadhaar'))) {
          const extracted = extractFilePath(item.value);
          if (extracted) {
            aadhaarDoc = extracted;
            break;
          }
        }
      }
    }
    if (!photo) {
      for (const item of Object.values(customFields)) {
        if (item.isFile && item.label.toLowerCase().includes('photo')) {
          const extracted = extractFilePath(item.value);
          if (extracted) {
            photo = extracted;
            break;
          }
        }
      }
    }
    if (!resolvedDesignation) {
      for (const item of Object.values(customFields)) {
        if (item.label.toLowerCase() === 'designation' && typeof item.value === 'string' && item.value.trim()) {
          resolvedDesignation = item.value.trim();
          break;
        }
      }
    }
    const finalDesignation = resolvedDesignation || (emp as any).designation || 'Security Guard';

    // Find matching BGV-mandated site — never fall back to an unrelated bgvSites[0] (UDF-AUD-163)
    const matchedSite = bgvSites.find(s => 
      s.id === (emp as any).currentSiteId ||
      s.id === (emp as any).siteId ||
      s.name.trim().toLowerCase() === String((emp as any).unit || (emp as any).siteName || (emp as any).currentSiteName || '').trim().toLowerCase() ||
      ((emp as any).assignedSiteIds || []).includes(s.id)
    );
    if (!matchedSite) continue;

    if (!existingMap.has(docId) && !existingMap.has(badgeId)) {
      const recordId = `BGV-${sanitizeBgvId(badgeId || docId)}`;
      const newRecord: BgvRecord = {
        id: recordId,
        employeeId: badgeId,
        employeeDocId: docId,
        employeeName: fullName,
        siteId: matchedSite.id,
        siteName: matchedSite.name,
        designation: finalDesignation,
        phoneNumber: phone,
        aadhaarNumber: aadhaar,
        dob: dob,
        fatherName: fatherName,
        permanentAddress: address,
        photoUrl: photo,
        aadhaarDocPath: aadhaarDoc,
        customFields: customFields,
        status: BgvStatus.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      try {
        await setDoc(doc(db, BGV_COLLECTION, recordId), newRecord);
        existingMap.set(docId, newRecord);
        existingMap.set(badgeId, newRecord);
        addedCount++;
        log.log(`[BGV] Enrolled candidate ${fullName} (${badgeId}) for BGV at site ${matchedSite.name}`);
      } catch (err) {
        log.error(`[BGV] Failed to enroll candidate ${docId}:`, err);
      }
    } else {
      // Existing record: refresh customFields and populate any missing essentials (UDF-AUD-281)
      // #574: Never overwrite finalized BGV records during candidate sync
      const existing = existingMap.get(docId) || existingMap.get(badgeId);
      if (existing && !FINAL_BGV_STATUSES.has(String(existing.status || '').toLowerCase())) {
        try {
          const updates: any = {
            customFields: customFields,
            updatedAt: new Date().toISOString()
          };
          if (matchedSite && (existing.siteId !== matchedSite.id || existing.siteName !== matchedSite.name)) {
            updates.siteId = matchedSite.id;
            updates.siteName = matchedSite.name;
          }
          if ((emp as any).isRelieved || (emp as any).status === 'Relieved') {
            updates.isRelieved = true;
          }
          if (fullName && existing.employeeName !== fullName) updates.employeeName = fullName;
          if (badgeId && existing.employeeId !== badgeId) updates.employeeId = badgeId;
          if (finalDesignation && existing.designation !== finalDesignation) updates.designation = finalDesignation;
          if (phone && existing.phoneNumber !== phone) updates.phoneNumber = phone;
          if (!existing.dob && dob) updates.dob = dob;
          if (!existing.fatherName && fatherName) updates.fatherName = fatherName;
          if ((!existing.aadhaarDocPath || !isFilePathOrUrl(existing.aadhaarDocPath)) && aadhaarDoc) updates.aadhaarDocPath = aadhaarDoc;
          if (!existing.photoUrl && photo) updates.photoUrl = photo;
          
          await updateDoc(doc(db, BGV_COLLECTION, existing.id), updates);
        } catch (updateErr) {
          log.error(`[BGV] Failed to refresh customFields for ${existing.id}:`, updateErr);
        }
      }
    }
  }

  return addedCount;
};

/**
 * Mark a BGV record as sent to the 3rd-party vendor (Under Process).
 */
export const markBgvUnderProcess = async (
  recordId: string, 
  vendorName: string, 
  vendorCaseId?: string, 
  notes?: string,
  vendorId?: string
) => {
  const refDoc = doc(db, BGV_COLLECTION, recordId);
  const cleanVendorId = (vendorId || '').trim();
  const updates: Partial<BgvRecord> = {
    status: BgvStatus.UNDER_PROCESS,
    vendorName: vendorName.trim(),
    vendorId: cleanVendorId,
    vendorCaseId: (vendorCaseId || '').trim(),
    sentToVendorDate: new Date().toISOString(),
    notes: (notes || '').trim(),
    updatedAt: new Date().toISOString()
  };
  await updateDoc(refDoc, updates);
  await logSystemAction('STATUS_CHANGE', 'BGV', `Dispatched BGV for candidate ${recordId} to vendor "${vendorName.trim()}"${cleanVendorId ? ` (UID: ${cleanVendorId})` : ''} (Case: ${vendorCaseId || 'N/A'})`);
};

/**
 * 3rd-Party Vendor submits the BGV completion certificate report.
 * Moves status to VENDOR_SUBMITTED (Pending Staff Review).
 */
export const vendorSubmitBgvReport = async (
  recordId: string,
  employeeId: string,
  file: File,
  vendorNotes?: string
) => {
  const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeEmpId = sanitizeBgvId(employeeId);
  const storagePath = await uploadFile(file, `employees/${safeEmpId}/bgv`, `${Date.now()}_${cleanName}`);

  const refDoc = doc(db, BGV_COLLECTION, recordId);
  const updates: Partial<BgvRecord> = {
    status: BgvStatus.VENDOR_SUBMITTED,
    bgvDocumentUrl: storagePath,
    bgvDocumentPath: storagePath,
    bgvDocumentName: file.name,
    vendorSubmittedDate: new Date().toISOString(),
    notes: (vendorNotes || '').trim(),
    updatedAt: new Date().toISOString()
  };
  await updateDoc(refDoc, updates);
  await logSystemAction('SUBMIT', 'BGV', `Vendor submitted BGV report certificate for candidate ${employeeId} (${recordId})`);
};

/**
 * Staff accepts and approves the vendor-submitted BGV certificate.
 * Marks the employee as officially COMPLETED.
 */
export const staffApproveBgv = async (
  recordId: string, 
  staffName: string, 
  approvalNotes?: string,
  employeeId?: string
) => {
  // Server-enforced approval and atomic employee sync (UDF-AUD-163)
  const completeFn = httpsCallable<{
    recordId: string;
    employeeId?: string;
    action: 'APPROVE' | 'REJECT';
    notes?: string;
  }, { success: boolean }>(functions, 'completeBgvReviewServer');
  const res = await completeFn({
    recordId,
    employeeId,
    action: 'APPROVE',
    notes: (approvalNotes || '').trim()
  });
  if (!res.data?.success) {
    throw new Error('Server BGV approval did not succeed.');
  }
  log.log(`[BGV] Server approved BGV for ${recordId}`);
};

/**
 * Staff directly completes the BGV (Mode A: Staff received BGV report via email and uploads it).
 */
export const staffDirectCompleteBgv = async (
  recordId: string,
  employeeId: string,
  file: File,
  staffName: string,
  vendorName?: string,
  vendorCaseId?: string,
  notes?: string
) => {
  const cleanName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeEmpId = sanitizeBgvId(employeeId);
  const storagePath = await uploadFile(file, `employees/${safeEmpId}/bgv`, `${Date.now()}_${cleanName}`);

  // Server-enforced approval and atomic employee sync (UDF-AUD-163)
  const completeFn = httpsCallable<{
    recordId: string;
    employeeId?: string;
    action: 'APPROVE' | 'REJECT';
    notes?: string;
    bgvDocumentUrl?: string;
    bgvDocumentPath?: string;
    bgvDocumentName?: string;
    vendorName?: string;
    vendorCaseId?: string;
  }, { success: boolean }>(functions, 'completeBgvReviewServer');
  const res = await completeFn({
    recordId,
    employeeId,
    action: 'APPROVE',
    notes: (notes || '').trim(),
    bgvDocumentUrl: storagePath,
    bgvDocumentPath: storagePath,
    bgvDocumentName: file.name,
    vendorName: vendorName ? vendorName.trim() : undefined,
    vendorCaseId: vendorCaseId ? vendorCaseId.trim() : undefined
  });
  if (!res.data?.success) {
    throw new Error('Server BGV direct completion did not succeed.');
  }
  log.log(`[BGV] Server direct-completed BGV for ${employeeId} (${recordId})`);
};

/**
 * Staff rejects or flags adverse findings on a BGV.
 */
export const staffRejectBgv = async (
  recordId: string,
  staffName: string,
  rejectionReason: string,
  employeeId?: string
) => {
  // Server-enforced rejection and atomic employee sync (UDF-AUD-163)
  const completeFn = httpsCallable<{
    recordId: string;
    employeeId?: string;
    action: 'APPROVE' | 'REJECT';
    notes?: string;
    rejectionReason?: string;
  }, { success: boolean }>(functions, 'completeBgvReviewServer');
  const res = await completeFn({
    recordId,
    employeeId,
    action: 'REJECT',
    notes: rejectionReason.trim(),
    rejectionReason: rejectionReason.trim()
  });
  if (!res.data?.success) {
    throw new Error('Server BGV rejection did not succeed.');
  }
  log.log(`[BGV] Server rejected/flagged BGV for ${recordId}`);
};
