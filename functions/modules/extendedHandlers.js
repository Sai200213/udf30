module.exports = function registerExtendedHandlers({
    functions,
    admin,
    hashPassword,
    invalidateServerCache,
    getCachedServerDoc,
    secureOnCall,
    NON_ADMIN_ROLE_IDS,
    SUPER_ADMIN_ROLE_IDS,
    resolveClientIp,
    checkDistributedRateLimit,
    resolveStaffAuthz,
    assertPortalWritable,
    computeAndApplyUserClaims,
    hasStaffAccessDowngraded,
    resolveEmployeeDocAdmin,
    resolveSubmissionDocAdmin,
    resolveLeaveBalanceKey,
    appendLeaveLedgerEntry
}) {
    const exports = {};

/**
 * 3. deleteSiteServer
 * Server-enforced site deletion with dependency validation (guards, referral invites, pending onboarding).
 */
exports.deleteSiteServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to delete a site.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { siteId, siteName } = request.data || {};
    if (!siteId || typeof siteId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'siteId is required.');
    }

    // Authorization: strictly SuperAdmin or SITES_DELETE (UDF-AUD-84)
    const hasSitePerm = isSuperAdmin || permissions.includes('SITES_DELETE');
    if (!hasSitePerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SITES_DELETE to delete sites.');
    }

    if (!isSuperAdmin) {
        const hasGlobal = permissions.includes('MANAGE_ALL_SITES');
        if (!hasGlobal && !authz.sitesManaged.includes(siteId)) {
            throw new functions.https.HttpsError('permission-denied', 'You can only delete sites within your assigned branch scope.');
        }
    }

    // 1. Dependency Check: Active employees assigned to site via siteId, currentSiteId, or assignedSiteIds (UDF-AUD-236)
    const [empBySiteId, empByCurrentSiteId, empByAssignedSiteIds] = await Promise.all([
        db.collection('employees').where('siteId', '==', siteId).get(),
        db.collection('employees').where('currentSiteId', '==', siteId).get(),
        db.collection('employees').where('assignedSiteIds', 'array-contains', siteId).get()
    ]);

    const activeEmployees = new Set();
    [...empBySiteId.docs, ...empByCurrentSiteId.docs, ...empByAssignedSiteIds.docs].forEach(d => {
        const ed = d.data();
        if (!ed.isDeleted && !ed.deletedAt && ed.isActive !== false && ed.status !== 'Relieved' && ed.isRelieved !== true) {
            activeEmployees.add(d.id);
        }
    });

    if (activeEmployees.size > 0) {
        throw new functions.https.HttpsError(
            'failed-precondition',
            `Cannot delete "${siteName || siteId}". It still has ${activeEmployees.size} active employee(s) assigned.`
        );
    }

    // 2. Dependency Check: Active referral invites
    const inviteSnap = await db.collection('referral_invites')
        .where('siteId', '==', siteId)
        .where('status', '==', 'Active')
        .get();

    const trulyActiveInvites = inviteSnap.docs.filter(d => {
        const inv = d.data();
        const isCalendarExpired = inv.expiresAt ? new Date(inv.expiresAt).getTime() < Date.now() : false;
        const isSingleUseConsumed = inv.isReusable === false && (inv.joined || 0) >= 1;
        return !isCalendarExpired && !isSingleUseConsumed;
    });

    if (trulyActiveInvites.length > 0) {
        throw new functions.https.HttpsError(
            'failed-precondition',
            `Cannot delete "${siteName || siteId}" because it is linked to ${trulyActiveInvites.length} active referral invite link(s). Revoke these invites first.`
        );
    }

    // 3. Dependency Check: Pending onboarding submissions
    const subSnap = await db.collection('onboarding_submissions')
        .where('siteId', '==', siteId)
        .get();

    const pendingSubs = subSnap.docs.filter(d => {
        const s = d.data().status;
        return (s === 'Pending' || s === 'Pending Review') && !d.data().deletedAt && !d.data().isDeleted;
    });

    if (pendingSubs.length > 0) {
        throw new functions.https.HttpsError(
            'failed-precondition',
            `Cannot delete "${siteName || siteId}" because it is linked to ${pendingSubs.length} pending onboarding application(s). Resolve or reject these submissions first.`
        );
    }

    // #539, M-07 & F-05: Re-check employees, submissions, referral_invites, and vacancies inside the transaction
    const sitesRef = db.collection('settings').doc('sites');
    const nowIso = new Date().toISOString();
    const expiryIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    let resolvedSiteName = siteName || siteId;
    let txVacDocs = [];

    await db.runTransaction(async (tx) => {
        const [
            sitesSnap,
            txEmpBySiteId,
            txEmpByCurrentSiteId,
            txEmpByAssignedSiteIds,
            txSubSnap,
            txInviteSnap,
            txVacSnap
        ] = await Promise.all([
            tx.get(sitesRef),
            tx.get(db.collection('employees').where('siteId', '==', siteId)),
            tx.get(db.collection('employees').where('currentSiteId', '==', siteId)),
            tx.get(db.collection('employees').where('assignedSiteIds', 'array-contains', siteId)),
            tx.get(db.collection('onboarding_submissions').where('siteId', '==', siteId)),
            tx.get(db.collection('referral_invites').where('siteId', '==', siteId).where('status', '==', 'Active')),
            tx.get(db.collection('vacancies').where('siteId', '==', siteId))
        ]);
        const txActiveEmps = new Set();
        [...txEmpBySiteId.docs, ...txEmpByCurrentSiteId.docs, ...txEmpByAssignedSiteIds.docs].forEach(d => {
            const ed = d.data();
            if (!ed.isDeleted && !ed.deletedAt && ed.isActive !== false && ed.status !== 'Relieved' && ed.isRelieved !== true) {
                txActiveEmps.add(d.id);
            }
        });
        if (txActiveEmps.size > 0) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                `Cannot delete "${siteName || siteId}". It still has ${txActiveEmps.size} active employee(s) assigned.`
            );
        }
        const txTrulyActiveInvites = txInviteSnap.docs.filter(d => {
            const inv = d.data();
            const isCalendarExpired = inv.expiresAt ? new Date(inv.expiresAt).getTime() < Date.now() : false;
            const isSingleUseConsumed = inv.isReusable === false && (inv.joined || 0) >= 1;
            return !isCalendarExpired && !isSingleUseConsumed;
        });
        if (txTrulyActiveInvites.length > 0) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                `Cannot delete "${siteName || siteId}" because it is linked to ${txTrulyActiveInvites.length} active referral invite link(s). Revoke these invites first.`
            );
        }
        const txPendingSubs = txSubSnap.docs.filter(d => {
            const s = d.data().status;
            return (s === 'Pending' || s === 'Pending Review') && !d.data().deletedAt && !d.data().isDeleted;
        });
        if (txPendingSubs.length > 0) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                `Cannot delete "${siteName || siteId}" because it is linked to ${txPendingSubs.length} pending onboarding application(s). Resolve or reject these submissions first.`
            );
        }

        const siteList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];
        const targetSite = siteList.find(s => s && s.id === siteId);
        if (!targetSite) {
            throw new functions.https.HttpsError('not-found', `Site "${siteId}" not found in settings.`);
        }
        resolvedSiteName = targetSite.name || siteName || siteId;
        const updatedSites = siteList.filter(s => s && s.id !== siteId);
        tx.update(sitesRef, { sites: updatedSites });

        txVacDocs = txVacSnap.docs;
        const linkedVacancyIds = txVacDocs.map(d => d.id);
        const linkedVacancies = txVacDocs.length <= 100
            ? txVacDocs.map(docSnap => ({ id: docSnap.id, ...docSnap.data() }))
            : txVacDocs.slice(0, 100).map(docSnap => ({ id: docSnap.id, status: docSnap.data()?.status || 'Open' }));

        // Move to Recycle Bin (UDF13-03 schema aligned)
        const binRef = db.collection('recycle_bin').doc();
        tx.set(binRef, {
            itemType: 'SITE',
            originalId: siteId,
            siteId: siteId,
            name: resolvedSiteName,
            title: resolvedSiteName,
            subtitle: `${targetSite.city || ''}, ${targetSite.state || ''}`.trim().replace(/^,\s*|,\s*$/g, ''),
            data: targetSite,
            metadata: {
                linkedVacancies,
                linkedVacancyIds: linkedVacancyIds.slice(0, 500),
                linkedVacancyCount: txVacDocs.length
            },
            deletedAt: nowIso,
            deletedBy: request.auth.uid,
            deletedByName: token.name || token.email || 'Admin',
            deletedByEmail: token.email || 'Admin',
            expiresAt: expiryIso,
            autoPurgeAt: expiryIso
        });

        // Server Audit Log
        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'DELETE',
            actionType: 'DELETE',
            category: 'SITES',
            targetModule: 'SITES',
            targetId: siteId,
            targetName: resolvedSiteName,
            actorId: request.auth.uid,
            actorEmail: token.email || 'Admin',
            actorName: authz.name || token.name || token.email || 'Admin',
            details: `Deleted site "${resolvedSiteName}" and archived ${linkedVacancies.length} linked vacancy(ies) to Recycle Bin.`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    for (let i = 0; i < txVacDocs.length; i += 400) {
        const vacBatch = db.batch();
        txVacDocs.slice(i, i + 400).forEach(docSnap => {
            vacBatch.update(docSnap.ref, {
                status: 'Closed',
                isDeleted: true,
                closedReason: `Site ${resolvedSiteName} deleted`,
                deletedAt: nowIso
            });
        });
        await vacBatch.commit();
    }

    invalidateServerCache('doc:settings/sites');

    return {
        success: true,
        siteId,
        siteName: resolvedSiteName,
        message: `Site "${resolvedSiteName}" moved to Recycle Bin.`
    };
});

/**
 * 3b. updateSiteInfoServer (UDF-AUD-494)
 * Enforces site ownership & allowlisted operational fields for SITES_EDIT_INFO callers
 * so branch managers cannot write directly to monolithic settings/sites or escalate supervisorIds.
 */
exports.updateSiteInfoServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to update site details.');
    }
    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const hasGlobalSiteScope = authz.isSuperAdmin || (
        authz.isActiveStaff && authz.permissions.includes('MANAGE_ALL_SITES')
    );
    const hasManagePerm = authz.isSuperAdmin || (
        authz.isActiveStaff && (
            authz.permissions.includes('SITES_MANAGE') ||
            authz.permissions.includes('MANAGE_SITES') ||
            authz.permissions.includes('MANAGE_ALL_SITES')
        )
    );
    const canEditInfo = hasManagePerm || (
        authz.isActiveStaff && authz.permissions.includes('SITES_EDIT_INFO')
    );
    if (!canEditInfo) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission SITES_EDIT_INFO to update site info.');
    }

    const { siteId, updates } = request.data || {};
    const cleanSiteId = typeof siteId === 'string' ? siteId.trim() : '';
    if (!cleanSiteId) {
        throw new functions.https.HttpsError('invalid-argument', 'siteId is required.');
    }
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
        throw new functions.https.HttpsError('invalid-argument', 'updates object is required.');
    }

    // #536: Enforce sitesManaged scope even for SITES_MANAGE/MANAGE_SITES unless caller holds global scope
    if (!hasGlobalSiteScope && !authz.sitesManaged.includes(cleanSiteId)) {
        throw new functions.https.HttpsError('permission-denied', 'You can only edit details for sites within your assigned branch scope.');
    }

    const sanitizedPatch = {};
    if (Object.prototype.hasOwnProperty.call(updates, 'name')) {
        const cleanName = typeof updates.name === 'string' ? updates.name.trim() : '';
        if (!cleanName || cleanName.length > 160) {
            throw new functions.https.HttpsError('invalid-argument', 'Site name must be between 1 and 160 characters.');
        }
        sanitizedPatch.name = cleanName;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'location')) {
        if (typeof updates.location !== 'string' || updates.location.trim().length > 300) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid site location.');
        }
        sanitizedPatch.location = updates.location.trim();
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'address')) {
        if (typeof updates.address !== 'string' || updates.address.trim().length > 500) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid site address.');
        }
        sanitizedPatch.address = updates.address.trim();
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'googleMapsLink')) {
        if (typeof updates.googleMapsLink !== 'string' || updates.googleMapsLink.trim().length > 500) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid googleMapsLink.');
        }
        const link = updates.googleMapsLink.trim();
        // #536: Strictly allowlist https:// Google Maps hosts
        if (link) {
            let parsedUrl;
            try {
                parsedUrl = new URL(link);
            } catch (_) {
                throw new functions.https.HttpsError('invalid-argument', 'googleMapsLink must be a valid https:// Google Maps URL.');
            }
            const host = parsedUrl.hostname.toLowerCase();
            const isAllowedMapsHost =
                host === 'maps.google.com' ||
                host === 'goo.gl' ||
                host === 'maps.app.goo.gl' ||
                ((host === 'www.google.com' || host === 'google.com') && parsedUrl.pathname.startsWith('/maps'));
            if (parsedUrl.protocol !== 'https:' || !isAllowedMapsHost) {
                throw new functions.https.HttpsError('invalid-argument', 'googleMapsLink must use https:// on a valid Google Maps domain.');
            }
        }
        sanitizedPatch.googleMapsLink = link;
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'contactNumber')) {
        if (typeof updates.contactNumber !== 'string' || updates.contactNumber.trim().length > 40) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid site contact number.');
        }
        sanitizedPatch.contactNumber = updates.contactNumber.trim();
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'allowedDesignations')) {
        if (!Array.isArray(updates.allowedDesignations) || updates.allowedDesignations.length > 200) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid allowedDesignations array.');
        }
        sanitizedPatch.allowedDesignations = Array.from(new Set(
            updates.allowedDesignations.map(v => String(v || '').trim()).filter(Boolean)
        ));
    }
    if (Object.prototype.hasOwnProperty.call(updates, 'subUnits')) {
        if (!Array.isArray(updates.subUnits) || updates.subUnits.length > 200) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid subUnits array.');
        }
        sanitizedPatch.subUnits = updates.subUnits
            .filter(u => u && typeof u === 'object')
            .map((u, idx) => {
                const unitId = typeof u.id === 'string' && u.id.trim() ? u.id.trim().slice(0, 80) : `unit_${Date.now()}_${idx}`;
                const unitName = typeof u.name === 'string' ? u.name.trim().slice(0, 120) : '';
                const unitCode = typeof u.code === 'string' ? u.code.trim().slice(0, 40) : '';
                return {
                    id: unitId,
                    name: unitName,
                    ...(unitCode ? { code: unitCode } : {}),
                    status: u.status === 'Inactive' ? 'Inactive' : 'Active'
                };
            });
    }

    if (Object.keys(sanitizedPatch).length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'No editable site fields were provided.');
    }

    const sitesRef = db.collection('settings').doc('sites');
    let updatedSite = null;
    await db.runTransaction(async (tx) => {
        const snap = await tx.get(sitesRef);
        if (!snap.exists) {
            throw new functions.https.HttpsError('not-found', 'Sites configuration not found.');
        }
        const currentSites = Array.isArray(snap.data().sites) ? snap.data().sites : [];
        const idx = currentSites.findIndex(s => s && s.id === cleanSiteId);
        if (idx === -1) {
            throw new functions.https.HttpsError('not-found', `Site "${cleanSiteId}" not found.`);
        }

        const existingSite = currentSites[idx];
        updatedSite = {
            ...existingSite,
            ...sanitizedPatch
        };
        const nextSites = [...currentSites];
        nextSites[idx] = updatedSite;
        tx.set(sitesRef, { sites: nextSites }, { merge: true });

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'UPDATE',
            actionType: 'UPDATE',
            category: 'SITES',
            targetModule: 'SITES',
            targetId: cleanSiteId,
            targetName: updatedSite.name || cleanSiteId,
            actorId: uid,
            actorEmail: token.email || authz.email || 'Admin',
            actorName: authz.name || 'Admin',
            details: `Updated operational site info for "${updatedSite.name || cleanSiteId}" (${cleanSiteId}).`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    invalidateServerCache('doc:settings/sites');

    return {
        success: true,
        site: updatedSite
    };
});

/**
 * 4. promoteEmployeeServer
 * Server-enforced employee designation promotion with site verification and official reference tracking.
 */
