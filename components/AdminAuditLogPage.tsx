import log from '../src/utils/logger';
import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { Search, Filter, FileClock, Calendar, Loader2, X } from 'lucide-react';
import { AuditLogEntry, Role, Permission } from '../types';
import { useAuth } from '../src/context/AuthContext';
import { subscribeToAuditLogs, fetchMoreAuditLogs, AuditLogQueryFilter } from '../src/services/auditService';
import type { QueryDocumentSnapshot, DocumentData } from 'firebase/firestore';

interface AdminAuditLogPageProps {
    userRole?: Role;
    isSuperAdmin?: boolean;
}

const AUDIT_PAGE_SIZE = 50;

const AdminAuditLogPage: React.FC<AdminAuditLogPageProps> = ({ userRole, isSuperAdmin }) => {
    const { user } = useAuth();
    const [searchTerm, setSearchTerm] = useState('');
    const [filterModule, setFilterModule] = useState<string>('ALL');
    const [filterAction, setFilterAction] = useState<string>('ALL');
    const [startDate, setStartDate] = useState<string>('');
    const [endDate, setEndDate] = useState<string>('');
    const [liveLogs, setLiveLogs] = useState<AuditLogEntry[]>([]);
    const [olderLogs, setOlderLogs] = useState<AuditLogEntry[]>([]);
    const [lastDoc, setLastDoc] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
    const [hasMore, setHasMore] = useState(false);
    const [isLoading, setIsLoading] = useState(true);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [queryError, setQueryError] = useState<string | null>(null);
    const filterGenRef = useRef(0);

    const serverFilter = useMemo<AuditLogQueryFilter>(() => {
        const hasPermission = (p: Permission) => {
            if (isSuperAdmin) return true;
            if (userRole?.isDisabled === true) return false;
            const overrides = (user as any)?.permissionOverrides;
            if (overrides && overrides[p] !== undefined) return Boolean(overrides[p]);
            return Boolean(userRole?.permissions?.includes(p));
        };

        const hasFullAccess =
            isSuperAdmin ||
            hasPermission(Permission.MANAGE_SYSTEM) ||
            hasPermission(Permission.VIEW_AUDIT_LOGS);

        const currentUid = user?.id || (user as any)?.uid || (user as any)?.portalId;
        const f: AuditLogQueryFilter = {};
        if (!hasFullAccess && currentUid) {
            f.actorId = currentUid;
        }
        if (filterModule !== 'ALL') {
            f.targetModule = filterModule;
        }
        if (startDate) {
            f.startDate = startDate;
        }
        if (endDate) {
            f.endDate = endDate;
        }
        return f;
    }, [user, userRole, isSuperAdmin, filterModule, startDate, endDate]);

    const isAuthorizedEmpty = useMemo(() => {
        const hasPermission = (p: Permission) => {
            if (isSuperAdmin) return true;
            if (userRole?.isDisabled === true) return false;
            const overrides = (user as any)?.permissionOverrides;
            if (overrides && overrides[p] !== undefined) return Boolean(overrides[p]);
            return Boolean(userRole?.permissions?.includes(p));
        };
        const hasFullAccess =
            isSuperAdmin ||
            hasPermission(Permission.MANAGE_SYSTEM) ||
            hasPermission(Permission.VIEW_AUDIT_LOGS);
        const currentUid = user?.id || (user as any)?.uid || (user as any)?.portalId;
        return !hasFullAccess && !currentUid;
    }, [user, userRole, isSuperAdmin]);

    // ─── Server-Filtered Data Subscription (UDF-AUD-137) ─────────────────────
    useEffect(() => {
        filterGenRef.current += 1;
        setOlderLogs([]);
        setLastDoc(null);
        setHasMore(false);
        setQueryError(null);
        setIsLoadingMore(false);

        if (isAuthorizedEmpty) {
            setLiveLogs([]);
            setIsLoading(false);
            return;
        }

        setIsLoading(true);
        log.log("Audit Log Server Filter Subscription:", serverFilter);

        const unsubscribe = subscribeToAuditLogs(
            (logs, meta) => {
                setLiveLogs(logs);
                if (meta) {
                    setLastDoc(meta.lastDoc);
                    setHasMore(meta.hasMore);
                }
                setIsLoading(false);
            },
            AUDIT_PAGE_SIZE,
            serverFilter,
            (err) => {
                setQueryError(err?.message || 'Unable to load filtered audit logs.');
                setIsLoading(false);
            }
        );
        return () => unsubscribe();
    }, [serverFilter, isAuthorizedEmpty]);

    const handleLoadMore = useCallback(async () => {
        if (!lastDoc || isLoadingMore || !hasMore) return;
        const reqGen = filterGenRef.current;
        setIsLoadingMore(true);
        try {
            const res = await fetchMoreAuditLogs(lastDoc, AUDIT_PAGE_SIZE, serverFilter);
            if (reqGen !== filterGenRef.current) return;
            setOlderLogs(prev => {
                const seen = new Set(prev.map(l => l.id));
                const nextNew = res.logs.filter(l => !seen.has(l.id));
                return [...prev, ...nextNew];
            });
            setLastDoc(res.lastDoc);
            setHasMore(res.hasMore);
        } catch (err: any) {
            if (reqGen !== filterGenRef.current) return;
            log.error("Failed to load older audit logs:", err);
            setQueryError(err?.message || 'Failed to load older audit logs.');
        } finally {
            if (reqGen === filterGenRef.current) {
                setIsLoadingMore(false);
            }
        }
    }, [lastDoc, isLoadingMore, hasMore, serverFilter]);

    const auditLogs = useMemo(() => {
        const seen = new Set<string>();
        const merged: AuditLogEntry[] = [];
        for (const item of [...liveLogs, ...olderLogs]) {
            if (!seen.has(item.id)) {
                seen.add(item.id);
                merged.push(item);
            }
        }
        return merged;
    }, [liveLogs, olderLogs]);

    const filteredLogs = useMemo(() => {
        return auditLogs.filter(entry => {
            const detailsText = String(entry.details || (entry as any).description || '');
            const actorText = String(entry.actorName || (entry as any).performedBy || (entry as any).actorEmail || 'System');
            const moduleText = String(entry.targetModule || (entry as any).module || (entry as any).category || 'SYSTEM');
            const actionText = String(entry.actionType || (entry as any).action || 'LOG');

            const searchLower = searchTerm.toLowerCase();
            const matchesSearch =
                detailsText.toLowerCase().includes(searchLower) ||
                actorText.toLowerCase().includes(searchLower) ||
                moduleText.toLowerCase().includes(searchLower) ||
                actionText.toLowerCase().includes(searchLower);
            const matchesAction = filterAction === 'ALL' || actionText.toUpperCase() === filterAction.toUpperCase();
            return matchesSearch && matchesAction;
        });
    }, [auditLogs, searchTerm, filterAction]);

    const getActionColor = (action: string) => {
        switch (action) {
            case 'CREATE': return 'text-green-600 bg-green-50 border-green-200';
            case 'DELETE': return 'text-red-600 bg-red-50 border-red-200';
            case 'UPDATE': return 'text-blue-600 bg-blue-50 border-blue-200';
            case 'APPROVAL': return 'text-emerald-600 bg-emerald-50 border-emerald-200';
            case 'REJECTION': return 'text-orange-600 bg-orange-50 border-orange-200';
            case 'STATUS_CHANGE': return 'text-purple-600 bg-purple-50 border-purple-200';
            case 'SUBMIT': return 'text-indigo-600 bg-indigo-50 border-indigo-200';
            case 'EXPORT': return 'text-teal-600 bg-teal-50 border-teal-200';
            default: return 'text-gray-600 bg-gray-50 border-gray-200';
        }
    };

    return (
        <div className="space-y-6">
            <div className="bg-white p-6 rounded-lg shadow-sm border border-gray-200">
                <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-4">
                    <div>
                        <h2 className="text-xl font-bold text-gray-800 flex items-center">
                            <FileClock className="mr-2 text-slate-600" /> System Audit Logs
                        </h2>
                        <p className="text-sm text-gray-500">Track administrative actions and system changes.</p>
                    </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-3">
                    <div className="lg:col-span-4 relative">
                        <Search className="absolute left-3 top-2.5 text-gray-400" size={18} />
                        <input
                            type="text"
                            className="pl-10 w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none text-sm"
                            placeholder="Search loaded logs by user or details..."
                            value={searchTerm}
                            onChange={e => setSearchTerm(e.target.value)}
                        />
                    </div>
                    <div className="lg:col-span-3 relative">
                        <Filter className="absolute left-3 top-2.5 text-gray-400" size={16} />
                        <select
                            className="pl-9 w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white text-sm"
                            value={filterModule}
                            onChange={e => setFilterModule(e.target.value)}
                        >
                            <option value="ALL">All Modules</option>
                            <option value="EMPLOYEES">Employees</option>
                            <option value="SUBMISSION">Submissions / Onboarding</option>
                            <option value="LEAVES">Leaves</option>
                            <option value="ACCOUNT_UPDATES">Account Updates</option>
                            <option value="RESIGNATIONS">Resignations</option>
                            <option value="BGV">Background Verification</option>
                            <option value="INVITES">Referral Invites</option>
                            <option value="DISCIPLINARY">Disciplinary</option>
                            <option value="STAFF">Staff</option>
                            <option value="ROLES">Roles</option>
                            <option value="SITES">Sites</option>
                            <option value="AUTH">Authentication & Security</option>
                            <option value="RECYCLE_BIN">Recycle Bin</option>
                            <option value="SETTINGS">Settings</option>
                            <option value="SYSTEM">System</option>
                        </select>
                    </div>
                    <div className="lg:col-span-2">
                        <select
                            className="w-full border border-gray-300 rounded-md py-2 px-3 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white text-sm"
                            value={filterAction}
                            onChange={e => setFilterAction(e.target.value)}
                        >
                            <option value="ALL">All Actions</option>
                            <option value="CREATE">CREATE</option>
                            <option value="UPDATE">UPDATE</option>
                            <option value="DELETE">DELETE</option>
                            <option value="APPROVAL">APPROVAL</option>
                            <option value="REJECTION">REJECTION</option>
                            <option value="STATUS_CHANGE">STATUS CHANGE</option>
                            <option value="SUBMIT">SUBMIT</option>
                            <option value="EXPORT">EXPORT</option>
                        </select>
                    </div>
                    <div className="lg:col-span-3 flex flex-col sm:flex-row sm:items-center gap-2 min-w-0">
                        <div className="relative flex-1 min-w-0">
                            <Calendar className="absolute left-2.5 top-2.5 text-gray-400 pointer-events-none" size={14} />
                            <input
                                type="date"
                                value={startDate}
                                onChange={e => setStartDate(e.target.value)}
                                title="From Date"
                                className="pl-8 pr-2 w-full min-w-0 max-w-full border border-gray-300 rounded-md py-2 text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
                            />
                        </div>
                        <span className="text-gray-400 text-xs self-center">to</span>
                        <div className="relative flex-1 min-w-0">
                            <input
                                type="date"
                                value={endDate}
                                onChange={e => setEndDate(e.target.value)}
                                title="To Date"
                                className="px-2 w-full min-w-0 max-w-full border border-gray-300 rounded-md py-2 text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
                            />
                        </div>
                        {(startDate || endDate) && (
                            <button
                                type="button"
                                onClick={() => { setStartDate(''); setEndDate(''); }}
                                title="Clear Dates"
                                className="p-2 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-md"
                            >
                                <X size={14} />
                            </button>
                        )}
                    </div>
                </div>
                {queryError && (
                    <div className="mt-3 px-3 py-2 bg-red-50 border border-red-200 text-red-700 text-xs rounded">
                        {queryError}
                    </div>
                )}
            </div>

            {/* Mobile Card List (M-52) */}
            <div className="block md:hidden space-y-3">
                {isLoading ? (
                    <div className="bg-white rounded-xl border border-gray-200 px-4 py-8 text-center text-gray-400 italic shadow-sm">Loading...</div>
                ) : filteredLogs.length === 0 ? (
                    <div className="bg-white rounded-xl border border-gray-200 px-4 py-8 text-center text-gray-400 italic shadow-sm">No logs found matching criteria.</div>
                ) : (
                    filteredLogs.map(entry => {
                        const actionLabel = entry.actionType || (entry as any).action || 'LOG';
                        return (
                            <div key={entry.id} className="bg-white rounded-xl border border-gray-200 p-4 shadow-sm space-y-2">
                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <span className={`px-2 py-0.5 text-[10px] font-bold rounded border ${getActionColor(actionLabel)}`}>
                                        {actionLabel}
                                    </span>
                                    <span className="text-[11px] text-gray-500">{new Date(entry.timestamp).toLocaleString()}</span>
                                </div>
                                <div className="flex items-center justify-between gap-2 text-xs">
                                    <span className="font-semibold text-gray-900 truncate">{entry.actorName || (entry as any).performedBy || (entry as any).actorEmail || 'System'}</span>
                                    <span className="text-gray-500 font-medium shrink-0">{entry.targetModule || (entry as any).module || (entry as any).category || 'SYSTEM'}</span>
                                </div>
                                <p className="text-xs text-gray-700 break-words pt-1 border-t border-gray-100">{entry.details || (entry as any).description || '—'}</p>
                            </div>
                        );
                    })
                )}
            </div>

            <div className="bg-white shadow-md rounded-lg overflow-hidden border border-gray-200">
                <div className="hidden md:block overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200">
                    <thead className="bg-gray-50">
                        <tr>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Timestamp</th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actor</th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Action</th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Module</th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Details</th>
                        </tr>
                    </thead>
                    <tbody className="bg-white divide-y divide-gray-200">
                        {isLoading ? (
                            <tr><td colSpan={5} className="px-6 py-8 text-center text-gray-400 italic">Loading...</td></tr>
                        ) : filteredLogs.length === 0 ? (
                            <tr><td colSpan={5} className="px-6 py-8 text-center text-gray-400 italic">No logs found matching criteria.</td></tr>
                        ) : (
                            filteredLogs.map(entry => (
                                <tr key={entry.id} className="hover:bg-gray-50">
                                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                        {new Date(entry.timestamp).toLocaleString()}
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                                        {entry.actorName || (entry as any).performedBy || (entry as any).actorEmail || 'System'}
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap">
                                        <span className={`px-2 py-1 text-xs font-bold rounded border ${getActionColor(entry.actionType || (entry as any).action)}`}>
                                            {entry.actionType || (entry as any).action || 'LOG'}
                                        </span>
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                        {entry.targetModule || (entry as any).module || (entry as any).category || 'SYSTEM'}
                                    </td>
                                    <td className="px-6 py-4 text-sm text-gray-700">
                                        <span>
                                            {entry.details || (entry as any).description || '—'}
                                        </span>
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>
                </div>
                {(auditLogs.length > 0 || hasMore) && (
                    <div className="px-6 py-3 bg-gray-50 border-t border-gray-200 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-gray-500">
                        <span>
                            Showing {filteredLogs.length} matching of {auditLogs.length} loaded {auditLogs.length === 1 ? 'log' : 'logs'}
                        </span>
                        {hasMore && (
                            <button
                                type="button"
                                onClick={handleLoadMore}
                                disabled={isLoadingMore}
                                className="inline-flex items-center px-3 py-1.5 rounded-md bg-white border border-gray-300 text-gray-700 font-semibold hover:bg-gray-100 disabled:opacity-50"
                            >
                                {isLoadingMore ? (
                                    <><Loader2 size={14} className="animate-spin mr-1.5" /> Loading older logs...</>
                                ) : (
                                    `Load More Older Logs (+${AUDIT_PAGE_SIZE})`
                                )}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default AdminAuditLogPage;
