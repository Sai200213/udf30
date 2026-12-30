import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Search, Filter, Link2, Copy, Check, Trash2, ShieldAlert, RotateCcw, AlertTriangle, Clock, CheckCircle2, AlertCircle } from 'lucide-react';
import { CorrectionRequest, FormSection, Role, Permission, User } from '../types';
import { getAllCorrectionRequests, revokeCorrectionRequest, deleteCorrectionRequest } from '../src/services/employeeService';
import Button from './common/Button';

interface AdminCorrectionRequestsPageProps {
  sections: FormSection[];
  isSuperAdmin?: boolean;
  userRole?: Role;
  authUser?: User | null;
  onNotify: (message: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  allowedSiteIds?: string[];
  logAction?: (
    actionType: 'CREATE' | 'UPDATE' | 'DELETE' | 'STATUS_CHANGE' | 'APPROVAL' | 'REJECTION' | 'LOGIN' | 'LOGOUT' | 'SUBMIT' | 'EXPORT',
    targetModule: 'SITES' | 'STAFF' | 'ROLES' | 'LEAVES' | 'EMPLOYEES' | 'SYSTEM' | 'AUTH' | 'SUBMISSION',
    details: string
  ) => void;
}

const AdminCorrectionRequestsPage: React.FC<AdminCorrectionRequestsPageProps> = ({
  sections,
  isSuperAdmin,
  userRole,
  authUser,
  onNotify,
  allowedSiteIds,
  logAction
}) => {
  const [requests, setRequests] = useState<CorrectionRequest[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [filterType, setFilterType] = useState<string>('ALL');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isClearingExpired, setIsClearingExpired] = useState(false);
  const [deletingRequestId, setDeletingRequestId] = useState<string | null>(null);
  const [revokingRequestId, setRevokingRequestId] = useState<string | null>(null);
  const [resultLimit, setResultLimit] = useState(100);
  const isMountedRef = useRef(true);
  const fetchReqIdRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const checkPerm = (p: Permission) => {
    if (isSuperAdmin) return true;
    if (userRole?.isDisabled === true) return false;
    const overrides = (authUser as any)?.permissionOverrides;
    if (overrides && overrides[p] !== undefined) {
      return Boolean(overrides[p]);
    }
    return Boolean(userRole?.permissions?.includes(p));
  };

  const hasGlobalCorrectionScope = Boolean(
    isSuperAdmin ||
    checkPerm(Permission.EMPLOYEES_VIEW_SCOPE_ALL) ||
    checkPerm(Permission.SUBMISSIONS_VIEW_SCOPE_ALL)
  );
  const allowedSitesKey = useMemo(() => (allowedSiteIds || []).join(','), [allowedSiteIds]);

  // Load correction requests (site-scoped & paginated per P3-ADM-03)
  const fetchRequests = async (silent = false) => {
    const reqId = ++fetchReqIdRef.current;
    if (!silent) setIsLoading(true);
    try {
      const scopedSites = hasGlobalCorrectionScope ? undefined : (allowedSitesKey ? allowedSitesKey.split(',') : []);
      const data = await getAllCorrectionRequests(scopedSites, resultLimit);
      if (!isMountedRef.current || reqId !== fetchReqIdRef.current) return;
      setRequests(data);
    } catch (error: any) {
      if (!isMountedRef.current || reqId !== fetchReqIdRef.current) return;
      console.error("Failed to fetch correction requests:", error);
      onNotify("Failed to fetch correction requests", "error");
    } finally {
      if (isMountedRef.current && reqId === fetchReqIdRef.current) {
        setIsLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchRequests();
  }, [hasGlobalCorrectionScope, allowedSitesKey, resultLimit]);

  const canRevokeCorrection = isSuperAdmin ||
    checkPerm(Permission.SUBMISSIONS_CREATE_CORRECTION_LINK) ||
    checkPerm(Permission.EMPLOYEES_REQUEST_CORRECTION) ||
    checkPerm(Permission.SUBMISSIONS_APPROVE);

  const canDeleteCorrection = isSuperAdmin ||
    checkPerm(Permission.DELETE_SUBMISSION) ||
    checkPerm(Permission.DELETE_EMPLOYEE);

  // Helper to translate field UUIDs to human-readable labels
  const getFieldLabel = (fieldId: string) => {
    for (const section of sections) {
      const field = section.fields.find(f => f.id === fieldId);
      if (field) return field.label;
    }
    return fieldId; // Fallback to raw field ID
  };

  // Copy Link Handler
  const handleCopyLink = (req: CorrectionRequest) => {
    const hostname = window.location.hostname;
    let baseOrigin = window.location.origin;

    if (hostname === 'admin.udfonline.in' || hostname.includes('admin.udfonline.in')) {
      baseOrigin = 'https://employee.udfonline.in';
    } else if (hostname.endsWith('-admin.web.app')) {
      baseOrigin = window.location.origin.replace('-admin.web.app', '-emp.web.app');
    } else if (hostname.endsWith('-admin.firebaseapp.com')) {
      baseOrigin = window.location.origin.replace('-admin.firebaseapp.com', '-emp.firebaseapp.com');
    }

    const link = `${baseOrigin}/correct-details?token=${req.id}`;
    navigator.clipboard.writeText(link)
      .then(() => {
        setCopiedId(req.id);
        onNotify("Correction link copied to clipboard!", "success");
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => setCopiedId(null), 2000);
      })
      .catch(err => {
        console.error("Failed to copy link:", err);
        onNotify("Failed to copy link", "error");
      });
  };

  // Revoke Handler
  const handleRevoke = async (req: CorrectionRequest) => {
    if (revokingRequestId) return;
    if (!canRevokeCorrection) {
      onNotify("You do not have permission to revoke correction requests.", "error");
      return;
    }
    if (!window.confirm(`Are you sure you want to revoke this correction link for ${req.applicantName}? The recipient will no longer be able to make edits.`)) {
      return;
    }
    setRevokingRequestId(req.id);
    try {
      await revokeCorrectionRequest(req.id);
      onNotify("Correction link revoked successfully.", "success");
      if (logAction) {
        logAction('UPDATE', 'SUBMISSION', `Revoked correction request ${req.id} for ${req.applicantName} (${req.targetId})`);
      }
      fetchRequests(true);
    } catch (error: any) {
      console.error("Failed to revoke request:", error);
      onNotify("Failed to revoke correction request", "error");
    } finally {
      setRevokingRequestId(null);
    }
  };

  // Delete Handler
  const handleDelete = async (req: CorrectionRequest) => {
    if (deletingRequestId) return;
    if (!window.confirm(`PERMANENT DELETE: Are you sure you want to delete this correction request for ${req.applicantName}?\nThis will remove the request permanently and clear the active token state on the target record.`)) {
      return;
    }
    setDeletingRequestId(req.id);
    try {
      await deleteCorrectionRequest(req.id, req.targetType, req.targetId);
      setRequests(prev => prev.filter(r => r.id !== req.id));
      onNotify("Correction request deleted successfully.", "success");
      if (logAction) {
        logAction('DELETE', 'SUBMISSION', `Deleted correction request ${req.id} for ${req.applicantName} (${req.targetId})`);
      }
      fetchRequests(true);
    } catch (error: any) {
      console.error("Failed to delete request:", error);
      onNotify("Failed to delete correction request", "error");
    } finally {
      setDeletingRequestId(null);
    }
  };

  const hasGlobalScope = isSuperAdmin ||
    checkPerm(Permission.EMPLOYEES_VIEW_SCOPE_ALL) ||
    checkPerm(Permission.SUBMISSIONS_VIEW_SCOPE_ALL) ||
    checkPerm(Permission.MANAGE_SITES);

  // Scoped expired requests eligible for bulk cleanup (UDF-AUD-263)
  const expiredScopedRequests = useMemo(() => {
    const now = new Date();
    return requests.filter(req => {
      if (!hasGlobalScope) {
        if (!allowedSiteIds || allowedSiteIds.length === 0) return false;
        const reqSiteId = (req as any).siteId || (req as any).currentSiteId || '';
        if (!reqSiteId || !allowedSiteIds.includes(reqSiteId)) return false;
      }
      return req.status === 'expired' || (req.status === 'pending' && new Date(req.expiresAt) < now);
    });
  }, [requests, hasGlobalScope, allowedSiteIds]);

  const handleClearAllExpired = async () => {
    if (!canDeleteCorrection || (!isSuperAdmin && !canRevokeCorrection) || expiredScopedRequests.length === 0 || isClearingExpired) {
      return;
    }
    const count = expiredScopedRequests.length;
    if (!window.confirm(`BULK CLEANUP: Permanently delete all ${count} expired correction link(s)?\nThis will remove those expired request rows and clear any leftover token state.`)) {
      return;
    }

    setIsClearingExpired(true);
    const deletedIds: string[] = [];
    let failedCount = 0;

    try {
      for (let i = 0; i < expiredScopedRequests.length; i += 5) {
        const chunk = expiredScopedRequests.slice(i, i + 5);
        await Promise.all(
          chunk.map(async (req) => {
            try {
              await deleteCorrectionRequest(req.id, req.targetType, req.targetId);
              deletedIds.push(req.id);
            } catch (err) {
              failedCount++;
              console.error(`Failed to delete expired correction request ${req.id}:`, err);
            }
          })
        );
      }

      if (deletedIds.length > 0) {
        const deletedSet = new Set(deletedIds);
        setRequests(prev => prev.filter(r => !deletedSet.has(r.id)));
        if (logAction) {
          logAction('DELETE', 'SUBMISSION', `Bulk cleared ${deletedIds.length} expired correction request(s)`);
        }
      }

      if (failedCount === 0) {
        onNotify(`Cleared ${deletedIds.length} expired correction link(s).`, 'success');
      } else {
        onNotify(`Cleared ${deletedIds.length} expired link(s); ${failedCount} failed.`, 'warning');
      }
      fetchRequests(true);
    } finally {
      setIsClearingExpired(false);
    }
  };

  // Filtered Requests
  const filteredRequests = useMemo(() => {
    const now = new Date();
    return requests.filter(req => {
      // Fail-closed site scoping for site-restricted staff (UDF-AUD-477)
      if (!hasGlobalScope) {
        if (!allowedSiteIds || allowedSiteIds.length === 0) return false;
        const reqSiteId = (req as any).siteId || (req as any).currentSiteId || '';
        if (!reqSiteId || !allowedSiteIds.includes(reqSiteId)) return false;
      }

      const isExpired = req.status === 'expired' || new Date(req.expiresAt) < now;
      const computedStatus = req.status === 'pending' && isExpired ? 'expired' : req.status;

      const matchesSearch =
        (req.applicantName || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (req.targetId || '').toLowerCase().includes(searchTerm.toLowerCase()) ||
        (req.createdBy || 'System').toLowerCase().includes(searchTerm.toLowerCase());

      const matchesStatus =
        filterStatus === 'ALL' ||
        (filterStatus === 'pending' && computedStatus === 'pending') ||
        (filterStatus === 'completed' && computedStatus === 'completed') ||
        (filterStatus === 'expired' && computedStatus === 'expired');

      const matchesType = filterType === 'ALL' || req.targetType === filterType;

      return matchesSearch && matchesStatus && matchesType;
    });
  }, [requests, searchTerm, filterStatus, filterType, hasGlobalScope, allowedSiteIds]);

  const getStatusBadge = (status: 'pending' | 'completed' | 'expired', expiresAt: string) => {
    const now = new Date();
    const isExpired = status === 'expired' || new Date(expiresAt) < now;

    if (status === 'completed') {
      return (
        <span className="flex items-center w-fit px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-green-100 text-green-700 border border-green-200">
          <CheckCircle2 size={10} className="mr-1" /> Used / Done
        </span>
      );
    }

    if (isExpired) {
      return (
        <span className="flex items-center w-fit px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-red-100 text-red-700 border border-red-200">
          <AlertCircle size={10} className="mr-1" /> Expired
        </span>
      );
    }

    return (
      <span className="flex items-center w-fit px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-blue-100 text-blue-700 border border-blue-200">
        <Clock size={10} className="mr-1 animate-pulse" /> Active / Pending
      </span>
    );
  };

  return (
    <div className="space-y-6">
      {/* Top Auditing Info Card */}
      <div className="bg-white p-6 rounded-lg shadow-sm border border-gray-200">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-4">
          <div>
            <h2 className="text-xl font-bold text-gray-800 flex items-center">
              <Link2 className="mr-2 text-slate-600 animate-in fade-in" /> Secure Correction Links
            </h2>
            <p className="text-sm text-gray-500">Manage, revoke, or audit temporary data correction tokens sent to employees and applicants.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-2 md:mt-0">
            {canDeleteCorrection && (isSuperAdmin || canRevokeCorrection) && expiredScopedRequests.length > 0 && (
              <Button
                variant="danger"
                size="sm"
                onClick={handleClearAllExpired}
                disabled={isClearingExpired || isLoading}
                className="flex items-center"
              >
                <Trash2 size={14} className="mr-1.5" />
                {isClearingExpired ? 'Clearing...' : `Clear Expired (${expiredScopedRequests.length})`}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => fetchRequests()}
              disabled={isLoading || isClearingExpired}
            >
              <RotateCcw size={14} className={`mr-1.5 ${isLoading ? 'animate-spin' : ''}`} /> Refresh List
            </Button>
          </div>
        </div>

        {/* Search & Filter Controls */}
        <div className="flex flex-col md:flex-row gap-4 mt-6">
          <div className="flex-grow relative">
            <Search className="absolute left-3 top-2.5 text-gray-400" size={18} />
            <input
              type="text"
              className="pl-10 w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none"
              placeholder="Search by name, target ID, or creator admin..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
            />
          </div>
          <div className="w-full md:w-48 relative">
            <Filter className="absolute left-3 top-2.5 text-gray-400" size={18} />
            <select
              className="pl-10 w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
              value={filterStatus}
              onChange={e => setFilterStatus(e.target.value)}
            >
              <option value="ALL">All Statuses</option>
              <option value="pending">Active / Pending</option>
              <option value="completed">Used / Done</option>
              <option value="expired">Expired</option>
            </select>
          </div>
          <div className="w-full md:w-48 relative">
            <Filter className="absolute left-3 top-2.5 text-gray-400" size={18} />
            <select
              className="pl-10 w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
              value={filterType}
              onChange={e => setFilterType(e.target.value)}
            >
              <option value="ALL">All Targets</option>
              <option value="employee">Approved Employee</option>
              <option value="submission">Pending Submission</option>
            </select>
          </div>
        </div>
      </div>

      {/* Mobile Card List (M-52) */}
      <div className="block md:hidden space-y-3">
        {isLoading ? (
          <div className="bg-white rounded-xl border border-gray-200 px-4 py-12 text-center text-gray-400 shadow-sm">
            <div className="flex flex-col items-center justify-center space-y-2">
              <RotateCcw size={24} className="animate-spin text-blue-500" />
              <span className="text-sm font-medium">Fetching secure tokens...</span>
            </div>
          </div>
        ) : filteredRequests.length === 0 ? (
          <div className="bg-white rounded-xl border border-gray-200 px-4 py-12 text-center text-gray-400 italic shadow-sm">
            No matching correction requests found.
          </div>
        ) : (
          filteredRequests.map(req => {
            const isExpired = req.status === 'expired' || new Date(req.expiresAt) < new Date();
            const canRevokeActive = req.status === 'pending' && !isExpired;
            return (
              <div key={req.id} className="bg-white rounded-xl border border-gray-200 p-4 shadow-sm space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-gray-900 break-words">{req.applicantName}</div>
                    <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-tight ${req.targetType === 'employee' ? 'bg-purple-100 text-purple-800' : 'bg-amber-100 text-amber-800'}`}>
                        {req.targetType === 'employee' ? 'Employee' : 'Onboarding'}
                      </span>
                      <span className="text-xs font-mono text-gray-500">{req.targetId}</span>
                    </div>
                  </div>
                  <div className="shrink-0">{getStatusBadge(req.status, req.expiresAt)}</div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {req.requestedFields.map(fieldId => (
                    <span key={fieldId} className="px-2 py-0.5 text-[11px] bg-slate-100 text-slate-700 rounded border border-slate-200">
                      {getFieldLabel(fieldId)}
                    </span>
                  ))}
                </div>
                <div className="text-[11px] text-gray-500 space-y-0.5">
                  <div>Created: {new Date(req.createdAt).toLocaleString()}</div>
                  <div>Expires: {new Date(req.expiresAt).toLocaleString()}</div>
                  <div>By: {req.createdBy || 'System'} • {req.deleteOldFiles ? 'Clean Replace' : 'Keep Old Files'}</div>
                </div>
                <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
                  <Button variant="secondary" size="sm" onClick={() => handleCopyLink(req)} title="Copy Correction Link" className="bg-white hover:bg-slate-50">
                    {copiedId === req.id ? <Check size={14} className="text-green-600" /> : <Copy size={14} className="text-gray-500" />}
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => handleRevoke(req)} disabled={!canRevokeActive || !canRevokeCorrection || revokingRequestId !== null} className={`bg-white ${canRevokeActive ? 'hover:bg-amber-50 hover:border-amber-200' : 'opacity-40 cursor-not-allowed'}`}>
                    <ShieldAlert size={14} className={canRevokeActive ? 'text-amber-500' : 'text-gray-400'} />
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => handleDelete(req)} disabled={!canDeleteCorrection || deletingRequestId !== null} className="bg-white hover:bg-red-50 hover:border-red-200">
                    <Trash2 size={14} className="text-red-500" />
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Requests Table */}
      <div className="hidden md:block bg-white shadow-md rounded-lg overflow-hidden border border-gray-200">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Recipient</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Target Scope</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Requested Corrections</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Lifespan</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Creator</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Policy</th>
                <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
                <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200">
              {isLoading ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-gray-400">
                    <div className="flex flex-col items-center justify-center space-y-2">
                      <RotateCcw size={24} className="animate-spin text-blue-500" />
                      <span className="text-sm font-medium">Fetching secure tokens...</span>
                    </div>
                  </td>
                </tr>
              ) : filteredRequests.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-gray-400 italic">
                    No matching correction requests found.
                  </td>
                </tr>
              ) : (
                filteredRequests.map(req => {
                  const isExpired = req.status === 'expired' || new Date(req.expiresAt) < new Date();
                  const canRevokeActive = req.status === 'pending' && !isExpired;

                  return (
                    <tr key={req.id} className="hover:bg-gray-50 transition-colors">
                      {/* Recipient */}
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="text-sm font-bold text-gray-900">{req.applicantName}</div>
                      </td>

                      {/* Target Scope */}
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex flex-col space-y-1">
                          <span className={`w-fit px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-tight ${req.targetType === 'employee' ? 'bg-purple-100 text-purple-800' : 'bg-amber-100 text-amber-800'}`}>
                            {req.targetType === 'employee' ? 'Employee' : 'Onboarding'}
                          </span>
                          <span className="text-xs font-mono text-gray-500">{req.targetId}</span>
                        </div>
                      </td>

                      {/* Requested Corrections */}
                      <td className="px-6 py-4">
                        <div className="flex flex-wrap gap-1 max-w-xs">
                          {req.requestedFields.map(fieldId => (
                            <span key={fieldId} className="px-2 py-0.5 text-xs bg-slate-100 text-slate-700 rounded border border-slate-200" title={fieldId}>
                              {getFieldLabel(fieldId)}
                            </span>
                          ))}
                        </div>
                      </td>

                      {/* Lifespan */}
                      <td className="px-6 py-4 whitespace-nowrap text-xs text-gray-500">
                        <div className="flex flex-col space-y-1">
                          <div><span className="font-semibold text-gray-400 uppercase tracking-tight text-[9px] mr-1">Created:</span>{new Date(req.createdAt).toLocaleString()}</div>
                          <div><span className="font-semibold text-gray-400 uppercase tracking-tight text-[9px] mr-1">Expires:</span>{new Date(req.expiresAt).toLocaleString()}</div>
                        </div>
                      </td>

                      {/* Creator */}
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-700">
                        {req.createdBy || 'System'}
                      </td>

                      {/* Storage Policy */}
                      <td className="px-6 py-4 whitespace-nowrap text-xs">
                        {req.deleteOldFiles ? (
                          <span className="text-red-600 bg-red-50 px-1.5 py-0.5 rounded border border-red-100 font-semibold" title="Replaced documents are automatically deleted from Storage on submit.">
                            Clean Replace
                          </span>
                        ) : (
                          <span className="text-slate-600 bg-slate-50 px-1.5 py-0.5 rounded border border-slate-100 font-semibold" title="Replaced documents are left in Storage; only their URLs are updated.">
                            Keep Old Files
                          </span>
                        )}
                      </td>

                      {/* Status */}
                      <td className="px-6 py-4 whitespace-nowrap">
                        {getStatusBadge(req.status, req.expiresAt)}
                      </td>

                      {/* Actions */}
                      <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                        <div className="flex justify-end space-x-2">
                          {/* Copy Link */}
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleCopyLink(req)}
                            title="Copy Correction Link"
                            className="bg-white hover:bg-slate-50"
                          >
                            {copiedId === req.id ? (
                              <Check size={14} className="text-green-600 animate-bounce" />
                            ) : (
                              <Copy size={14} className="text-gray-500" />
                            )}
                          </Button>

                          {/* Revoke (Mark Expired) */}
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleRevoke(req)}
                            disabled={!canRevokeActive || !canRevokeCorrection || revokingRequestId !== null}
                            title={canRevokeActive ? "Revoke / Expire Link" : "Cannot Revoke (Already Expired/Used)"}
                            className={`bg-white ${canRevokeActive ? 'hover:bg-amber-50 hover:border-amber-200' : 'opacity-40 cursor-not-allowed'}`}
                          >
                            <ShieldAlert size={14} className={canRevokeActive ? 'text-amber-500' : 'text-gray-400'} />
                          </Button>

                          {/* Permanently Delete */}
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => handleDelete(req)}
                            disabled={!canDeleteCorrection || deletingRequestId !== null}
                            title="Delete Request and Token"
                            className="bg-white hover:bg-red-50 hover:border-red-200"
                          >
                            <Trash2 size={14} className="text-red-500" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {requests.length >= resultLimit && (
          <div className="p-4 border-t border-gray-100 flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              disabled={isLoading}
              onClick={() => setResultLimit((prev) => prev + 100)}
            >
              {isLoading ? 'Loading...' : 'Load More Correction Requests'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
};

export default AdminCorrectionRequestsPage;