exports.promoteEmployeeServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to promote an employee.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const uid = request.auth.uid;
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { employeeId, newDesignation, effectiveDate, newSiteId, newSiteName, referenceNo, remarks, promotedBy } = request.data || {};
    if (!employeeId || typeof employeeId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId is required.');
    }
    if (!newDesignation || typeof newDesignation !== 'string' || !newDesignation.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'newDesignation is required.');
    }

    // Authorization check (#538: require active staff & explicit employee promotion perms, not SUBMISSIONS_APPROVE)
    const hasPerm = isSuperAdmin || (
        authz.isActiveStaff && (
            permissions.includes('EMPLOYEES_ACTION_PROMOTE') ||
            permissions.includes('EMPLOYEES_EDIT_PROFILE') ||
            permissions.includes('EMPLOYEES_MANAGE_DEPLOYMENTS')
        )
    );

    if (!hasPerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to promote employees.');
    }

    const empSnap = await resolveEmployeeDocAdmin(db, employeeId);
    if (!empSnap || !empSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Employee "${employeeId}" not found.`);
    }

    const empData = empSnap.data();
    const currentSiteId = empData.currentSiteId || empData.siteId || '';

    // Multi-tenant Site scope check (UDF-AUD-10 & AUD-6A: restrict global scope to EMPLOYEES_VIEW_SCOPE_ALL / MANAGE_ALL_SITES)
    if (!isSuperAdmin) {
        const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
            permissions.includes('MANAGE_ALL_SITES');

        if (!hasGlobalScope) {
            if (!currentSiteId || !authz.sitesManaged.includes(currentSiteId)) {
                throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${currentSiteId || 'Unassigned'}".`);
            }
            if (newSiteId && !authz.sitesManaged.includes(newSiteId)) {
                throw new functions.https.HttpsError('permission-denied', `You do not have management authority for target transfer site "${newSiteId}".`);
            }
        }
    }

    const resolveDesignationFromFormData = (data) => {
        const direct = data.designation || data.profileData?.designation || data.data?.designation || '';
        if (typeof direct === 'string' && direct.trim()) return direct.trim();
        const uuidKey = 'db307195-cf54-4a6e-9056-f3974b050c4d';
        const fromUuid = data.data?.[uuidKey] || data.profileData?.[uuidKey] || data.formData?.[uuidKey] || data[uuidKey] || '';
        return (typeof fromUuid === 'string' && fromUuid.trim()) ? fromUuid.trim() : 'Staff';
    };
    const currentDesignation = resolveDesignationFromFormData(empData);
    // AUD-6A: Reject no-op same-role promotions (e.g. Supervisor -> Supervisor)
    if (newDesignation.trim().toLowerCase() === currentDesignation.trim().toLowerCase()) {
        throw new functions.https.HttpsError('invalid-argument', `Employee is already assigned to designation "${currentDesignation}". Choose a different designation to promote.`);
    }
    const applicantName = empData.applicantName || empData.employeeName || 'Employee';
    const cleanEffectiveDate = effectiveDate || new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    const year = new Date().getFullYear();
    const randCode = Math.random().toString(36).substring(2, 7).toUpperCase();
    const cleanRefNo = (referenceNo && referenceNo.trim()) ? referenceNo.trim() : `UDF/PRM/${year}/${randCode}`;

    const promotionRecord = {
        id: `prm_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        fromDesignation: currentDesignation,
        toDesignation: newDesignation.trim(),
        effectiveDate: cleanEffectiveDate,
        siteId: newSiteId || currentSiteId || null,
        siteName: newSiteName || empData.siteName || null,
        referenceNo: cleanRefNo,
        remarks: remarks || '',
        promotedAt: new Date().toISOString(),
        promotedBy: authz.name || authz.email || token.email || 'Admin'
    };

    const DESIG_UUID = 'db307195-cf54-4a6e-9056-f3974b050c4d';
    const updates = {
        designation: newDesignation.trim(),
        'profileData.designation': newDesignation.trim(),
        promotionHistory: admin.firestore.FieldValue.arrayUnion(promotionRecord),
        lastPromotionDate: cleanEffectiveDate,
        lastUpdated: new Date().toISOString()
    };
    if (empData.data && typeof empData.data === 'object') {
        updates[`data.${DESIG_UUID}`] = newDesignation.trim();
        updates['data.designation'] = newDesignation.trim();
    }
    if (empData.profileData && typeof empData.profileData === 'object') {
        updates[`profileData.${DESIG_UUID}`] = newDesignation.trim();
    }
    if (empData.formData && typeof empData.formData === 'object') {
        updates[`formData.${DESIG_UUID}`] = newDesignation.trim();
    }

    if (Array.isArray(empData.activeAssignments) && empData.activeAssignments.length > 0) {
        updates.activeAssignments = empData.activeAssignments.map(a => {
            if (a.type === 'PRIMARY') {
                return {
                    ...a,
                    designation: newDesignation.trim(),
                    ...(newSiteId ? { siteId: newSiteId } : {})
                };
            }
            return a;
        });
    }

    if (newSiteId) {
        updates.currentSiteId = newSiteId;
        updates.siteId = newSiteId;
        const secondarySites = (updates.activeAssignments || empData.activeAssignments || [])
            .filter(a => a && a.type !== 'PRIMARY' && a.siteId)
            .map(a => a.siteId);
        updates.assignedSiteIds = Array.from(new Set([newSiteId, ...secondarySites]));
        if (newSiteName) updates.siteName = newSiteName;
    }

    const batch = db.batch();
    batch.update(empSnap.ref, updates);

    // Send notification to employee (UDF13-07 aligned)
    const targetUid = empData.employeeId || empData.uid || empSnap.id;
    const notifRef = db.collection('notifications').doc();
    batch.set(notifRef, {
        id: notifRef.id,
        title: 'Promotion Confirmed',
        message: `Congratulations! You have been promoted to ${newDesignation.trim()} (Ref: ${cleanRefNo}).`,
        targetUserId: targetUid,
        type: 'success',
        read: false,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        timestamp: new Date().toISOString()
    });

    // Server Audit Log
    const auditRef = db.collection('audit_logs').doc();
    batch.set(auditRef, {
        action: 'PROMOTION',
        actionType: 'UPDATE',
        category: 'EMPLOYEES',
        targetModule: 'EMPLOYEES',
        targetId: employeeId,
        targetName: applicantName,
        actorId: uid,
        actorEmail: token.email || 'Admin',
        actorName: authz.name || token.name || token.email || 'Admin',
        details: `Promoted ${applicantName} (${employeeId}) from "${currentDesignation}" to "${newDesignation.trim()}" (Ref: ${cleanRefNo}).`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    });

    await batch.commit();

    return {
        success: true,
        promotionRecord
    };
});

/**
 * 5. bulkImportEmployeesServer
 * Server-enforced batch import of employee records from validated spreadsheet data.
 */
exports.bulkImportEmployeesServer = secureOnCall({ timeoutSeconds: 300, memory: '1GiB' }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to bulk import employees.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const { rows, options } = request.data || {};
    if (!Array.isArray(rows) || rows.length === 0) {
        throw new functions.https.HttpsError('invalid-argument', 'rows array is required and must not be empty.');
    }
    if (rows.length > 2000) {
        throw new functions.https.HttpsError('invalid-argument', 'Maximum 2,000 rows can be imported per batch.');
    }

    const hasBulkPerm = isSuperAdmin || permissions.includes('EMPLOYEES_IMPORT');
    if (!hasBulkPerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission EMPLOYEES_IMPORT.');
    }

    const { generateIds = true, overwriteMode = 'skip', idPrefix = 'HY', importMode = 'ACTIVE', defaultStatus = 'Active' } = options || {};
    const normalizedImportMode = String(importMode || 'ACTIVE').toUpperCase();
    const isIncompleteMode = normalizedImportMode === 'INCOMPLETE' || String(defaultStatus || '').toLowerCase() === 'incomplete';
    const isRelievedMode = String(defaultStatus || '').toLowerCase() === 'relieved';

    const sitesSnap = await getCachedServerDoc(db, 'settings/sites', 30000);
    const siteList = sitesSnap.exists ? (sitesSnap.data().sites || []) : [];

    // Targeted collision check across explicit & auto-generated Employee IDs (COST-06 + UDF-AUD-237)
    const usedEmpIds = new Set();
    const existingEmpByEmpId = new Map();
    const explicitIds = Array.from(new Set(
        rows.map(r => String(r?.employeeId || '').trim().toUpperCase()).filter(Boolean)
    ));
    try {
        for (let i = 0; i < explicitIds.length; i += 30) {
            const chunk = explicitIds.slice(i, i + 30);
            const [empIdSnap, subIdSnap] = await Promise.all([
                db.collection('employees').where('employeeId', 'in', chunk).select('employeeId', 'portalId', 'currentSiteId', 'siteId', 'assignedSiteIds').get(),
                db.collection('onboarding_submissions').where('employeeId', 'in', chunk).select('employeeId').get()
            ]);
            empIdSnap.forEach(d => {
                const ed = d.data() || {};
                const e = ed.employeeId;
                if (!e) return;
                const upper = String(e).trim().toUpperCase();
                usedEmpIds.add(upper);
                if (!existingEmpByEmpId.has(upper)) {
                    existingEmpByEmpId.set(upper, {
                        id: d.id,
                        portalId: ed.portalId || d.id,
                        currentSiteId: ed.currentSiteId || ed.siteId || '',
                        assignedSiteIds: Array.isArray(ed.assignedSiteIds) ? ed.assignedSiteIds : []
                    });
                }
            });
            subIdSnap.forEach(d => {
                const e = d.data()?.employeeId;
                if (e) usedEmpIds.add(String(e).trim().toUpperCase());
            });
        }
    } catch (preloadErr) {
        console.warn('[bulkImportEmployeesServer] Could not check explicit employee IDs:', preloadErr.message);
    }

    let successfulImports = 0;
    let failedImports = 0;
    const errors = [];
    const warnings = [];

    const now = new Date();
    const nowIso = now.toISOString();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const crypto = require('crypto');

    const reservedGenUpper = new Set(usedEmpIds);
    const generatedIdPool = [];
    if (generateIds) {
        const neededGenCount = rows.filter(r => !String(r?.employeeId || '').trim()).length;
        let rounds = 0;
        while (generatedIdPool.length < neededGenCount && rounds < 12) {
            rounds++;
            const batchNeeded = neededGenCount - generatedIdPool.length;
            const candidates = [];
            for (let k = 0; k < batchNeeded; k++) {
                for (let attempt = 0; attempt < 25; attempt++) {
                    const randDigits = crypto.randomInt(100000, 1000000);
                    const candidate = `${idPrefix}${randDigits}`;
                    const candidateUpper = candidate.toUpperCase();
                    if (!reservedGenUpper.has(candidateUpper)) {
                        reservedGenUpper.add(candidateUpper);
                        candidates.push(candidate);
                        break;
                    }
                }
            }
            if (candidates.length === 0) break;
            const collidedUpper = new Set();
            try {
                for (let i = 0; i < candidates.length; i += 30) {
                    const chunk = candidates.slice(i, i + 30);
                    const [eSnap, sSnap] = await Promise.all([
                        db.collection('employees').where('employeeId', 'in', chunk).select('employeeId').get(),
                        db.collection('onboarding_submissions').where('employeeId', 'in', chunk).select('employeeId').get()
                    ]);
                    eSnap.forEach(d => { const e = d.data()?.employeeId; if (e) collidedUpper.add(String(e).trim().toUpperCase()); });
                    sSnap.forEach(d => { const e = d.data()?.employeeId; if (e) collidedUpper.add(String(e).trim().toUpperCase()); });
                }
            } catch (genCheckErr) {
                console.warn('[bulkImportEmployeesServer] Generated ID collision probe warning:', genCheckErr.message);
            }
            for (const cand of candidates) {
                const candUpper = cand.toUpperCase();
                if (collidedUpper.has(candUpper)) {
                    usedEmpIds.add(candUpper);
                } else {
                    generatedIdPool.push(candUpper);
                }
            }
        }
    }

    // Process in batches of 200 (2 writes per row = 400 ops, safely below Firestore 500-op limit - UDF-AUD-438)
    const CHUNK_SIZE = 200;
    for (let c = 0; c < rows.length; c += CHUNK_SIZE) {
        const chunk = rows.slice(c, c + CHUNK_SIZE);
        const batch = db.batch();
        let batchOps = 0;

        for (let i = 0; i < chunk.length; i++) {
            const rowNum = c + i + 1;
            const row = chunk[i];

            try {
                if (!row.fullName || typeof row.fullName !== 'string') {
                    errors.push({ row: rowNum, error: 'Missing required field: Full Name' });
                    failedImports++;
                    continue;
                }

                // Resolve site
                const loc = (row.location || row.siteName || row.siteId || '').trim();
                const matchedSite = siteList.find(s => s && (
                    (s.name && s.name.toLowerCase() === loc.toLowerCase()) ||
                    (s.code && s.code.toLowerCase() === loc.toLowerCase()) ||
                    (s.id && s.id.toLowerCase() === loc.toLowerCase())
                ));

                const siteId = matchedSite?.id || '';
                const siteName = matchedSite?.name || loc;

                // Resolve Employee ID with collision guard (UDF-AUD-237 + COST-06)
                let empId = (row.employeeId || '').trim().toUpperCase();
                let usedFallbackId = false;
                if (!empId && generateIds) {
                    if (generatedIdPool.length > 0) {
                        empId = generatedIdPool.shift();
                    } else {
                        usedFallbackId = true;
                    }
                }
                if (!empId) {
                    empId = `EMP${Date.now()}${i}`;
                    usedFallbackId = true;
                }

                // High entropy submission ID with ISO weighted polynomial checksum (UDF13-14)
                const ENTROPY_WEIGHTS = [77, 117, 116, 104, 121, 97, 108, 97, 83, 97, 105, 82, 97, 109, 82, 101, 100, 100, 121];
                const randBuf = new Uint32Array(2);
                crypto.getRandomValues(randBuf);
                const baseToken = (randBuf[0].toString(36) + randBuf[1].toString(36)).replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase();
                const checkSum = Array.from(baseToken).reduce((acc, char, idx) => {
                    return acc + (char.charCodeAt(0) * (ENTROPY_WEIGHTS[idx % ENTROPY_WEIGHTS.length] || 1));
                }, 0);
                const checkSuffix = (checkSum % 36).toString(36).toUpperCase();
                const submissionId = `UDF-${year}${month}-${baseToken}${checkSuffix}`;

                // Default password hash matching standard rule: lowercase firstname + YYYY + @last4 (UDF-AUD-25)
                const firstName = row.fullName.trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'user';
                const dobMatch = String(row.dateOfBirth || '').match(/(19|20)\d{2}/);
                const dobYear = dobMatch ? dobMatch[0] : '1990';
                const phoneDigits = String(row.phoneNumber || '').replace(/\D/g, '');
                const aadhaarDigits = String(row.aadhaarNumber || '').replace(/\D/g, '');
                const last4 = phoneDigits.length >= 4 ? phoneDigits.slice(-4) : (aadhaarDigits.length >= 4 ? aadhaarDigits.slice(-4) : '1234');
                const defaultPassword = `${firstName}${dobYear}@${last4}`;
                const passwordHash = await hashPassword(defaultPassword);

                const rowNeedsCompletion = row.needsProfileCompletion !== undefined
                    ? Boolean(row.needsProfileCompletion)
                    : (isIncompleteMode ? true : null);

                // Merge flat CSV fields + row.formData + Form Builder keys (UDF-AUD-25)
                const flatCsvFields = {};
                const fullNameTrimmed = row.fullName.trim();
                const designationTrimmed = (row.designation || 'Security Guard').trim();
                flatCsvFields['Name'] = fullNameTrimmed;
                flatCsvFields['7debf274-baee-4bac-a137-4b4b46719874'] = fullNameTrimmed;
                flatCsvFields['Post of Apply'] = designationTrimmed;
                flatCsvFields['31be5293-cb9a-4bf5-ae27-79605cb8894c'] = designationTrimmed;
                if (siteId) {
                    flatCsvFields['Unit or Facility'] = siteId;
                    flatCsvFields['5f36ee22-a654-47f0-bd87-9f2dc1f8cc3d'] = siteId;
                }
                if (row.phoneNumber) {
                    flatCsvFields['Contact Number'] = String(row.phoneNumber).trim();
                    flatCsvFields['eb3617dc-9f1d-475d-a2db-005b6bc2500c'] = String(row.phoneNumber).trim();
                }
                if (row.dateOfBirth) {
                    flatCsvFields['Date of Birth'] = String(row.dateOfBirth).trim();
                    flatCsvFields['d52d265a-ad96-4fe2-84bd-ef38f73f5b12'] = String(row.dateOfBirth).trim();
                }
                if (row.aadhaarNumber) {
                    flatCsvFields['Aadhar Card No'] = String(row.aadhaarNumber).trim();
                    flatCsvFields['18855ee9-0d66-41d6-988b-128b776a8c5b'] = String(row.aadhaarNumber).trim();
                }
                if (row.panNumber) {
                    flatCsvFields['PAN Card No'] = String(row.panNumber).trim().toUpperCase();
                    flatCsvFields['da8edb18-4bed-41ca-8233-2280b97dac8d'] = String(row.panNumber).trim().toUpperCase();
                }
                if (row.uanNumber) {
                    flatCsvFields['UAN No or EPFO'] = String(row.uanNumber).trim();
                    flatCsvFields['f6665f3e-98f4-4d92-8b53-adcaa1993bbe'] = String(row.uanNumber).trim();
                }
                if (row.esicNumber) flatCsvFields['ESI No'] = String(row.esicNumber).trim();
                if (row.email) flatCsvFields['email'] = String(row.email).trim().toLowerCase();
                if (row.gender) flatCsvFields['Gender'] = String(row.gender).trim();
                if (row.fatherName) flatCsvFields['Father Name'] = String(row.fatherName).trim();
                if (row.motherName) flatCsvFields['Mother Name'] = String(row.motherName).trim();
                if (row.bankName) flatCsvFields['Bank Name'] = String(row.bankName).trim();
                if (row.accountNumber || row.bankAccountNumber) flatCsvFields['Account No'] = String(row.accountNumber || row.bankAccountNumber).trim();
                if (row.ifscCode) flatCsvFields['IFSC Code'] = String(row.ifscCode).trim().toUpperCase();
                if (row.branchName) flatCsvFields['Branch Name'] = String(row.branchName).trim();
                if (row.address || row.presentAddress) flatCsvFields['Present Address'] = String(row.address || row.presentAddress).trim();
                if (row.permanentAddress) flatCsvFields['Permanent Address'] = String(row.permanentAddress).trim();

                const BLOCKED_FORMDATA_KEYS = new Set([
                    '__proto__', 'constructor', 'prototype',
                    'passwordHash', 'mockPassword', 'isDefaultPassword', 'authProvider',
                    'uid', 'linkedUid', 'googleUid', 'roleId', 'roles', 'isSuperAdmin',
                    'permissionOverrides', 'permissions', 'sitesManaged',
                    'isBlocked', 'isDisabled', 'status', 'isActive', 'isRelieved',
                    'profileStatus', 'deletedAt', 'deletedBy', 'isDeleted',
                    'portalId', 'employeeId', 'currentSiteId', 'assignedSiteIds'
                ]);
                const rawExtraFormData = (row.formData && typeof row.formData === 'object' && !Array.isArray(row.formData))
                    ? Object.fromEntries(Object.entries(row.formData).filter(([k]) => !BLOCKED_FORMDATA_KEYS.has(k)))
                    : {};
                const mergedFormData = {
                    ...flatCsvFields,
                    fullName: fullNameTrimmed,
                    applicantName: fullNameTrimmed,
                    phoneNumber: row.phoneNumber || '',
                    designation: designationTrimmed,
                    ...rawExtraFormData
                };

                const employeeRecord = {
                    applicantName: fullNameTrimmed,
                    fullName: fullNameTrimmed,
                    employeeId: empId,
                    portalId: submissionId,
                    currentSiteId: siteId,
                    siteId: siteId,
                    assignedSiteIds: siteId ? [siteId] : [],
                    activeAssignments: siteId ? [{ siteId, siteName, designation: designationTrimmed, type: 'PRIMARY', assignedAt: nowIso }] : [],
                    needsProfileCompletion: rowNeedsCompletion,
                    profileCompletionStatus: rowNeedsCompletion ? 'INCOMPLETE' : 'COMPLETE',
                    siteName: siteName,
                    designation: designationTrimmed,
                    phoneNumber: row.phoneNumber || '',
                    dateOfBirth: row.dateOfBirth || '',
                    ...(row.aadhaarNumber ? { aadhaarNumber: String(row.aadhaarNumber).trim() } : {}),
                    ...(row.panNumber ? { panNumber: String(row.panNumber).trim().toUpperCase() } : {}),
                    ...(row.uanNumber ? { uanNumber: String(row.uanNumber).trim() } : {}),
                    ...(row.esicNumber ? { esicNumber: String(row.esicNumber).trim() } : {}),
                    ...(row.email ? { email: String(row.email).trim().toLowerCase() } : {}),
                    joiningDate: row.joiningDate || nowIso.split('T')[0],
                    isActive: !isRelievedMode,
                    isRelieved: isRelievedMode,
                    status: isRelievedMode ? 'Relieved' : (rowNeedsCompletion ? 'Pending Completion' : 'Active'),
                    profileStatus: isRelievedMode ? 'relieved' : (rowNeedsCompletion ? 'waiting_for_employee' : 'active'),
                    passwordHash,
                    isDefaultPassword: true,
                    authProvider: 'manual',
                    importedAt: nowIso,
                    importedBy: request.auth.uid,
                    data: mergedFormData,
                    profileData: mergedFormData
                };

                // Multi-tenant site authority check using Firestore-verified permissions & sites (Phase 3 #1: EMPLOYEES_VIEW_SCOPE_ALL only)
                if (!isSuperAdmin) {
                    const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');
                    if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
                        warnings.push({ row: rowNum, warning: `Skipped: You do not manage site "${siteName || siteId || 'Unassigned'}".` });
                        continue;
                    }
                }

                let targetDocId = submissionId;
                let existingMatch = existingEmpByEmpId.get(empId) || null;
                if (!existingMatch && usedFallbackId) {
                    const existingEmpSnap = await db.collection('employees').where('employeeId', '==', empId).limit(1).get();
                    if (!existingEmpSnap.empty) {
                        const ed = existingEmpSnap.docs[0].data() || {};
                        existingMatch = {
                            id: existingEmpSnap.docs[0].id,
                            portalId: ed.portalId || existingEmpSnap.docs[0].id,
                            currentSiteId: ed.currentSiteId || ed.siteId || '',
                            assignedSiteIds: Array.isArray(ed.assignedSiteIds) ? ed.assignedSiteIds : []
                        };
                    }
                }
                let recordToWrite = employeeRecord;
                if (overwriteMode === 'skip') {
                    if (existingMatch || usedEmpIds.has(empId)) {
                        warnings.push({ row: rowNum, warning: `Skipped existing/duplicate employee ID "${empId}".` });
                        continue;
                    }
                } else if (overwriteMode === 'overwrite' && existingMatch) {
                    // #508 & Phase 3 (#1): Fail closed when existing employee has no assigned site; preserve password/lifecycle state
                    if (!isSuperAdmin) {
                        const hasGlobalScope = permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');
                        const existingSites = Array.from(new Set([
                            existingMatch.currentSiteId,
                            ...(Array.isArray(existingMatch.assignedSiteIds) ? existingMatch.assignedSiteIds : [])
                        ].filter(Boolean)));
                        if (!hasGlobalScope && (existingSites.length === 0 || !existingSites.some(s => authz.sitesManaged.includes(s)))) {
                            warnings.push({ row: rowNum, warning: `Skipped overwrite of "${empId}": existing employee site is outside your managed scope.` });
                            continue;
                        }
                    }
                    targetDocId = existingMatch.id;
                    const {
                        passwordHash: _omitPw,
                        isDefaultPassword: _omitDefPw,
                        authProvider: _omitAuthProvider,
                        portalId: _omitPortalId,
                        status: _omitStatus,
                        isActive: _omitActive,
                        isRelieved: _omitRelieved,
                        profileStatus: _omitProfileStatus,
                        ...safeOverwriteFields
                    } = employeeRecord;
                    recordToWrite = {
                        ...safeOverwriteFields,
                        portalId: existingMatch.portalId || targetDocId
                    };
                }

                usedEmpIds.add(empId);
                existingEmpByEmpId.set(empId, {
                    id: targetDocId,
                    portalId: recordToWrite.portalId,
                    currentSiteId: siteId,
                    assignedSiteIds: siteId ? [siteId] : []
                });

                const empRef = db.collection('employees').doc(targetDocId);
                const subRef = db.collection('onboarding_submissions').doc(targetDocId);
                const lockRef = db.collection('_employee_id_locks').doc(empId);

                const isOverwriteExisting = overwriteMode === 'overwrite' && Boolean(existingMatch);
                // H-05: Atomically reserve _employee_id_locks/{empId} so bulk import cannot race with approveOnboardingServer
                if (!isOverwriteExisting) {
                    const lockConflict = await db.runTransaction(async (tx) => {
                        const lockSnap = await tx.get(lockRef);
                        const lockOwnerSubId = lockSnap.exists ? String(lockSnap.data()?.submissionId || '').trim() : '';
                        if (lockSnap.exists && lockOwnerSubId !== targetDocId) {
                            return true;
                        }
                        tx.set(lockRef, {
                            employeeId: empId,
                            submissionId: targetDocId,
                            claimedBy: request.auth.uid,
                            claimedAt: nowIso
                        }, { merge: true });
                        tx.set(empRef, recordToWrite, { merge: false });
                        tx.set(subRef, {
                            ...recordToWrite,
                            formData: mergedFormData,
                            status: isRelievedMode ? 'Relieved' : 'Approved',
                            submissionDate: nowIso,
                            approvedAt: nowIso,
                            approvedBy: authz.name || 'Bulk Import'
                        }, { merge: false });
                        return false;
                    });
                    if (lockConflict) {
                        warnings.push({ row: rowNum, warning: `Skipped "${empId}": Employee ID is currently reserved by another onboarding approval.` });
                        continue;
                    }
                    usedEmpIds.add(empId);
                    existingEmpByEmpId.set(empId, {
                        id: targetDocId,
                        portalId: recordToWrite.portalId,
                        currentSiteId: siteId,
                        assignedSiteIds: siteId ? [siteId] : []
                    });
                    successfulImports++;
                    continue;
                }

                batch.set(empRef, recordToWrite, { merge: true });
                batch.set(subRef, {
                    ...recordToWrite,
                    formData: mergedFormData
                }, { merge: true });

                batchOps += 2;
                successfulImports++;
            } catch (rowErr) {
                errors.push({ row: rowNum, error: rowErr.message });
                failedImports++;
            }
        }

        if (batchOps > 0) {
            await batch.commit();
        }
    }

    // Server Audit Log
    await db.collection('audit_logs').add({
        action: 'BULK_IMPORT',
        actionType: 'CREATE',
        category: 'EMPLOYEES',
        targetModule: 'EMPLOYEES',
        actorId: request.auth.uid,
        actorEmail: token.email || 'Admin',
        actorName: authz.name || token.name || token.email || 'Admin',
        details: `Bulk imported ${successfulImports} employee(s) with ${failedImports} error(s).`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        totalRows: rows.length,
        successfulImports,
        failedImports,
        errors,
        warnings
    };
});



/**
 * 6. recordDailyStreakServer
 * Server-enforced daily attendance streak and point crediting strictly under Asia/Kolkata (IST).
 * Prevents client-side date forgery, point inflation, and duplicate visits.
 */
exports.recordDailyStreakServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to record streak.');
    }
    const token = request.auth.token || {};
    if (token.isDisabled === true || token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled or unverified.');
    }

    const uid = request.auth.uid;
    const db = admin.firestore();
    const isSuperAdmin = token.isSuperAdmin === true || SUPER_ADMIN_ROLE_IDS.has(token.roleId);
    await assertPortalWritable(db, isSuperAdmin);

    // Determine target user document (#540: owner or SuperAdmin only; never bare token.isAdmin)
    let targetDocId = uid;
    const requestedId = (request.data && typeof request.data.userId === 'string') ? request.data.userId.trim() : '';
    let resolvedUserName = token.name || token.email || 'Employee';
    let resolvedSiteId = '';

    if (requestedId && requestedId !== uid && !requestedId.includes('/') && !requestedId.includes('..')) {
        if (token.employeeId === requestedId || token.portalId === requestedId || isSuperAdmin) {
            targetDocId = requestedId;
        } else {
            const empCheck = await resolveEmployeeDocAdmin(db, requestedId);
            if (empCheck && empCheck.exists && (empCheck.data().uid === uid || empCheck.data().linkedUid === uid)) {
                targetDocId = empCheck.id;
            } else {
                throw new functions.https.HttpsError('permission-denied', 'Cannot record streak for another user.');
            }
        }
    } else if (targetDocId === uid) {
        const empSnap = await db.collection('employees').where('uid', '==', uid).limit(1).get();
        if (!empSnap.empty) {
            targetDocId = empSnap.docs[0].id;
        } else {
            const linkedSnap = await db.collection('employees').where('linkedUid', '==', uid).limit(1).get();
            if (!linkedSnap.empty) {
                targetDocId = linkedSnap.docs[0].id;
            }
        }
    }

    // #540: Derive authoritative userName and siteId from Firestore employee record
    const targetEmpSnap = await resolveEmployeeDocAdmin(db, targetDocId).catch(() => null);
    if (targetEmpSnap && targetEmpSnap.exists) {
        const ted = targetEmpSnap.data() || {};
        resolvedUserName = String(ted.applicantName || ted.name || ted.fullName || resolvedUserName).trim();
        resolvedSiteId = String(ted.currentSiteId || ted.siteId || '').trim();
    }
    const userName = resolvedUserName;

    // Force date evaluation strictly under India Standard Time (IST = Asia/Kolkata)
    const now = new Date();
    const istString = now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" });
    const d = new Date(istString);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const today = `${year}-${month}-${day}`;

    const dYest = new Date(istString);
    dYest.setDate(dYest.getDate() - 1);
    const yYear = dYest.getFullYear();
    const yMonth = String(dYest.getMonth() + 1).padStart(2, '0');
    const yDay = String(dYest.getDate()).padStart(2, '0');
    const yesterday = `${yYear}-${yMonth}-${yDay}`;

    // Read streak points & attendance points from gamification_rules
    let streakPoints = 1;
    let attendancePoints = 5;
    try {
        const rulesSnap = await db.collection('settings').doc('gamification_rules').get();
        if (rulesSnap.exists) {
            const rData = rulesSnap.data() || {};
            streakPoints = rData.streakPoints ?? 1;
            attendancePoints = rData.attendancePoints ?? 5;
        }
    } catch (e) {
        console.warn('[recordDailyStreakServer] Failed to read gamification_rules:', e);
    }

    const isAttendanceCheckIn = Boolean(request.data && (request.data.action === 'attendance' || request.data.isAttendanceCheckIn === true));

    // #540: Verify today's attendance document actually exists before awarding attendance points
    if (isAttendanceCheckIn) {
        const detAttId = `${targetDocId.replace(/\//g, '_')}_${today}`;
        const detAttSnap = await db.collection('attendance').doc(detAttId).get();
        let hasTodayAttendance = detAttSnap.exists && detAttSnap.data()?.date === today && detAttSnap.data()?.status === 'P';
        if (!hasTodayAttendance) {
            const uidAttSnap = await db.collection('attendance').doc(`${uid.replace(/\//g, '_')}_${today}`).get();
            hasTodayAttendance = uidAttSnap.exists && uidAttSnap.data()?.date === today && uidAttSnap.data()?.status === 'P';
        }
        if (!hasTodayAttendance) {
            const qAtt = await db.collection('attendance')
                .where('userId', '==', targetDocId)
                .where('date', '==', today)
                .limit(1)
                .get();
            hasTodayAttendance = !qAtt.empty && qAtt.docs[0].data()?.status === 'P';
        }
        if (!hasTodayAttendance) {
            throw new functions.https.HttpsError('failed-precondition', 'Mark today\'s attendance (Present) before claiming attendance points.');
        }
    }

    const engagementRef = db.collection('user_engagement').doc(targetDocId);
    let streakResult = null;

    await db.runTransaction(async (transaction) => {
        const streakSnap = await transaction.get(engagementRef);
        let uidSnap = null;
        if (targetDocId !== uid) {
            uidSnap = await transaction.get(db.collection('user_engagement').doc(uid));
        }

        const existingUidPoints = (uidSnap && uidSnap.exists) ? (uidSnap.data().points || 0) : 0;

        if (isAttendanceCheckIn) {
            // Shift Attendance Points Flow (UDF-AUD-16 & UDF-AUD-112)
            if (!streakSnap.exists) {
                const totalPoints = existingUidPoints + attendancePoints;
                streakResult = {
                    userId: targetDocId,
                    userName,
                    streakCount: (uidSnap && uidSnap.exists) ? (uidSnap.data().streakCount || 1) : 1,
                    lastVisitDate: today,
                    lastAttendanceDate: today,
                    points: totalPoints
                };
                transaction.set(engagementRef, {
                    ...streakResult,
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                });

                const logRef = db.collection('gamification_logs').doc();
                transaction.set(logRef, {
                    userId: targetDocId,
                    userUid: uid,
                    type: 'ATTENDANCE',
                    pointsAwarded: attendancePoints,
                    date: today,
                    timestamp: admin.firestore.FieldValue.serverTimestamp()
                });
            } else {
                const data = streakSnap.data() || {};
                const lastAttendance = data.lastAttendanceDate;
                const currentPoints = Number(data.points || 0) + existingUidPoints;

                if (lastAttendance === today) {
                    // Already awarded attendance points today (still merge UID doc points if any)
                    if (existingUidPoints > 0) {
                        transaction.set(engagementRef, {
                            points: currentPoints,
                            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                    }
                    streakResult = {
                        userId: targetDocId,
                        userName: data.userName || userName,
                        streakCount: data.streakCount || 1,
                        lastVisitDate: data.lastVisitDate || today,
                        lastAttendanceDate: today,
                        points: currentPoints,
                        alreadyRecordedAttendanceToday: true
                    };
                } else {
                    const newPoints = currentPoints + attendancePoints;
                    streakResult = {
                        userId: targetDocId,
                        userName: data.userName || userName,
                        streakCount: data.streakCount || 1,
                        lastVisitDate: data.lastVisitDate || today,
                        lastAttendanceDate: today,
                        points: newPoints
                    };
                    transaction.set(engagementRef, {
                        points: newPoints,
                        lastAttendanceDate: today,
                        lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    const logRef = db.collection('gamification_logs').doc();
                    transaction.set(logRef, {
                        userId: targetDocId,
                        userUid: uid,
                        type: 'ATTENDANCE',
                        pointsAwarded: attendancePoints,
                        date: today,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            }
        } else {
            // Standard Daily Login Streak Visit Flow
            if (!streakSnap.exists) {
                const totalPoints = existingUidPoints + streakPoints;
                streakResult = {
                    userId: targetDocId,
                    userName,
                    streakCount: (uidSnap && uidSnap.exists) ? (uidSnap.data().streakCount || 1) : 1,
                    lastVisitDate: today,
                    points: totalPoints
                };
                transaction.set(engagementRef, {
                    ...streakResult,
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                });

                // Log to gamification_logs
                const logRef = db.collection('gamification_logs').doc();
                transaction.set(logRef, {
                    userId: targetDocId,
                    userUid: uid,
                    type: 'STREAK',
                    streakCount: 1,
                    pointsAwarded: streakPoints,
                    date: today,
                    timestamp: admin.firestore.FieldValue.serverTimestamp()
                });
            } else {
                const data = streakSnap.data();
                const lastVisit = data.lastVisitDate;
                let newCount = data.streakCount || 0;
                let currentPoints = Number(data.points || 0) + existingUidPoints;

                if (lastVisit === today) {
                    // Already visited today — keep existing streak and merge UID points if any
                    if (existingUidPoints > 0) {
                        transaction.set(engagementRef, {
                            points: currentPoints,
                            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                        }, { merge: true });
                    }
                    streakResult = {
                        userId: targetDocId,
                        userName: data.userName || userName,
                        streakCount: newCount,
                        lastVisitDate: today,
                        points: currentPoints,
                        alreadyRecordedToday: true
                    };
                } else {
                    if (lastVisit === yesterday) {
                        // Consecutive visit
                        newCount += 1;
                        currentPoints += streakPoints;
                    } else {
                        // Broken streak, reset to 1
                        newCount = 1;
                        currentPoints += streakPoints;
                    }

                    streakResult = {
                        userId: targetDocId,
                        userName,
                        streakCount: newCount,
                        lastVisitDate: today,
                        points: currentPoints
                    };

                    transaction.set(engagementRef, {
                        ...streakResult,
                        lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                    }, { merge: true });

                    // Log streak points with dual user reference (UDF13-04)
                    const logRef = db.collection('gamification_logs').doc();
                    transaction.set(logRef, {
                        userId: targetDocId,
                        userUid: uid,
                        type: 'STREAK',
                        streakCount: newCount,
                        pointsAwarded: streakPoints,
                        date: today,
                        timestamp: admin.firestore.FieldValue.serverTimestamp()
                    });
                }
            }
        }

        // Clean up redundant duplicate uid document if present to prevent duplicate leaderboard entries (UDF-AUD-177)
        if (targetDocId !== uid && uidSnap && uidSnap.exists) {
            transaction.delete(db.collection('user_engagement').doc(uid));
        }
    });

    return {
        success: true,
        streak: streakResult
    };
});

/**
 * 7. redeemRewardServer
 * Atomic point verification and voucher generation for employee reward redemptions.
 * Prevents race conditions, double-spending of points, and unauthorized voucher creation.
 */
exports.redeemRewardServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to redeem a reward.');
    }
    const token = request.auth.token || {};
    if (token.isDisabled === true || token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled or unverified.');
    }

    const uid = request.auth.uid;
    const db = admin.firestore();
    const isSuperAdmin = token.isSuperAdmin === true || SUPER_ADMIN_ROLE_IDS.has(token.roleId);
    await assertPortalWritable(db, isSuperAdmin);

    const { rewardTitle, pointsSpent } = request.data || {};
    const cost = Number(pointsSpent);

    if (!rewardTitle || typeof rewardTitle !== 'string' || !rewardTitle.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'rewardTitle is required.');
    }
    if (isNaN(cost) || cost <= 0) {
        throw new functions.https.HttpsError('invalid-argument', 'pointsSpent must be a positive number.');
    }

    // Determine target user document (#489: owner or SuperAdmin only; derive userName & siteId from DB)
    let targetDocId = uid;
    const requestedId = (request.data && typeof request.data.userId === 'string') ? request.data.userId.trim() : '';
    let userName = token.name || token.email || 'Employee';
    let targetSiteId = '';

    if (requestedId && requestedId !== uid && !requestedId.includes('/') && !requestedId.includes('..')) {
        if (token.employeeId === requestedId || token.portalId === requestedId || isSuperAdmin) {
            targetDocId = requestedId;
        } else {
            const empCheck = await resolveEmployeeDocAdmin(db, requestedId);
            if (empCheck && empCheck.exists && (empCheck.data().uid === uid || empCheck.data().linkedUid === uid)) {
                targetDocId = empCheck.id;
            } else {
                throw new functions.https.HttpsError('permission-denied', 'Cannot redeem rewards for another user.');
            }
        }
    } else if (targetDocId === uid) {
        const empSnap = await db.collection('employees').where('uid', '==', uid).limit(1).get();
        if (!empSnap.empty) {
            targetDocId = empSnap.docs[0].id;
        } else {
            const linkedSnap = await db.collection('employees').where('linkedUid', '==', uid).limit(1).get();
            if (!linkedSnap.empty) {
                targetDocId = linkedSnap.docs[0].id;
            }
        }
    }

    const redeemEmpSnap = await resolveEmployeeDocAdmin(db, targetDocId).catch(() => null);
    if (redeemEmpSnap && redeemEmpSnap.exists) {
        const redEmp = redeemEmpSnap.data() || {};
        userName = String(redEmp.applicantName || redEmp.name || redEmp.fullName || userName).trim();
        targetSiteId = String(redEmp.currentSiteId || redEmp.siteId || '').trim();
    }

    // Server-side reward cost verification against gamification_rules (UDF13-02)
    const defaultRewards = [
        { id: 'cap', name: 'UDF Branded Security Cap', cost: 300 },
        { id: 'bottle', name: 'Stainless Steel Water Bottle', cost: 500 },
        { id: 'jacket', name: 'Premium Warm Winter Jacket', cost: 1200 }
    ];
    const rulesSnap = await db.collection('settings').doc('gamification_rules').get();
    const rulesData = rulesSnap.exists ? (rulesSnap.data() || {}) : {};
    const rewardsList = (Array.isArray(rulesData.rewards) && rulesData.rewards.length > 0)
        ? rulesData.rewards
        : defaultRewards;
    const matchedReward = rewardsList.find(r => r && (
        (r.id && r.id === request.data.rewardId) ||
        ((r.name || r.title || '').trim().toLowerCase() === rewardTitle.trim().toLowerCase())
    ));
    if (!matchedReward) {
        throw new functions.https.HttpsError('not-found', `Reward "${rewardTitle.trim()}" is not in the active rewards catalog.`);
    }
    const verifiedCost = Number(matchedReward.cost ?? matchedReward.pointsCost);
    if (!Number.isInteger(verifiedCost) || verifiedCost <= 0) {
        throw new functions.https.HttpsError('failed-precondition', 'Invalid reward cost configuration.');
    }

    const engagementRef = db.collection('user_engagement').doc(targetDocId);
    const redemptionRef = db.collection('reward_redemptions').doc();
    const logRef = db.collection('gamification_logs').doc();

    const crypto = require('crypto');
    const randToken = crypto.randomBytes(4).toString('hex').toUpperCase();
    const year = new Date().getFullYear();
    const voucherCode = `UDF-RWD-${year}-${randToken}`;
    let remainingPoints = 0;

    await db.runTransaction(async (transaction) => {
        const engagementSnap = await transaction.get(engagementRef);
        let uidSnap = null;
        if (targetDocId !== uid) {
            uidSnap = await transaction.get(db.collection('user_engagement').doc(uid));
        }

        let currentPoints = engagementSnap.exists ? Number(engagementSnap.data().points || 0) : 0;
        if (targetDocId !== uid && uidSnap && uidSnap.exists) {
            currentPoints += Number(uidSnap.data().points || 0);
        }

        if (currentPoints < verifiedCost) {
            throw new functions.https.HttpsError(
                'failed-precondition',
                `Insufficient points. You have ${currentPoints} points, but ${verifiedCost} are required for "${rewardTitle.trim()}".`
            );
        }

        remainingPoints = currentPoints - verifiedCost;

        // Deduct points
        transaction.set(engagementRef, {
            points: remainingPoints,
            ...(targetSiteId ? { siteId: targetSiteId } : {}),
            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });

        // Clean up redundant duplicate uid document if present to prevent duplicate leaderboard entries (UDF-AUD-177)
        if (targetDocId !== uid && uidSnap && uidSnap.exists) {
            transaction.delete(db.collection('user_engagement').doc(uid));
        }

        // Create redemption record
        transaction.set(redemptionRef, {
            id: redemptionRef.id,
            userId: targetDocId,
            userUid: uid,
            userName,
            ...(targetSiteId ? { siteId: targetSiteId } : {}),
            rewardTitle: rewardTitle.trim(),
            pointsSpent: verifiedCost,
            voucherCode,
            status: 'pending',
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });

        // Add to immutable gamification_logs (UDF13-04)
        transaction.set(logRef, {
            userId: targetDocId,
            userUid: uid,
            type: 'REDEMPTION',
            rewardTitle: rewardTitle.trim(),
            pointsDeducted: verifiedCost,
            voucherCode,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    return {
        success: true,
        redemptionId: redemptionRef.id,
        voucherCode,
        pointsSpent: verifiedCost,
        remainingPoints
    };
});

/**
 * 8. sendNotificationServer
 * Server-authorized notification dispatcher. Prevents unprivileged clients from broadcasting
 * fake ROLE: announcements or spamming other employee accounts.
 */
exports.sendNotificationServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to send notifications.');
    }
    const token = request.auth.token || {};
    if (token.isDisabled === true) {
        throw new functions.https.HttpsError('permission-denied', 'Account is disabled.');
    }
    // Reject anonymous users from dispatching system notifications (UDF-AUD-108)
    if (token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Anonymous users cannot dispatch system notifications.');
    }

    const { targetUserId, message, type, link, metadata, id: clientProvidedId } = request.data || {};

    if (!targetUserId || typeof targetUserId !== 'string' || !targetUserId.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'targetUserId is required.');
    }
    if (!message || typeof message !== 'string' || !message.trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'message is required.');
    }

    const uid = request.auth.uid;
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, uid, token, { allowEmployee: true, includeSupervisorSites: true });
    const isSuperAdmin = authz.isSuperAdmin;
    const isAdmin = authz.isActiveStaff;
    await assertPortalWritable(db, isSuperAdmin);

    // UDF-F12: Rate limit, payload caps, and safe link validation
    const notifRl = await checkDistributedRateLimit(db, `notif_${uid}`, 20, 60 * 1000);
    if (!notifRl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many notifications sent. Please wait a minute.');
    }

    const safeMessage = message.trim().slice(0, 1000);
    let safeLink = null;
    if (link !== undefined && link !== null && String(link).trim() !== '') {
        const rawLink = String(link).trim();
        if (rawLink.startsWith('/') && !rawLink.startsWith('//')) {
            safeLink = rawLink.slice(0, 500);
        } else {
            try {
                const parsed = new URL(rawLink);
                const host = parsed.hostname.toLowerCase();
                if (parsed.protocol === 'https:' && (host === 'udfonline.in' || host.endsWith('.udfonline.in'))) {
                    safeLink = rawLink.slice(0, 500);
                } else {
                    throw new functions.https.HttpsError('invalid-argument', 'Notification link must point to udfonline.in or a relative path.');
                }
            } catch (urlErr) {
                if (urlErr instanceof functions.https.HttpsError) throw urlErr;
                throw new functions.https.HttpsError('invalid-argument', 'Invalid notification link URL.');
            }
        }
    }
    let safeMetadata = null;
    if (metadata && typeof metadata === 'object') {
        try {
            const serialized = JSON.stringify(metadata);
            if (serialized.length > 4000) {
                throw new functions.https.HttpsError('invalid-argument', 'Notification metadata exceeds maximum allowed size.');
            }
            safeMetadata = metadata;
        } catch (metaErr) {
            if (metaErr instanceof functions.https.HttpsError) throw metaErr;
            throw new functions.https.HttpsError('invalid-argument', 'Invalid notification metadata.');
        }
    }

    const trimmedTarget = targetUserId.trim();
    if (trimmedTarget.includes('/')) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid targetUserId format.');
    }

    // 1. Check broadcast permissions (UDF-AUD-11 / UDF-AUD-238)
    const isBroadcast = trimmedTarget.startsWith('ROLE:') || trimmedTarget === 'all_admins' || trimmedTarget === 'admin';

    if (isBroadcast) {
        const BROADCAST_ALLOWED_PERMS = [
            'MANAGE_SYSTEM', 'MANAGE_WORKFLOWS', 'NOTIFICATIONS_BROADCAST',
            'SUBMISSIONS_APPROVE', 'LEAVES_APPROVE', 'RESIGNATIONS_APPROVE',
            'ACCOUNT_UPDATES_APPROVE', 'BGV_MANAGE', 'DISCIPLINE_MANAGE',
            'GRIEVANCES_MANAGE', 'REWARDS_MANAGE'
        ];
        const hasBroadcastPerm = isSuperAdmin || (
            isAdmin && BROADCAST_ALLOWED_PERMS.some(p => authz.permissions.includes(p))
        );
        if (!hasBroadcastPerm) {
            throw new functions.https.HttpsError('permission-denied', 'You do not have permission to broadcast system notifications.');
        }
        const targetRole = trimmedTarget.startsWith('ROLE:') ? trimmedTarget.slice(5).trim() : '';
        if (targetRole && SUPER_ADMIN_ROLE_IDS.has(targetRole) && !isSuperAdmin) {
            throw new functions.https.HttpsError('permission-denied', 'Only Super Administrators can broadcast notifications to Super Admin roles.');
        }
    } else {
        // Individual recipient check: Non-admins can send notifications to themselves or active non-restricted staff/supervisors;
        // #493: Branch-only staff without global scope can only message employees within their assigned sitesManaged.
        const isSelf = (trimmedTarget === uid || trimmedTarget === token.employeeId || trimmedTarget === token.portalId);
        if (!isSelf && !isAdmin) {
            const [staffSnap, userSnap] = await Promise.all([
                db.collection('staff_accounts').doc(trimmedTarget).get(),
                db.collection('users').doc(trimmedTarget).get()
            ]);
            const targetDoc = staffSnap.exists ? staffSnap.data() : (userSnap.exists ? userSnap.data() : null);
            const targetIsActiveStaff = Boolean(
                targetDoc &&
                targetDoc.isDisabled !== true &&
                targetDoc.isActive !== false &&
                targetDoc.type !== 'Employee' &&
                !NON_ADMIN_ROLE_IDS.has(targetDoc.roleId)
            );
            if (!targetIsActiveStaff) {
                throw new functions.https.HttpsError('permission-denied', 'Non-administrative users cannot send notifications to other employees.');
            }
        } else if (!isSelf && isAdmin && !isSuperAdmin) {
            const hasGlobalScope =
                authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('SUBMISSIONS_VIEW_SCOPE_ALL') ||
                authz.permissions.includes('MANAGE_ALL_SITES');
            if (!hasGlobalScope) {
                const [staffSnap, userSnap] = await Promise.all([
                    db.collection('staff_accounts').doc(trimmedTarget).get(),
                    db.collection('users').doc(trimmedTarget).get()
                ]);
                const isTargetStaff = staffSnap.exists || userSnap.exists;
                if (!isTargetStaff) {
                    const empSnap = await resolveEmployeeDocAdmin(db, trimmedTarget).catch(() => null);
                    // H-10: Fail closed when target employee cannot be resolved for a site-restricted sender
                    if (!empSnap || !empSnap.exists) {
                        throw new functions.https.HttpsError('permission-denied', 'Target employee could not be verified within your assigned sites.');
                    }
                    const ed = empSnap.data() || {};
                    const empSiteId = String(ed.currentSiteId || ed.siteId || '').trim();
                    if (!empSiteId || !authz.sitesManaged.includes(empSiteId)) {
                        throw new functions.https.HttpsError('permission-denied', 'You cannot send notifications to employees outside your assigned sites.');
                    }
                }
            }
        }
    }
    // Document collision / overwrite protection (UDF-AUD-108 / UDF-F12 / H-10: atomic .create())
    let notifId = db.collection('notifications').doc().id;
    let usedClientId = false;
    if (typeof clientProvidedId === 'string' && clientProvidedId.trim()) {
        const candidateId = clientProvidedId.trim();
        if (candidateId.includes('/') || candidateId.includes('..')) {
            throw new functions.https.HttpsError('invalid-argument', 'Invalid notification ID format.');
        }
        notifId = candidateId;
        usedClientId = true;
    }

    const notifDoc = {
        id: notifId,
        targetUserId: trimmedTarget,
        message: safeMessage,
        type: type || 'info',
        link: safeLink,
        metadata: safeMetadata,
        read: false,
        readBy: [],
        senderId: uid,
        senderName: token.name || token.email || 'System',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        timestamp: new Date().toISOString()
    };

    try {
        await db.collection('notifications').doc(notifId).create(notifDoc);
    } catch (createErr) {
        if (usedClientId && (createErr?.code === 6 || String(createErr?.message || '').toLowerCase().includes('already exists'))) {
            throw new functions.https.HttpsError('already-exists', 'A notification with this ID already exists.');
        }
        throw createErr;
    }

    return {
        success: true,
        notificationId: notifId
    };
});

/**
 * 9. completeBgvReviewServer
 * Server-enforced Background Verification approval, rejection, and atomic employee badge sync.
 * Prevents clients from spoofing BGV clearance without audited authority.
 */
exports.completeBgvReviewServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to review BGV.');
    }
    const token = request.auth.token || {};
    const db = admin.firestore();
    const authz = await resolveStaffAuthz(db, request.auth.uid, token, { includeSupervisorSites: true });
    // #537: Explicitly require active (non-disabled) staff account
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const isSuperAdmin = authz.isSuperAdmin;
    const permissions = authz.permissions;

    const {
        recordId,
        employeeId,
        action, // 'APPROVE' | 'REJECT'
        notes,
        rejectionReason,
        bgvDocumentUrl,
        bgvDocumentPath,
        bgvDocumentName,
        vendorName,
        vendorCaseId
    } = request.data || {};

    // #537: Strictly validate recordId format
    if (!recordId || typeof recordId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(recordId)) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid recordId is required.');
    }
    if (action !== 'APPROVE' && action !== 'REJECT') {
        throw new functions.https.HttpsError('invalid-argument', 'action must be "APPROVE" or "REJECT".');
    }

    const hasBgvPerm = isSuperAdmin ||
        permissions.includes('BGV_APPROVE_REJECT') ||
        permissions.includes('BGV_MANAGE');

    if (!hasBgvPerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to approve or reject BGV.');
    }

    const bgvRef = db.collection('bgv_records').doc(recordId);
    const bgvSnap = await bgvRef.get();

    if (!bgvSnap.exists) {
        throw new functions.https.HttpsError('not-found', `BGV record "${recordId}" not found.`);
    }

    const bgvData = bgvSnap.data();
    const targetEmpId = bgvData.employeeId;
    if (employeeId && bgvData.employeeId && employeeId.trim() !== String(bgvData.employeeId).trim()) {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId does not match the BGV record.');
    }
    const safeTargetEmpId = String(targetEmpId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const isValidBgvStorageRef = (val) => {
        if (typeof val !== 'string') return false;
        const clean = val.trim();
        if (!clean || clean.includes('..') || clean.includes('\\')) return false;
        const allowedPrefixes = [`employees/${safeTargetEmpId}/bgv/`];
        if (targetEmpId && !String(targetEmpId).includes('..') && !String(targetEmpId).includes('\\')) {
            allowedPrefixes.push(`employees/${String(targetEmpId).trim()}/bgv/`);
        }
        return allowedPrefixes.some(p => clean.startsWith(p) && clean.length > p.length);
    };
    if (bgvDocumentPath !== undefined && bgvDocumentPath !== null && bgvDocumentPath !== '') {
        if (!isValidBgvStorageRef(bgvDocumentPath)) {
            throw new functions.https.HttpsError('invalid-argument', 'bgvDocumentPath must reside under this employee\'s BGV folder.');
        }
    }
    if (bgvDocumentUrl !== undefined && bgvDocumentUrl !== null && bgvDocumentUrl !== '') {
        if (!isValidBgvStorageRef(bgvDocumentUrl)) {
            throw new functions.https.HttpsError('invalid-argument', 'bgvDocumentUrl must reference this employee\'s BGV folder.');
        }
    }
    const empSnap = await resolveEmployeeDocAdmin(db, targetEmpId);
    const empData = empSnap && empSnap.exists ? empSnap.data() : {};
    const empSiteId = bgvData.siteId || empData.currentSiteId || empData.siteId || '';

    // H-03: Module-only BGV global scope + transactional finalized-state check
    const hasBgvGlobalScope = isSuperAdmin || permissions.includes('BGV_VIEW_SCOPE_ALL');
    const FINAL_BGV_SET = new Set(['completed', 'failed', 'rejected', 'verified', 'cleared']);

    const approverName = authz.name || token.name || token.email || 'Admin';
    const nowIso = new Date().toISOString();
    let finalStatus = '';
    let notificationMessage = '';

    await db.runTransaction(async (tx) => {
        const freshBgvSnap = await tx.get(bgvRef);
        if (!freshBgvSnap.exists) {
            throw new functions.https.HttpsError('not-found', `BGV record "${recordId}" not found.`);
        }
        const freshBgvData = freshBgvSnap.data() || {};
        const currentBgvStatus = String(freshBgvData.status || '').trim().toLowerCase();
        if (FINAL_BGV_SET.has(currentBgvStatus)) {
            throw new functions.https.HttpsError('failed-precondition', `BGV record is already finalized ("${freshBgvData.status}").`);
        }

        const authSiteId = freshBgvData.siteId || empData.currentSiteId || empData.siteId || '';
        if (!hasBgvGlobalScope && (!authSiteId || !authz.sitesManaged.includes(authSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You do not have management authority for site "${authSiteId || 'Unassigned'}".`);
        }

        if (action === 'APPROVE') {
            finalStatus = 'Completed';
            const bgvUpdates = {
                status: finalStatus,
                approvedBy: approverName,
                approvedDate: nowIso,
                approvedAt: admin.firestore.FieldValue.serverTimestamp(),
                notes: (notes || freshBgvData.notes || '').trim(),
                updatedAt: nowIso
            };
            if (bgvDocumentUrl) bgvUpdates.bgvDocumentUrl = bgvDocumentUrl;
            if (bgvDocumentPath) bgvUpdates.bgvDocumentPath = bgvDocumentPath;
            if (bgvDocumentName) bgvUpdates.bgvDocumentName = bgvDocumentName;
            if (vendorName) bgvUpdates.vendorName = vendorName.trim();
            if (vendorCaseId) bgvUpdates.vendorCaseId = vendorCaseId.trim();

            tx.update(bgvRef, bgvUpdates);

            if (empSnap && empSnap.exists) {
                tx.update(empSnap.ref, {
                    bgvStatus: finalStatus,
                    bgvCompletedAt: nowIso,
                    bgvNotes: (notes || '').trim(),
                    updatedAt: nowIso
                });
            }

            notificationMessage = 'Your Background Verification (BGV) has been verified and marked Completed.';
        } else {
            finalStatus = 'Failed';
            const reason = (rejectionReason || notes || 'Adverse findings').trim();
            const bgvUpdates = {
                status: finalStatus,
                rejectionReason: reason,
                rejectedBy: approverName,
                rejectedDate: nowIso,
                rejectedAt: admin.firestore.FieldValue.serverTimestamp(),
                notes: `Adverse / Rejected by ${approverName}: ${reason}`,
                updatedAt: nowIso
            };

            tx.update(bgvRef, bgvUpdates);

            if (empSnap && empSnap.exists) {
                tx.update(empSnap.ref, {
                    bgvStatus: finalStatus,
                    bgvNotes: `Adverse / Rejected: ${reason}`,
                    updatedAt: nowIso
                });
            }

            notificationMessage = `Your Background Verification (BGV) status was updated: Adverse findings recorded. Reason: ${reason}`;
        }

        // Direct notification to employee
        if (empSnap && empSnap.exists) {
            const notifTarget = empSnap.data().employeeId || empSnap.id;
            const notifRef = db.collection('notifications').doc();
            tx.set(notifRef, {
                id: notifRef.id,
                targetUserId: notifTarget,
                message: notificationMessage,
                type: action === 'APPROVE' ? 'success' : 'error',
                read: false,
                senderId: request.auth.uid,
                senderName: approverName,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                timestamp: nowIso
            });
        }

        // Audit Log
        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: action === 'APPROVE' ? 'BGV_APPROVE' : 'BGV_REJECT',
            actionType: action === 'APPROVE' ? 'APPROVAL' : 'REJECTION',
            category: 'BGV',
            targetModule: 'BGV',
            targetId: recordId,
            actorId: request.auth.uid,
            actorEmail: token.email || 'Admin',
            actorName: approverName || token.name || 'Admin',
            details: `${approverName} marked BGV for ${targetEmpId || recordId} as "${finalStatus}". Notes/Reason: ${notes || rejectionReason || 'None'}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    return {
        success: true,
        recordId,
        employeeId: targetEmpId,
        status: finalStatus
    };
});

/**
 * updateEmployeeIdServer (UDF-AUD-103)
 * Atomically updates an employee's Employee ID across onboarding_submissions, employees,
 * linked HR collections, optional ID-prefixed Storage folders, and Firebase Auth custom claims.
 */
exports.updateEmployeeIdServer = secureOnCall({ timeoutSeconds: 120 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token);
    await assertPortalWritable(db, authz.isSuperAdmin);

    const canEdit = authz.isSuperAdmin || (
        authz.isActiveStaff && (
            authz.permissions.includes('EMPLOYEES_CORRECT_ID') ||
            authz.permissions.includes('EMPLOYEES_EDIT_PROFILE') ||
            authz.permissions.includes('SUBMISSIONS_APPROVE')
        )
    );
    if (!canEdit) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to update Employee IDs.');
    }

    const { submissionId, oldId, newId } = request.data || {};
    const cleanSubId = String(submissionId || '').trim();
    const cleanOldIdInput = String(oldId || '').trim().toUpperCase();
    const cleanNewId = String(newId || '').trim().toUpperCase();
    if (!cleanSubId || !cleanNewId || !/^[A-Z0-9_-]{3,40}$/.test(cleanNewId)) {
        throw new functions.https.HttpsError('invalid-argument', 'Valid submissionId and newId (3-40 letters/digits/_/-) are required.');
    }

    // Enforce global uniqueness across employees and onboarding_submissions (excluding target records)
    const [existingEmpSnap, existingSubSnap] = await Promise.all([
        db.collection('employees').where('employeeId', '==', cleanNewId).limit(5).get(),
        db.collection('onboarding_submissions').where('employeeId', '==', cleanNewId).limit(5).get()
    ]);

    let subSnap = await resolveSubmissionDocAdmin(db, cleanSubId, cleanSubId);
    const serverSubEmpId = subSnap?.exists ? String(subSnap.data()?.employeeId || '').trim().toUpperCase() : '';
    const empSnap = (await resolveEmployeeDocAdmin(db, cleanSubId)) || (serverSubEmpId ? await resolveEmployeeDocAdmin(db, serverSubEmpId) : null);
    if (!subSnap && empSnap?.exists) {
        const empEmpIdFromDb = String(empSnap.data()?.employeeId || '').trim().toUpperCase();
        const empSubIdFromDb = String(empSnap.data()?.submissionId || '').trim();
        subSnap = await resolveSubmissionDocAdmin(db, empEmpIdFromDb || undefined, empSubIdFromDb || undefined);
    }
    const finalSubEmpId = subSnap?.exists ? String(subSnap.data()?.employeeId || '').trim().toUpperCase() : '';
    if (subSnap?.exists && empSnap?.exists && empSnap.id !== subSnap.id && finalSubEmpId && String(empSnap.data()?.employeeId || '').trim().toUpperCase() !== finalSubEmpId) {
        throw new functions.https.HttpsError('failed-precondition', 'Resolved employee and submission records do not match.');
    }

    if ((!subSnap || !subSnap.exists) && (!empSnap || !empSnap.exists)) {
        throw new functions.https.HttpsError('not-found', `Record "${cleanSubId}" not found.`);
    }

    const subData = subSnap?.exists ? (subSnap.data() || {}) : {};
    const empData = empSnap?.exists ? (empSnap.data() || {}) : {};

    // Site authorization check for non-global staff (H-08: EMPLOYEES_VIEW_SCOPE_ALL only)
    if (!authz.isSuperAdmin) {
        const hasGlobalScope = authz.permissions.includes('EMPLOYEES_VIEW_SCOPE_ALL');
        const targetSites = Array.from(new Set([
            empData.currentSiteId,
            empData.siteId,
            subData.siteId,
            ...(Array.isArray(empData.assignedSiteIds) ? empData.assignedSiteIds : [])
        ].filter(Boolean)));
        if (!hasGlobalScope && !targetSites.some(s => authz.sitesManaged.includes(s))) {
            throw new functions.https.HttpsError('permission-denied', 'You are not authorized for this employee site.');
        }
    }

    const empConflict = existingEmpSnap.docs.some(d => d.id !== empSnap?.id && d.id !== cleanSubId);
    const subConflict = existingSubSnap.docs.some(d => d.id !== subSnap?.id && d.id !== cleanSubId);
    if (empConflict || subConflict) {
        throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanNewId}" is already taken.`);
    }

    const effectiveOldId = String(empData.employeeId || subData.employeeId || '').trim().toUpperCase();
    if (cleanOldIdInput && effectiveOldId && cleanOldIdInput !== effectiveOldId) {
        throw new functions.https.HttpsError('failed-precondition', `Provided oldId "${cleanOldIdInput}" does not match current record Employee ID "${effectiveOldId}".`);
    }
    const nowIso = new Date().toISOString();

    const copiedDestPaths = new Set();
    const rewriteIdPathsDeep = (val, oldPref, newPref) => {
        if (!oldPref || oldPref === newPref || !val) return val;
        if (typeof val === 'string') {
            if (!val.startsWith(oldPref)) return val;
            const dest = val.replace(oldPref, newPref);
            return copiedDestPaths.has(dest) ? dest : val;
        }
        if (Array.isArray(val)) return val.map(v => rewriteIdPathsDeep(v, oldPref, newPref));
        if (typeof val === 'object') {
            const out = {};
            for (const [k, v] of Object.entries(val)) {
                out[k] = rewriteIdPathsDeep(v, oldPref, newPref);
            }
            return out;
        }
        return val;
    };

    let oldStoragePrefix = '';
    let newStoragePrefix = '';
    if (effectiveOldId && effectiveOldId !== cleanNewId && effectiveOldId !== cleanSubId && effectiveOldId !== empSnap?.id) {
        oldStoragePrefix = `employees/${effectiveOldId}/`;
        newStoragePrefix = `employees/${cleanNewId}/`;
        try {
            const bucket = admin.storage().bucket();
            const [files] = await bucket.getFiles({ prefix: oldStoragePrefix });
            for (const f of files) {
                const dest = f.name.replace(oldStoragePrefix, newStoragePrefix);
                try {
                    await f.copy(dest);
                    copiedDestPaths.add(dest);
                } catch (copyErr) {
                    console.warn(`[updateEmployeeIdServer] Skipped failed copy ${f.name} -> ${dest}:`, copyErr.message);
                }
            }
        } catch (storageErr) {
            console.warn('[updateEmployeeIdServer] Storage migration warning:', storageErr.message);
        }
    }

    const updateDriveFolder = (folderName) => {
        if (!folderName || typeof folderName !== 'string') return folderName;
        if (effectiveOldId && folderName.startsWith(`${effectiveOldId} - `)) {
            return `${cleanNewId} - ${folderName.slice(effectiveOldId.length + 3)}`;
        }
        return folderName;
    };

    const ops = [];
    if (subSnap && subSnap.exists) {
        const subUpdates = {
            employeeId: cleanNewId,
            updatedAt: nowIso
        };
        if (subData.driveFolderName) subUpdates.driveFolderName = updateDriveFolder(subData.driveFolderName);
        if (oldStoragePrefix && subData.formData) subUpdates.formData = rewriteIdPathsDeep(subData.formData, oldStoragePrefix, newStoragePrefix);
        if (oldStoragePrefix && subData.data) subUpdates.data = rewriteIdPathsDeep(subData.data, oldStoragePrefix, newStoragePrefix);
        ops.push({ ref: subSnap.ref, data: subUpdates });
    }

    if (empSnap && empSnap.exists) {
        const empUpdates = {
            employeeId: cleanNewId,
            updatedAt: nowIso
        };
        if (empData.driveFolderName) empUpdates.driveFolderName = updateDriveFolder(empData.driveFolderName);
        if (oldStoragePrefix && empData.profileData) empUpdates.profileData = rewriteIdPathsDeep(empData.profileData, oldStoragePrefix, newStoragePrefix);
        if (oldStoragePrefix && empData.data) empUpdates.data = rewriteIdPathsDeep(empData.data, oldStoragePrefix, newStoragePrefix);
        ops.push({ ref: empSnap.ref, data: empUpdates });
    }

    if (effectiveOldId && effectiveOldId !== cleanNewId) {
        const linkedQueries = [
            { col: 'leave_requests', field: 'employeeId' },
            { col: 'leave_balances', field: 'employeeId' },
            { col: 'leave_ledger', field: 'employeeId' },
            { col: 'resignations', field: 'employeeId' },
            { col: 'account_updates', field: 'employeeId' },
            { col: 'bgv_records', field: 'employeeId' },
            { col: 'disciplinary_actions', field: 'employeeId' },
            { col: 'attendance', field: 'employeeId' },
            { col: 'correction_requests', field: 'targetId' },
            { col: 'notifications', field: 'targetUserId' },
            { col: 'legacy_employee_imports', field: 'finalEmployeeId' }
        ];
        const snaps = await Promise.all(
            linkedQueries.map(({ col, field }) => db.collection(col).where(field, '==', effectiveOldId).get())
        );
        snaps.forEach((snap, idx) => {
            const { field } = linkedQueries[idx];
            snap.forEach(docSnap => {
                ops.push({ ref: docSnap.ref, data: { [field]: cleanNewId, updatedAt: nowIso } });
            });
        });
    }

    // Atomic uniqueness re-check + reservation on primary docs and _employee_id_locks (#514)
    if (empSnap?.exists || subSnap?.exists) {
        const canonicalSubId = subSnap?.id || empSnap?.id || cleanSubId;
        const newLockRef = db.collection('_employee_id_locks').doc(cleanNewId);
        const oldLockRef = (effectiveOldId && effectiveOldId !== cleanNewId)
            ? db.collection('_employee_id_locks').doc(effectiveOldId)
            : null;
        await db.runTransaction(async (tx) => {
            const [txEmpSnap, txSubSnap, newLockSnap, oldLockSnap] = await Promise.all([
                tx.get(db.collection('employees').where('employeeId', '==', cleanNewId).limit(5)),
                tx.get(db.collection('onboarding_submissions').where('employeeId', '==', cleanNewId).limit(5)),
                tx.get(newLockRef),
                oldLockRef ? tx.get(oldLockRef) : Promise.resolve(null)
            ]);
            const hasEmpConflict = txEmpSnap.docs.some(d => d.id !== empSnap?.id && d.id !== cleanSubId);
            const hasSubConflict = txSubSnap.docs.some(d => d.id !== subSnap?.id && d.id !== cleanSubId);
            const allowedOwners = new Set([canonicalSubId, empSnap?.id, cleanSubId].filter(Boolean));
            const lockOwnerSubId = newLockSnap.exists ? String(newLockSnap.data()?.submissionId || '').trim() : '';
            const hasLockConflict = newLockSnap.exists && !allowedOwners.has(lockOwnerSubId);
            if (hasEmpConflict || hasSubConflict || hasLockConflict) {
                throw new functions.https.HttpsError('already-exists', `Employee ID "${cleanNewId}" is already taken.`);
            }
            if (subSnap?.exists) {
                tx.update(subSnap.ref, { employeeId: cleanNewId, lastUpdated: nowIso });
            }
            if (empSnap?.exists) {
                tx.update(empSnap.ref, { employeeId: cleanNewId, lastUpdated: nowIso });
            }
            tx.set(newLockRef, {
                submissionId: canonicalSubId,
                employeeId: cleanNewId,
                createdAt: newLockSnap.exists ? (newLockSnap.data()?.createdAt || nowIso) : nowIso,
                updatedAt: nowIso
            });
            if (oldLockRef && oldLockSnap?.exists) {
                const oldOwnerSubId = String(oldLockSnap.data()?.submissionId || '').trim();
                if (allowedOwners.has(oldOwnerSubId)) {
                    tx.delete(oldLockRef);
                }
            }
        });
    }

    // Commit remaining field rewrites and linked records in safe chunks <= 450 operations
    for (let i = 0; i < ops.length; i += 450) {
        const b = db.batch();
        ops.slice(i, i + 450).forEach(op => b.update(op.ref, op.data));
        await b.commit();
    }

    // Update Auth custom claims for linked Auth UIDs and revoke active refresh tokens
    const linkedUids = Array.from(new Set([
        empData.linkedUid,
        empData.uid,
        empData.googleUid,
        subData.linkedUid,
        subData.uid,
        subData.googleUid
    ].filter(u => typeof u === 'string' && u.trim() !== '' && u !== 'none')));
    for (const targetUid of linkedUids) {
        try {
            const u = await admin.auth().getUser(targetUid);
            const claims = { ...(u.customClaims || {}), employeeId: cleanNewId };
            await admin.auth().setCustomUserClaims(targetUid, claims);
            await admin.auth().revokeRefreshTokens(targetUid);
        } catch (claimErr) {
            console.warn(`[updateEmployeeIdServer] Claim sync warning for ${targetUid}:`, claimErr.message);
        }
    }

    await db.collection('audit_logs').add({
        action: 'UPDATE',
        actionType: 'UPDATE',
        category: 'EMPLOYEES',
        targetModule: 'EMPLOYEES',
        targetId: cleanSubId,
        actorId: uid,
        actorEmail: token.email || 'Admin',
        actorName: authz.name || token.name || 'Admin',
        details: `Updated Employee ID from ${effectiveOldId || 'Unassigned'} to ${cleanNewId} (Submission: ${cleanSubId}, Linked records updated: ${ops.length})`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        submissionId: cleanSubId,
        oldId: effectiveOldId,
        newId: cleanNewId,
        updatedRecords: ops.length
    };
});

/**
 * updateStaffUserServer (UDF-AUD-126, UDF-AUD-127, UDF-AUD-292, UDF-AUD-293, UDF-AUD-483)
 * Atomically updates allowlisted staff profile fields (MANAGE_STAFF / SuperAdmin) OR
 * permissionOverrides + allowedPrefillFieldIds (MANAGE_ROLES / MANAGE_STAFF / SuperAdmin),
 * synchronizes Firebase Auth email/displayName, recomputes claims, and updates settings/sites.
 */
exports.updateStaffUserServer = secureOnCall({ timeoutSeconds: 60 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated.');
    }

    const db = admin.firestore();
    const callerUid = request.auth.uid;
    const callerToken = request.auth.token || {};
    const callerAuthz = await resolveStaffAuthz(db, callerUid, callerToken);

    const isOverridesOnly = request.data?.overridesOnly === true;
    const canManageStaff = callerAuthz.isSuperAdmin || (callerAuthz.isActiveStaff && callerAuthz.permissions.includes('MANAGE_STAFF'));
    const canManageOverrides = canManageStaff || (callerAuthz.isActiveStaff && callerAuthz.permissions.includes('MANAGE_ROLES'));

    if (isOverridesOnly ? !canManageOverrides : !canManageStaff) {
        throw new functions.https.HttpsError(
            'permission-denied',
            isOverridesOnly
                ? 'Missing MANAGE_ROLES or MANAGE_STAFF permission to update staff overrides.'
                : 'Missing MANAGE_STAFF permission to update staff accounts.'
        );
    }

    await assertPortalWritable(db, callerAuthz.isSuperAdmin);

    const {
        uid,
        name,
        email,
        username,
        roleId,
        phoneNumber,
        sitesManaged,
        allowedPrefillFieldIds,
        permissionOverrides
    } = request.data || {};

    const cleanUid = String(uid || '').trim();
    if (!cleanUid) {
        throw new functions.https.HttpsError('invalid-argument', 'uid is required.');
    }

    const staffRef = db.collection('staff_accounts').doc(cleanUid);
    const legacyUserRef = db.collection('users').doc(cleanUid);
    const [staffSnap, legacyUserSnap] = await Promise.all([staffRef.get(), legacyUserRef.get()]);
    if (!staffSnap.exists && !legacyUserSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Staff account "${cleanUid}" not found.`);
    }

    const currentData = (staffSnap.exists ? staffSnap.data() : legacyUserSnap.data()) || {};
    const targetIsSuperAdmin = SUPER_ADMIN_ROLE_IDS.has(currentData.roleId) ||
        currentData.type === 'SuperAdmin' ||
        (Array.isArray(currentData.roles) && currentData.roles.some(r => SUPER_ADMIN_ROLE_IDS.has(r)));

    if (cleanUid !== callerUid && targetIsSuperAdmin) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot modify another SuperAdmin account.');
    }

    if (!callerAuthz.isSuperAdmin && cleanUid === callerUid) {
        throw new functions.https.HttpsError('permission-denied', 'Non-SuperAdmin staff cannot modify their own role, site scope, or permission overrides.');
    }

    if (isOverridesOnly) {
        // Phase 1 (#1): Enforce caller scope over target's existing role & existing elevated overrides in overridesOnly mode
        if (!callerAuthz.isSuperAdmin) {
            const RESTRICTED_STAFF_PRIVS = new Set(['MANAGE_SYSTEM', 'MANAGE_ROLES', 'MANAGE_STAFF']);
            const existingRoleId = String(currentData.roleId || '').trim();
            if (existingRoleId) {
                const existingRoleSnap = await db.collection('roles').doc(existingRoleId).get();
                if (existingRoleSnap.exists) {
                    const existingRolePerms = Array.isArray(existingRoleSnap.data()?.permissions) ? existingRoleSnap.data().permissions : [];
                    if (existingRolePerms.some(p => (RESTRICTED_STAFF_PRIVS.has(p) && !callerAuthz.permissions.includes(p)) || !callerAuthz.permissions.includes(p))) {
                        throw new functions.https.HttpsError('permission-denied', 'Cannot modify overrides for staff holding a role with permissions you do not hold.');
                    }
                }
            }
            const curOverridesObj = (currentData.permissionOverrides && typeof currentData.permissionOverrides === 'object')
                ? currentData.permissionOverrides
                : {};
            const elevatedExisting = Object.entries(curOverridesObj).filter(([, v]) => v === true).map(([k]) => k);
            if (elevatedExisting.some(p => !callerAuthz.permissions.includes(p))) {
                throw new functions.https.HttpsError('permission-denied', 'Cannot modify overrides for staff holding override permissions you do not hold.');
            }
        }
        const prevOverrides = (currentData.permissionOverrides && typeof currentData.permissionOverrides === 'object')
            ? currentData.permissionOverrides
            : {};
        const cleanOverrides = {};
        if (permissionOverrides && typeof permissionOverrides === 'object' && !Array.isArray(permissionOverrides)) {
            const RESTRICTED_OVERRIDE_PERMS = new Set(['MANAGE_SYSTEM', 'MANAGE_ROLES', 'MANAGE_STAFF']);
            for (const [permKey, permVal] of Object.entries(permissionOverrides)) {
                if (typeof permVal !== 'boolean') continue;
                const cleanKey = String(permKey || '').trim();
                if (!cleanKey) continue;
                if (
                    !callerAuthz.isSuperAdmin &&
                    permVal === true &&
                    prevOverrides[cleanKey] !== true &&
                    (RESTRICTED_OVERRIDE_PERMS.has(cleanKey) || !callerAuthz.permissions.includes(cleanKey))
                ) {
                    throw new functions.https.HttpsError(
                        'permission-denied',
                        `You cannot grant permission "${cleanKey}" that you do not hold or that requires SuperAdmin.`
                    );
                }
                cleanOverrides[cleanKey] = permVal;
            }
        }

        const cleanPrefill = Array.isArray(allowedPrefillFieldIds)
            ? Array.from(new Set(allowedPrefillFieldIds.filter(Boolean).map(String)))
            : [];
        const nowIso = new Date().toISOString();
        const overrideUpdates = {
            permissionOverrides: cleanOverrides,
            allowedPrefillFieldIds: cleanPrefill,
            updatedAt: nowIso,
            updatedBy: callerUid
        };

        await db.runTransaction(async (tx) => {
            if (staffSnap.exists) {
                tx.set(staffRef, overrideUpdates, {
                    mergeFields: ['permissionOverrides', 'allowedPrefillFieldIds', 'updatedAt', 'updatedBy']
                });
            }
            if (legacyUserSnap.exists) {
                tx.set(legacyUserRef, overrideUpdates, {
                    mergeFields: ['permissionOverrides', 'allowedPrefillFieldIds', 'updatedAt', 'updatedBy']
                });
            }
        });

        const overridesChanged = JSON.stringify(prevOverrides) !== JSON.stringify(cleanOverrides);
        if (overridesChanged) {
            const priorUser = await admin.auth().getUser(cleanUid).catch(() => null);
            const priorClaims = (priorUser && priorUser.customClaims) || null;
            const afterMerged = { ...currentData, ...overrideUpdates };
            const claimsRes = await computeAndApplyUserClaims(cleanUid, cleanUid, afterMerged).catch(() => null);

            if (hasStaffAccessDowngraded({
                priorClaims,
                newClaimsRes: claimsRes,
                beforeData: currentData,
                afterData: afterMerged
            })) {
                await admin.auth().revokeRefreshTokens(cleanUid).catch(() => { });
            }

            const tsUpdate = { claimsUpdatedAt: admin.firestore.FieldValue.serverTimestamp() };
            await Promise.all([
                staffSnap.exists ? staffRef.set(tsUpdate, { merge: true }).catch(() => { }) : Promise.resolve(),
                legacyUserSnap.exists ? legacyUserRef.set(tsUpdate, { merge: true }).catch(() => { }) : Promise.resolve()
            ]);
        }

        await db.collection('audit_logs').add({
            action: 'UPDATE',
            actionType: 'UPDATE',
            category: 'STAFF',
            targetModule: 'STAFF',
            targetId: cleanUid,
            actorId: callerUid,
            actorEmail: callerToken.email || 'Admin',
            actorName: callerAuthz.name || callerToken.name || 'Admin',
            details: `Updated permission overrides for staff account ${currentData.name || cleanUid} (${Object.keys(cleanOverrides).length} override rule(s))`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        }).catch(() => { });

        return {
            success: true,
            uid: cleanUid,
            emailChanged: false,
            updatedSites: null
        };
    }

    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanUsername = String(username || '').trim();
    const cleanRoleId = String(roleId || '').trim();
    if (!cleanName || !cleanEmail || !cleanUsername || !cleanRoleId) {
        throw new functions.https.HttpsError('invalid-argument', 'uid, name, email, username, and roleId are required.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid email format.');
    }

    if (cleanUid === callerUid && targetIsSuperAdmin && !SUPER_ADMIN_ROLE_IDS.has(cleanRoleId)) {
        throw new functions.https.HttpsError('permission-denied', 'Cannot demote your own SuperAdmin role.');
    }
    if (!callerAuthz.isSuperAdmin && SUPER_ADMIN_ROLE_IDS.has(cleanRoleId)) {
        throw new functions.https.HttpsError('permission-denied', 'Only a SuperAdmin can assign a SuperAdmin role.');
    }

    const targetRoleSnap = await db.collection('roles').doc(cleanRoleId).get();
    if (!targetRoleSnap.exists) {
        throw new functions.https.HttpsError('invalid-argument', `Role "${cleanRoleId}" does not exist.`);
    }
    if (!callerAuthz.isSuperAdmin) {
        const RESTRICTED_STAFF_PRIVS = new Set(['MANAGE_SYSTEM', 'MANAGE_ROLES', 'MANAGE_STAFF']);
        const assertRoleWithinCallerScope = (rolePerms = [], label = 'selected') => {
            const escalates = rolePerms.some(
                p => (RESTRICTED_STAFF_PRIVS.has(p) && !callerAuthz.permissions.includes(p)) || !callerAuthz.permissions.includes(p)
            );
            if (escalates) {
                throw new functions.https.HttpsError(
                    'permission-denied',
                    `Cannot modify staff holding or assigned a ${label} role with permissions you do not hold.`
                );
            }
        };
        const targetRolePerms = Array.isArray(targetRoleSnap.data()?.permissions) ? targetRoleSnap.data().permissions : [];
        assertRoleWithinCallerScope(targetRolePerms, 'target');

        const existingRoleId = String(currentData.roleId || '').trim();
        if (existingRoleId && existingRoleId !== cleanRoleId) {
            const existingRoleSnap = await db.collection('roles').doc(existingRoleId).get();
            if (existingRoleSnap.exists) {
                const existingRolePerms = Array.isArray(existingRoleSnap.data()?.permissions) ? existingRoleSnap.data().permissions : [];
                assertRoleWithinCallerScope(existingRolePerms, 'existing');
            }
        }

        // #487: Also ensure target's individual permissionOverrides do not grant higher privileges than the caller holds
        const targetOverrides = (currentData.permissionOverrides && typeof currentData.permissionOverrides === 'object')
            ? currentData.permissionOverrides
            : {};
        const elevatedOverridePerms = Object.entries(targetOverrides)
            .filter(([, val]) => val === true)
            .map(([k]) => k);
        if (elevatedOverridePerms.length > 0) {
            assertRoleWithinCallerScope(elevatedOverridePerms, 'existing override');
        }
    }

    const lowerUsername = cleanUsername.toLowerCase();
    const currentEmail = String(currentData.email || '').trim().toLowerCase();
    const currentUsernameLower = String(currentData.usernameLower || currentData.username || '').trim().toLowerCase();

    // Check username uniqueness if changed (Phase 1 #1: also check users collection)
    if (lowerUsername !== currentUsernameLower) {
        const [uSnap1, uSnap2, legacyU1, legacyU2] = await Promise.all([
            db.collection('staff_accounts').where('usernameLower', '==', lowerUsername).limit(5).get(),
            db.collection('staff_accounts').where('username', 'in', [cleanUsername, lowerUsername]).limit(5).get(),
            db.collection('users').where('usernameLower', '==', lowerUsername).limit(5).get(),
            db.collection('users').where('username', 'in', [cleanUsername, lowerUsername]).limit(5).get()
        ]);
        const conflict = [...uSnap1.docs, ...uSnap2.docs, ...legacyU1.docs, ...legacyU2.docs].some(d => d.id !== cleanUid);
        if (conflict) {
            throw new functions.https.HttpsError('already-exists', `Username "${cleanUsername}" is already taken.`);
        }
    }

    // Check email uniqueness and sync Firebase Auth if email changed (Phase 1 #1: also check users collection)
    let emailChanged = false;
    if (cleanEmail !== currentEmail) {
        emailChanged = true;
        const [staffEmailSnap, legacyUserEmailSnap, empEmailSnap, empGoogleSnap] = await Promise.all([
            db.collection('staff_accounts').where('email', '==', cleanEmail).limit(5).get(),
            db.collection('users').where('email', '==', cleanEmail).limit(5).get(),
            db.collection('employees').where('email', '==', cleanEmail).limit(5).get(),
            db.collection('employees').where('linkedGoogleEmail', '==', cleanEmail).limit(5).get()
        ]);
        if (
            staffEmailSnap.docs.some(d => d.id !== cleanUid) ||
            legacyUserEmailSnap.docs.some(d => d.id !== cleanUid) ||
            !empEmailSnap.empty ||
            !empGoogleSnap.empty
        ) {
            throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" is already in use by another account.`);
        }
    }

    // M-04: Capture Auth state and pre-check email conflict BEFORE mutating Auth; apply Auth update AFTER Firestore tx commits
    let priorClaims = null;
    let pendingAuthUpdates = {};
    let authUserExists = false;
    try {
        const authUser = await admin.auth().getUser(cleanUid);
        authUserExists = true;
        priorClaims = authUser.customClaims || null;
        if ((authUser.email || '').toLowerCase() !== cleanEmail) {
            const existingByEmail = await admin.auth().getUserByEmail(cleanEmail).catch(() => null);
            if (existingByEmail && existingByEmail.uid !== cleanUid) {
                throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" already exists in Authentication.`);
            }
            pendingAuthUpdates.email = cleanEmail;
        }
        if ((authUser.displayName || '') !== cleanName) {
            pendingAuthUpdates.displayName = cleanName;
        }
    } catch (authErr) {
        if (authErr instanceof functions.https.HttpsError) throw authErr;
        if (authErr.code !== 'auth/user-not-found') {
            throw new functions.https.HttpsError('internal', authErr.message || 'Failed to inspect Firebase Auth user.');
        }
    }

    const cleanSites = Array.isArray(sitesManaged) ? Array.from(new Set(sitesManaged.filter(Boolean).map(String))) : [];
    if (!callerAuthz.isSuperAdmin) {
        // Phase 1 (#1): Only MANAGE_ALL_SITES (or SuperAdmin) may assign arbitrary sites across branches
        const callerHasGlobalSites = callerAuthz.permissions.includes('MANAGE_ALL_SITES');
        if (!callerHasGlobalSites) {
            const prevSitesSet = new Set(Array.isArray(currentData.sitesManaged) ? currentData.sitesManaged.map(String) : []);
            const unauthorizedSite = cleanSites.find(s => !prevSitesSet.has(s) && !callerAuthz.sitesManaged.includes(s));
            if (unauthorizedSite) {
                throw new functions.https.HttpsError('permission-denied', `Cannot assign site "${unauthorizedSite}" outside your managed scope.`);
            }
        }
    }
    const cleanPrefill = Array.isArray(allowedPrefillFieldIds) ? Array.from(new Set(allowedPrefillFieldIds.filter(Boolean).map(String))) : [];
    const roleChanged = currentData.roleId !== cleanRoleId;
    const nowIso = new Date().toISOString();

    const hasPhoneField = Object.prototype.hasOwnProperty.call(request.data || {}, 'phoneNumber');
    let cleanPhone = '';
    if (hasPhoneField) {
        cleanPhone = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
        if (cleanPhone) {
            const phoneDigits = cleanPhone.replace(/\D/g, '');
            if (!/^[+\d\s()-]{7,20}$/.test(cleanPhone) || phoneDigits.length < 7 || phoneDigits.length > 15) {
                throw new functions.https.HttpsError('invalid-argument', 'Please enter a valid mobile number (7–15 digits).');
            }
        }
    }

    const allowlistedUpdates = {
        name: cleanName,
        email: cleanEmail,
        username: cleanUsername,
        usernameLower: lowerUsername,
        roleId: cleanRoleId,
        sitesManaged: cleanSites,
        allowedPrefillFieldIds: cleanPrefill,
        ...(hasPhoneField ? { phoneNumber: cleanPhone } : {}),
        updatedAt: nowIso,
        updatedBy: callerUid
    };

    // Read active staff IDs outside transaction to avoid redundant collection scans on tx retries (UDF-AUD-483, L-04 bounded)
    const activeStaffSnap = await db.collection('staff_accounts').select().limit(500).get();
    const validStaffIds = new Set(activeStaffSnap.docs.map(d => d.id));
    validStaffIds.add(cleanUid);

    // Atomic Firestore transaction across staff_accounts (+ users if exists) and settings/sites
    let resultingSites = null;
    await db.runTransaction(async (tx) => {
        const sitesRef = db.collection('settings').doc('sites');
        const sitesSnap = await tx.get(sitesRef);

        tx.set(staffRef, allowlistedUpdates, { merge: true });
        if (legacyUserSnap.exists) {
            tx.set(legacyUserRef, allowlistedUpdates, { merge: true });
        }

        if (sitesSnap.exists) {
            const currentSites = Array.isArray(sitesSnap.data().sites) ? sitesSnap.data().sites : [];
            let modified = false;
            const assignedSet = new Set(cleanSites);

            const updatedSites = currentSites.map((s) => {
                if (!s || !s.id) return s;
                const isAssigned = assignedSet.has(s.id);
                let sSupervisorIds = (Array.isArray(s.supervisorIds) ? [...s.supervisorIds] : (s.supervisorId ? [s.supervisorId] : []))
                    .filter(id => id && validStaffIds.has(id));
                let currentSupervisorId = (s.supervisorId && validStaffIds.has(s.supervisorId)) ? s.supervisorId : '';
                if (currentSupervisorId !== (s.supervisorId || '')) {
                    modified = true;
                }

                if (isAssigned) {
                    if (!sSupervisorIds.includes(cleanUid)) {
                        sSupervisorIds.push(cleanUid);
                        modified = true;
                    }
                    if (!currentSupervisorId) {
                        currentSupervisorId = cleanUid;
                        modified = true;
                    }
                } else {
                    if (sSupervisorIds.includes(cleanUid)) {
                        sSupervisorIds = sSupervisorIds.filter(id => id !== cleanUid);
                        modified = true;
                    }
                    if (currentSupervisorId === cleanUid) {
                        currentSupervisorId = sSupervisorIds[0] || '';
                        modified = true;
                    }
                }

                return {
                    ...s,
                    supervisorId: currentSupervisorId || sSupervisorIds[0] || '',
                    supervisorIds: sSupervisorIds
                };
            });

            if (modified) {
                tx.update(sitesRef, { sites: updatedSites });
                resultingSites = updatedSites;
            }
        }
    });

    // M-04: Apply Firebase Auth updates strictly AFTER Firestore tx commits (roll back email/name on rare race error)
    if (authUserExists && Object.keys(pendingAuthUpdates).length > 0) {
        try {
            await admin.auth().updateUser(cleanUid, pendingAuthUpdates);
        } catch (authErr) {
            const rollback = {
                name: currentData.name || cleanName,
                email: currentEmail || cleanEmail
            };
            await Promise.all([
                staffSnap.exists ? staffRef.set(rollback, { merge: true }).catch(() => { }) : Promise.resolve(),
                legacyUserSnap.exists ? legacyUserRef.set(rollback, { merge: true }).catch(() => { }) : Promise.resolve()
            ]);
            if (authErr.code === 'auth/email-already-exists') {
                throw new functions.https.HttpsError('already-exists', `Email "${cleanEmail}" already exists in Authentication.`);
            }
            throw new functions.https.HttpsError('internal', authErr.message || 'Failed to update Firebase Auth user.');
        }
    }

    const mergedAfter = { ...currentData, ...allowlistedUpdates };
    const claimsRes = await computeAndApplyUserClaims(cleanUid, cleanUid, mergedAfter).catch(() => null);

    let beforeRoleData = null;
    if (roleChanged && currentData.roleId && currentData.roleId !== 'none') {
        const bRoleSnap = await db.collection('roles').doc(currentData.roleId).get().catch(() => null);
        beforeRoleData = bRoleSnap && bRoleSnap.exists ? bRoleSnap.data() : null;
    }

    if (emailChanged || hasStaffAccessDowngraded({
        priorClaims,
        newClaimsRes: claimsRes,
        beforeData: currentData,
        afterData: mergedAfter,
        beforeRoleData,
        afterRoleData: targetRoleSnap.data()
    })) {
        await admin.auth().revokeRefreshTokens(cleanUid).catch(() => { });
    }
    invalidateServerCache('doc:settings/sites');
    invalidateServerCache('col:staff_accounts');

    await db.collection('audit_logs').add({
        action: 'UPDATE',
        actionType: 'UPDATE',
        category: 'STAFF',
        targetModule: 'STAFF',
        targetId: cleanUid,
        actorId: callerUid,
        actorEmail: callerToken.email || 'Admin',
        actorName: callerAuthz.name || callerToken.name || 'Admin',
        details: `Updated staff account ${cleanName} (${cleanUsername})${emailChanged ? ` and synced Auth email to ${cleanEmail}` : ''}. Assigned sites: ${cleanSites.length}`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    }).catch(() => { });

    return {
        success: true,
        uid: cleanUid,
        emailChanged,
        updatedSites: resultingSites
    };
});

/**
 * getEngagementLeaderboardServer (UDF-AUD-113)
 * Returns top 10 active employees by engagement points for authenticated dashboard display,
 * exposing only non-sensitive display names, points, streakCount, and isCurrentUser flag.
 */
exports.getEngagementLeaderboardServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Must be authenticated to view leaderboard.');
    }
    const token = request.auth.token || {};
    if (token.isDisabled === true || token.firebase?.sign_in_provider === 'anonymous' || token.provider_id === 'anonymous') {
        throw new functions.https.HttpsError('permission-denied', 'Active employee or staff session required.');
    }

    const db = admin.firestore();
    const callerUid = request.auth.uid;
    const callerPortalId = String(token.portalId || token.employeeId || '').trim();
    const topSnap = await db.collection('user_engagement').orderBy('points', 'desc').limit(10).get();

    const rows = topSnap.docs.map((docSnap) => {
        const d = docSnap.data() || {};
        const rawName = String(d.userName || 'Employee').trim();
        const isCurrentUser = docSnap.id === callerUid || (callerPortalId !== '' && docSnap.id === callerPortalId);
        return {
            name: rawName === 'N/A' || !rawName ? 'UDF Personnel' : rawName,
            site: 'Verified Personnel',
            points: Number(d.points || 0),
            streakCount: Number(d.streakCount || 0),
            isCurrentUser
        };
    });

    return { leaderboard: rows };
});

/**
 * submitContactInquiryServer (UDF-AUD-316)
 * IP rate-limited server endpoint for public Contact Us & B2B Proposal submissions.
 */
exports.submitContactInquiryServer = secureOnCall(async (request) => {
    const db = admin.firestore();
    await assertPortalWritable(db, false);
    const cleanIp = resolveClientIp(request);

    const rl = await checkDistributedRateLimit(db, `contact_${cleanIp}`, 5, 15 * 60 * 1000);
    if (!rl.allowed) {
        throw new functions.https.HttpsError('resource-exhausted', 'Too many inquiry submissions from your network. Please wait a few minutes or call us directly.');
    }

    const { name, email, phone, subject, message, honeypot } = request.data || {};
    if (honeypot && String(honeypot).trim() !== '') {
        return { success: true, ignored: true };
    }

    const trimmedName = String(name || '').trim();
    const trimmedEmail = String(email || '').trim();
    const trimmedPhone = String(phone || '').trim();
    const trimmedSubject = String(subject || 'General Inquiry').trim().slice(0, 150);
    const trimmedMessage = String(message || '').trim();

    if (trimmedName.length < 2 || trimmedName.length > 100) {
        throw new functions.https.HttpsError('invalid-argument', 'Name must be between 2 and 100 characters.');
    }
    if (trimmedEmail && (trimmedEmail.length < 5 || trimmedEmail.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail))) {
        throw new functions.https.HttpsError('invalid-argument', 'Please provide a valid email address.');
    }
    if (trimmedPhone.length < 10 || trimmedPhone.length > 25) {
        throw new functions.https.HttpsError('invalid-argument', 'Please provide a valid phone number.');
    }
    if (trimmedMessage.length < 5 || trimmedMessage.length > 3000) {
        throw new functions.https.HttpsError('invalid-argument', 'Message must be between 5 and 3000 characters.');
    }

    const docRef = await db.collection('contact_messages').add({
        name: trimmedName,
        email: trimmedEmail,
        phone: trimmedPhone,
        subject: trimmedSubject || 'General Inquiry',
        message: trimmedMessage,
        honeypot: '',
        status: 'new',
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    });

    return { success: true, id: docRef.id };
});

/**
 * deleteWorkflowRequestServer (UDF-AUD-102)
 * Atomically deletes a workflow request (LEAVES / ACCOUNT_UPDATES / RESIGNATIONS),
 * refunds any deducted leave balance when deleting an Approved leave, and writes an audit log.
 */
exports.deleteWorkflowRequestServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const { requestType, requestId } = request.data || {};
    const typeMap = {
        'LEAVES': { col: 'leave_requests', mod: 'LEAVES' },
        'leave_requests': { col: 'leave_requests', mod: 'LEAVES' },
        'ACCOUNT_UPDATES': { col: 'account_updates', mod: 'ACCOUNT_UPDATES' },
        'account_updates': { col: 'account_updates', mod: 'ACCOUNT_UPDATES' },
        'RESIGNATIONS': { col: 'resignations', mod: 'RESIGNATIONS' },
        'resignations': { col: 'resignations', mod: 'RESIGNATIONS' }
    };
    const cfg = typeMap[requestType];
    if (!cfg || !requestId || typeof requestId !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'Valid requestType and requestId are required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const hasPerm = authz.isSuperAdmin || (
        authz.isActiveStaff && authz.permissions.includes(`${cfg.mod}_DELETE`)
    );
    if (!hasPerm) {
        throw new functions.https.HttpsError('permission-denied', `Missing permission to delete ${cfg.mod} requests.`);
    }

    const reqRef = db.collection(cfg.col).doc(requestId.trim());
    const initialSnap = await reqRef.get();
    if (!initialSnap.exists) {
        throw new functions.https.HttpsError('not-found', `${cfg.mod} request "${requestId}" not found.`);
    }

    const initialData = initialSnap.data() || {};
    const siteId = initialData.siteId || '';
    if (!authz.isSuperAdmin) {
        const hasGlobalScope = authz.permissions.includes(`${cfg.mod}_VIEW_SCOPE_ALL`);
        if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
            throw new functions.https.HttpsError('permission-denied', `You are not authorized for site "${siteId || 'Unassigned'}".`);
        }
    }

    const empSnap = initialData.employeeId ? await resolveEmployeeDocAdmin(db, initialData.employeeId) : null;
    let refundedDays = 0;

    await db.runTransaction(async (tx) => {
        const freshReqSnap = await tx.get(reqRef);
        if (!freshReqSnap.exists) {
            throw new functions.https.HttpsError('not-found', `${cfg.mod} request "${requestId}" no longer exists.`);
        }
        const freshData = freshReqSnap.data() || {};

        let empTxSnap = null;
        if (empSnap && empSnap.exists) {
            empTxSnap = await tx.get(empSnap.ref);
        }

        if (cfg.col === 'leave_requests' && freshData.status === 'Approved' && empTxSnap && empTxSnap.exists) {
            // M-12: Prefer stored deductedDays from approval to avoid minting free leave days; fall back to date span only when absent
            let daysTaken = 0;
            const storedDeducted = Number(freshData.deductedDays);
            if (Number.isFinite(storedDeducted) && storedDeducted > 0) {
                daysTaken = storedDeducted;
            } else if (freshData.startDate && freshData.endDate) {
                const [sY, sM, sD] = String(freshData.startDate).split('-').map(Number);
                const [eY, eM, eD] = String(freshData.endDate).split('-').map(Number);
                if (!isNaN(sY) && !isNaN(eY)) {
                    daysTaken = Math.round((Date.UTC(eY, eM - 1, eD) - Date.UTC(sY, sM - 1, sD)) / (1000 * 3600 * 24)) + 1;
                }
            }
            if (daysTaken > 0) {
                const balanceKey = resolveLeaveBalanceKey(freshData.leaveType);
                const ed = empTxSnap.data() || {};
                const curBal = (ed.leaveBalance && ed.leaveBalance[balanceKey] !== undefined && !isNaN(Number(ed.leaveBalance[balanceKey])))
                    ? Number(ed.leaveBalance[balanceKey])
                    : 0;
                const nextBal = curBal + daysTaken;
                tx.update(empSnap.ref, {
                    [`leaveBalance.${balanceKey}`]: nextBal
                });
                appendLeaveLedgerEntry(tx, db, {
                    employeeId: ed.employeeId || freshData.employeeId || empSnap.id,
                    employeeDocId: empSnap.id,
                    siteId: ed.currentSiteId || ed.siteId || freshData.siteId || '',
                    leaveType: freshData.leaveType || balanceKey,
                    balanceKey,
                    entryType: 'CREDIT_DELETE_REFUND',
                    previousBalance: curBal,
                    delta: daysTaken,
                    newBalance: nextBal,
                    requestId: reqRef.id,
                    reason: `Refund on permanent deletion of approved leave request (${freshData.startDate || ''} to ${freshData.endDate || ''})`,
                    actorId: uid,
                    actorName: authz.name || 'Admin',
                    actorEmail: token.email || authz.email || ''
                });
                refundedDays = daysTaken;
            }
        }

        tx.delete(reqRef);

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'DELETE',
            actionType: 'DELETE',
            category: cfg.mod,
            targetModule: cfg.mod,
            targetId: reqRef.id,
            actorId: uid,
            actorEmail: token.email || authz.email || 'Admin',
            actorName: authz.name || 'Admin',
            details: `Permanently deleted ${cfg.mod} request ${reqRef.id}${refundedDays > 0 ? ` and refunded ${refundedDays} leave day(s)` : ''}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    return { success: true, requestId: reqRef.id, refundedDays };
});

/**
 * adjustLeaveBalanceServer (UDF-AUD-44)
 * Server-enforced atomic leave balance adjustment recording an immutable leave_ledger entry & audit log.
 */
exports.adjustLeaveBalanceServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const { employeeId, leaveType, deltaDays, reason } = request.data || {};
    const cleanEmpId = typeof employeeId === 'string' ? employeeId.trim() : '';
    const cleanLeaveType = typeof leaveType === 'string' ? leaveType.trim() : '';
    const numericDelta = Number(deltaDays);
    if (!cleanEmpId || !cleanLeaveType) {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId and leaveType are required.');
    }
    if (!Number.isFinite(numericDelta) || numericDelta === 0 || Math.abs(numericDelta) > 365) {
        throw new functions.https.HttpsError('invalid-argument', 'deltaDays must be a non-zero finite number within [-365, 365].');
    }

    const balanceKey = resolveLeaveBalanceKey(cleanLeaveType);
    if (!balanceKey) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid leaveType.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const hasPerm = authz.isSuperAdmin || (
        authz.isActiveStaff && authz.permissions.includes('LEAVES_MANAGE_BALANCES')
    );
    if (!hasPerm) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission LEAVES_MANAGE_BALANCES.');
    }

    const empSnap = await resolveEmployeeDocAdmin(db, cleanEmpId);
    if (!empSnap || !empSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Employee "${cleanEmpId}" not found.`);
    }
    const initialEmpData = empSnap.data() || {};
    const empSiteId = initialEmpData.currentSiteId || initialEmpData.siteId || '';
    if (!authz.isSuperAdmin) {
        const hasGlobalScope = authz.permissions.includes('LEAVES_VIEW_SCOPE_ALL');
        if (!hasGlobalScope && (!empSiteId || !authz.sitesManaged.includes(empSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You are not authorized for site "${empSiteId || 'Unassigned'}".`);
        }
    }

    const cleanReason = typeof reason === 'string' && reason.trim()
        ? reason.trim().slice(0, 300)
        : `Manual ${numericDelta > 0 ? 'credit' : 'debit'} adjustment of ${Math.abs(numericDelta)} day(s)`;

    let finalBalance = 0;
    await db.runTransaction(async (tx) => {
        const freshEmpSnap = await tx.get(empSnap.ref);
        if (!freshEmpSnap.exists) {
            throw new functions.https.HttpsError('not-found', `Employee "${cleanEmpId}" no longer exists.`);
        }
        const ed = freshEmpSnap.data() || {};
        const curBal = (ed.leaveBalance && ed.leaveBalance[balanceKey] !== undefined && !isNaN(Number(ed.leaveBalance[balanceKey])))
            ? Number(ed.leaveBalance[balanceKey])
            : 0;
        const nextBal = Math.max(0, curBal + numericDelta);
        finalBalance = nextBal;

        tx.update(empSnap.ref, {
            [`leaveBalance.${balanceKey}`]: nextBal
        });
        appendLeaveLedgerEntry(tx, db, {
            employeeId: ed.employeeId || cleanEmpId,
            employeeDocId: empSnap.id,
            siteId: ed.currentSiteId || ed.siteId || '',
            leaveType: cleanLeaveType,
            balanceKey,
            entryType: 'MANUAL_ADJUSTMENT',
            previousBalance: curBal,
            delta: nextBal - curBal,
            newBalance: nextBal,
            reason: cleanReason,
            actorId: uid,
            actorName: authz.name || 'Admin',
            actorEmail: authz.email || token.email || ''
        });

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: 'UPDATE',
            actionType: 'UPDATE',
            category: 'LEAVES',
            targetModule: 'LEAVES',
            targetId: empSnap.id,
            targetName: ed.applicantName || ed.employeeId || cleanEmpId,
            actorId: uid,
            actorEmail: token.email || authz.email || 'Admin',
            actorName: authz.name || 'Admin',
            details: `Adjusted ${cleanLeaveType} balance for ${ed.employeeId || empSnap.id} (${curBal} -> ${nextBal}): ${cleanReason}`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    return {
        success: true,
        employeeId: empSnap.id,
        balanceKey,
        newBalance: finalBalance
    };
});

/**
 * createDisciplinaryActionServer (UDF-AUD-288)
 * Validates staff permission & site scope, stamps authoritative actor info,
 * persists the disciplinary action, and records an atomic audit log.
 */
function buildDisciplinaryProofPrefixes(empIdCandidates = []) {
    return Array.from(new Set(
        empIdCandidates
            .filter(Boolean)
            .map(v => String(v).trim())
            .filter(v => v && !v.includes('/') && !v.includes('..'))
    )).map(eid => `employees/${eid}/requests/disciplinary/`);
}

/**
 * createDisciplinaryActionServer (UDF-AUD-288, UDF-AUD-488, UDF-AUD-489)
 * Validates staff permission & site scope, verifies employee & documentUrl path ownership,
 * creates a non-overwriting disciplinary action + audit log atomically.
 */
exports.createDisciplinaryActionServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    await assertPortalWritable(db, authz.isSuperAdmin);

    const canIssue = authz.isSuperAdmin || (
        authz.isActiveStaff && (
            authz.permissions.includes('DISCIPLINE_MANAGE') ||
            authz.permissions.includes('MANAGE_DISCIPLINE') ||
            authz.permissions.includes('DISCIPLINE_CREATE') ||
            authz.permissions.includes('DISCIPLINE_ISSUE')
        )
    );
    if (!canIssue) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to issue disciplinary actions.');
    }

    const { id, employeeId, employeeName, actionType, date, description, siteId, documentUrl } = request.data || {};
    const cleanEmpId = String(employeeId || '').trim();
    const cleanActionType = String(actionType || '').trim();
    const cleanDesc = String(description || '').trim();
    const cleanDate = String(date || '').trim() || new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
    if (!cleanEmpId || !cleanActionType || !cleanDesc) {
        throw new functions.https.HttpsError('invalid-argument', 'employeeId, actionType, and description are required.');
    }

    const empSnap = await resolveEmployeeDocAdmin(db, cleanEmpId);
    if (!empSnap || !empSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Employee "${cleanEmpId}" not found.`);
    }
    const empData = empSnap.data() || {};
    // H-12: Always derive site authorization strictly from authoritative employee record
    const resolvedSiteId = String(empData.currentSiteId || empData.siteId || empData.lastSiteId || '').trim();
    const resolvedName = String(
        empData.applicantName ||
        empData.name ||
        empData.profileData?.applicantName ||
        empData.profileData?.['Full Name'] ||
        employeeName ||
        'Employee'
    ).trim();

    if (!authz.isSuperAdmin) {
        const hasGlobalScope = authz.permissions.includes('DISCIPLINE_VIEW_SCOPE_ALL');
        if (!hasGlobalScope && (!resolvedSiteId || !authz.sitesManaged.includes(resolvedSiteId))) {
            throw new functions.https.HttpsError('permission-denied', `You are not authorized for site "${resolvedSiteId || 'Unassigned'}".`);
        }
    }

    const cleanDocId = id && typeof id === 'string' ? id.trim() : '';
    if (cleanDocId && (cleanDocId.includes('/') || cleanDocId.includes('..') || cleanDocId.length > 128)) {
        throw new functions.https.HttpsError('invalid-argument', 'Invalid disciplinary action ID format.');
    }
    const docRef = cleanDocId
        ? db.collection('disciplinary_actions').doc(cleanDocId)
        : db.collection('disciplinary_actions').doc();
    const canonicalEmpId = String(empData.employeeId || cleanEmpId).trim();

    const allowedDocPrefixes = buildDisciplinaryProofPrefixes([
        canonicalEmpId,
        empSnap.id,
        empData.portalId,
        cleanEmpId
    ]);
    let safeDocumentUrl;
    if (documentUrl !== undefined && documentUrl !== null && String(documentUrl).trim() !== '') {
        const trimmedDoc = String(documentUrl).trim();
        if (trimmedDoc.includes('..') || !allowedDocPrefixes.some(pref => trimmedDoc.startsWith(pref))) {
            throw new functions.https.HttpsError('invalid-argument', "documentUrl must point to this employee's disciplinary proof folder.");
        }
        safeDocumentUrl = trimmedDoc;
    }

    const actionRecord = {
        id: docRef.id,
        employeeId: canonicalEmpId,
        employeeName: resolvedName,
        actionType: cleanActionType,
        date: cleanDate,
        description: cleanDesc,
        siteId: resolvedSiteId,
        filedBy: authz.name || token.name || token.email || 'Admin',
        filedByRoleId: authz.roleId || 'admin',
        filedByUid: uid,
        ...(safeDocumentUrl ? { documentUrl: safeDocumentUrl } : {}),
        createdAt: new Date().toISOString()
    };

    const batch = db.batch();
    batch.create(docRef, actionRecord);
    const auditRef = db.collection('audit_logs').doc();
    batch.set(auditRef, {
        action: 'CREATE',
        actionType: 'CREATE',
        category: 'DISCIPLINARY',
        targetModule: 'DISCIPLINARY',
        targetId: docRef.id,
        actorId: uid,
        actorEmail: token.email || authz.email || 'Admin',
        actorName: authz.name || 'Admin',
        details: `Filed ${cleanActionType} for ${resolvedName} (${canonicalEmpId})`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    });
    try {
        await batch.commit();
    } catch (commitErr) {
        if (commitErr && (commitErr.code === 6 || commitErr.code === 'already-exists' || String(commitErr.message || '').includes('ALREADY_EXISTS'))) {
            throw new functions.https.HttpsError('already-exists', `Disciplinary action "${docRef.id}" already exists.`);
        }
        throw commitErr;
    }

    return { success: true, action: actionRecord };
});

/**
 * deleteDisciplinaryActionServer (UDF-AUD-288, UDF-AUD-488)
 * Validates staff permission & site scope, deletes disciplinary action + audit log atomically,
 * and cleans up any attached disciplinary Storage proof document belonging strictly to that employee.
 */
exports.deleteDisciplinaryActionServer = secureOnCall(async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const { actionId } = request.data || {};
    // #540: Strictly validate actionId format before passing to .doc()
    if (!actionId || typeof actionId !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(actionId.trim())) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid actionId is required.');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const canDelete = authz.isSuperAdmin || (
        authz.isActiveStaff && (
            authz.permissions.includes('DISCIPLINE_MANAGE') ||
            authz.permissions.includes('MANAGE_DISCIPLINE') ||
            authz.permissions.includes('DISCIPLINE_DELETE')
        )
    );
    if (!canDelete) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission to delete disciplinary records.');
    }

    const actionRef = db.collection('disciplinary_actions').doc(actionId.trim());
    const actionSnap = await actionRef.get();
    if (!actionSnap.exists) {
        throw new functions.https.HttpsError('not-found', `Disciplinary action "${actionId}" not found.`);
    }

    const actionData = actionSnap.data() || {};
    const siteId = actionData.siteId || '';
    if (!authz.isSuperAdmin) {
        // #540: Check only disciplinary-module global scope (no cross-module *_VIEW_SCOPE_ALL bypass)
        const hasGlobalScope =
            authz.permissions.includes('DISCIPLINE_VIEW_SCOPE_ALL') ||
            authz.permissions.includes('MANAGE_ALL_SITES');
        if (!hasGlobalScope && (!siteId || !authz.sitesManaged.includes(siteId))) {
            throw new functions.https.HttpsError('permission-denied', `You are not authorized for site "${siteId || 'Unassigned'}".`);
        }
    }

    const batch = db.batch();
    batch.delete(actionRef);
    const auditRef = db.collection('audit_logs').doc();
    batch.set(auditRef, {
        action: 'DELETE',
        actionType: 'DELETE',
        category: 'DISCIPLINARY',
        targetModule: 'DISCIPLINARY',
        targetId: actionRef.id,
        actorId: uid,
        actorEmail: token.email || authz.email || 'Admin',
        actorName: authz.name || 'Admin',
        details: `Deleted disciplinary action ${actionRef.id} (${actionData.employeeName || actionData.employeeId || ''})`,
        timestamp: admin.firestore.FieldValue.serverTimestamp()
    });
    await batch.commit();

    const docPath = actionData.documentUrl || actionData.document || '';
    if (typeof docPath === 'string' && docPath.trim() && !docPath.includes('..')) {
        const trimmedPath = docPath.trim();
        const ownerEmpId = String(actionData.employeeId || '').trim();
        const empSnap = ownerEmpId ? await resolveEmployeeDocAdmin(db, ownerEmpId).catch(() => null) : null;
        const empData = empSnap && empSnap.exists ? (empSnap.data() || {}) : {};
        const allowedPrefixes = buildDisciplinaryProofPrefixes([
            ownerEmpId,
            empSnap?.id,
            empData.portalId,
            actionData.portalId
        ]);
        if (allowedPrefixes.some(pref => trimmedPath.startsWith(pref))) {
            await admin.storage().bucket().file(trimmedPath).delete().catch(() => {});
        }
    }

    return { success: true, actionId: actionRef.id };
});

/**
 * #457: updateRewardRedemptionServer
 * Server-enforced atomic reward redemption status transition (pending -> fulfilled / rejected).
 * Prevents duplicate/infinite point refund loops by locking status check & refund in one transaction.
 */
exports.updateRewardRedemptionServer = secureOnCall({ timeoutSeconds: 30 }, async (request) => {
    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required.');
    }

    const { redemptionId, status, fulfillmentNotes } = request.data || {};
    if (!redemptionId || typeof redemptionId !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(redemptionId.trim())) {
        throw new functions.https.HttpsError('invalid-argument', 'A valid redemptionId is required.');
    }
    if (status !== 'fulfilled' && status !== 'rejected') {
        throw new functions.https.HttpsError('invalid-argument', 'status must be "fulfilled" or "rejected".');
    }

    const db = admin.firestore();
    const uid = request.auth.uid;
    const token = request.auth.token || {};
    const authz = await resolveStaffAuthz(db, uid, token, { includeSupervisorSites: true });
    if (!authz.isActiveStaff) {
        throw new functions.https.HttpsError('permission-denied', 'Your staff account is inactive or disabled.');
    }
    await assertPortalWritable(db, authz.isSuperAdmin);

    const canManageRewards = authz.isSuperAdmin || authz.permissions.includes('REWARDS_MANAGE');
    if (!canManageRewards) {
        throw new functions.https.HttpsError('permission-denied', 'Missing permission REWARDS_MANAGE.');
    }

    const redRef = db.collection('reward_redemptions').doc(redemptionId.trim());
    const nowIst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const todayIst = `${nowIst.getFullYear()}-${String(nowIst.getMonth() + 1).padStart(2, '0')}-${String(nowIst.getDate()).padStart(2, '0')}`;
    const notesStr = typeof fulfillmentNotes === 'string' ? fulfillmentNotes.trim().slice(0, 500) : undefined;
    let refundedPoints = 0;

    await db.runTransaction(async (tx) => {
        const snap = await tx.get(redRef);
        if (!snap.exists) {
            throw new functions.https.HttpsError('not-found', 'Reward redemption record not found.');
        }
        const data = snap.data() || {};
        if (!authz.isSuperAdmin) {
            const hasGlobalScope = authz.permissions.includes('REWARDS_VIEW_SCOPE_ALL');
            const recSiteId = data.siteId || '';
            if (!hasGlobalScope && (!recSiteId || !authz.sitesManaged.includes(recSiteId))) {
                throw new functions.https.HttpsError('permission-denied', 'You do not have site authority for this redemption.');
            }
        }
        // Strict one-time state transition: only pending -> fulfilled/rejected is allowed
        if (String(data.status || '').toLowerCase() !== 'pending') {
            throw new functions.https.HttpsError('failed-precondition', `Redemption is already "${data.status}".`);
        }

        const updates = {
            status,
            fulfilledBy: authz.name || token.name || token.email || 'Admin',
            fulfilledByUid: uid,
            fulfilledAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        if (notesStr !== undefined) {
            updates.fulfillmentNotes = notesStr;
        }

        if (status === 'rejected') {
            const pts = Number(data.pointsSpent || 0);
            const targetUserId = data.userId || data.userUid;
            if (Number.isFinite(pts) && pts > 0 && targetUserId) {
                const engRef = db.collection('user_engagement').doc(String(targetUserId));
                tx.set(engRef, {
                    points: admin.firestore.FieldValue.increment(pts),
                    lastUpdated: admin.firestore.FieldValue.serverTimestamp()
                }, { merge: true });
                const logRef = db.collection('gamification_logs').doc();
                tx.set(logRef, {
                    userId: String(targetUserId),
                    userUid: data.userUid || '',
                    ...(data.siteId ? { siteId: data.siteId } : {}),
                    type: 'REWARD_REFUND',
                    pointsAwarded: pts,
                    redemptionId: redRef.id,
                    description: `Refunded ${pts} pts for rejected redemption: ${data.rewardTitle || 'Reward'}`,
                    date: todayIst,
                    timestamp: admin.firestore.FieldValue.serverTimestamp()
                });
                refundedPoints = pts;
            }
        }

        tx.update(redRef, updates);

        const auditRef = db.collection('audit_logs').doc();
        tx.set(auditRef, {
            action: status === 'fulfilled' ? 'APPROVAL' : 'REJECTION',
            actionType: 'STATUS_CHANGE',
            category: 'REWARDS',
            targetModule: 'REWARDS',
            targetId: redRef.id,
            actorId: uid,
            actorName: authz.name || 'Admin',
            actorEmail: authz.email || token.email || 'Admin',
            details: `Marked reward redemption ${redRef.id} as ${status}${refundedPoints > 0 ? ` and refunded ${refundedPoints} pts` : ''}.`,
            timestamp: admin.firestore.FieldValue.serverTimestamp()
        });
    });

    return { success: true, redemptionId: redRef.id, status, refundedPoints };
});


    return exports;
};
