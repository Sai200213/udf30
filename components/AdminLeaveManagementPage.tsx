
import React, { useState, useMemo, useEffect } from 'react';
import { defaultLeavePolicy } from '../src/constants/defaults';
import { LeaveRequest, RequestStatus, Role, WorkflowConfig, User, Permission, Site, SubmittedFormData, LeaveBalance, LeaveType, LeavePolicy, LeaveTypeConfig } from '../types';
import Button from './common/Button';
import Modal from './common/Modal';
import Textarea from './common/Textarea';
import Input from './common/Input';
import { CheckCircle, XCircle, Eye, Clock, ListChecks, History, Info, Shield, Zap, Wallet, Settings, ToggleLeft, ToggleRight, Save, CalendarCheck, Plus, Trash2, RotateCcw, Loader2 } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import PremiumSelect from './common/PremiumSelect';
import { QueryDocumentSnapshot, DocumentData, collection, getDocs, limit, orderBy, query, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { db, functions } from '../src/firebase/config';
import { getEmployeeLookupMap, resolveEmployeeDoc } from '../src/services/employeeService';
import { fetchLeaveRequestsPage } from '../src/services/requestService';
import { getEffectiveApprovalLevel, isRoleAssignedToSite } from '../src/utils/workflowHelper';
import { useData } from '../src/contexts/DataContext';
import SecureDocumentLink from '../src/components/common/SecureDocumentLink';

interface AdminLeaveManagementPageProps {
    leaveRequests: LeaveRequest[];
    onAction: (requestId: string, newStatus: RequestStatus, adminComments?: string, isBypass?: boolean) => void;
    userRole?: Role;
    isSuperAdmin: boolean;
    workflowConfigs: WorkflowConfig[];
    sites: Site[];
    submittedForms?: SubmittedFormData[];
    authUser: User | null;
    leaveBalances: LeaveBalance[];
    leavePolicy: LeavePolicy;
    onUpdateLeavePolicy?: (policy: LeavePolicy) => void | Promise<void>;
    onRevert?: (requestId: string, level: number) => void;
    onDelete?: (requestId: string) => void | boolean | Promise<void | boolean>;
    allowedSiteIds?: string[];
}

const AdminLeaveManagementPage: React.FC<AdminLeaveManagementPageProps> = ({
    leaveRequests, onAction, userRole, isSuperAdmin, workflowConfigs, sites, authUser, leaveBalances, leavePolicy, onUpdateLeavePolicy,
    onRevert, onDelete, allowedSiteIds
}) => {
    const { staffUsers, roles } = useData();
    const [activeTab, setActiveTab] = useState<'REQUESTS' | 'POLICY' | 'BALANCES'>('REQUESTS');
    const [selectedRequest, setSelectedRequest] = useState<LeaveRequest | null>(null);
    const [selectedEmpRecord, setSelectedEmpRecord] = useState<any>(null);
    const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
    const [adminComments, setAdminComments] = useState('');
    const [revertTargetLevel, setRevertTargetLevel] = useState(1);
    const [filterStatus, setFilterStatus] = useState<RequestStatus | 'ALL'>('ALL');
    const [localStatusOverrides, setLocalStatusOverrides] = useState<Record<string, RequestStatus>>({});
    const [balanceEmpId, setBalanceEmpId] = useState('');
    const [balanceEmpDoc, setBalanceEmpDoc] = useState<any>(null);
    const [balanceLeaveType, setBalanceLeaveType] = useState('Casual Leave');
    const [balanceDelta, setBalanceDelta] = useState('1');
    const [balanceReason, setBalanceReason] = useState('');
    const [balanceLedger, setBalanceLedger] = useState<any[]>([]);
    const [isLoadingBalance, setIsLoadingBalance] = useState(false);
    const [isAdjustingBalance, setIsAdjustingBalance] = useState(false);
    const [balanceStatusMsg, setBalanceStatusMsg] = useState<{ text: string; isError?: boolean } | null>(null);

    const loadEmployeeBalanceAndLedger = async (rawId: string) => {
        const cleanId = rawId.trim().toUpperCase();
        if (!cleanId) return;
        setIsLoadingBalance(true);
        setBalanceStatusMsg(null);
        try {
            const emp = await resolveEmployeeDoc(cleanId);
            if (!emp?.data) {
                setBalanceEmpDoc(null);
                setBalanceLedger([]);
                setBalanceStatusMsg({ text: `Employee "${cleanId}" not found.`, isError: true });
                return;
            }
            const resolvedDocId = emp.ref?.id || emp.snap?.id || (emp.data as any).id || cleanId;
            setBalanceEmpDoc({ id: resolvedDocId, ...(emp.data as any) });
            const empKeys = Array.from(new Set([resolvedDocId, (emp.data as any).employeeId, (emp.data as any).portalId].filter(Boolean)));
            const ledgerSnaps = await Promise.all(
                empKeys.slice(0, 3).map(key =>
                    getDocs(query(collection(db, 'leave_ledger'), where('employeeId', '==', key), orderBy('createdAt', 'desc'), limit(25)))
                        .catch(() => getDocs(query(collection(db, 'leave_ledger'), where('employeeId', '==', key), limit(25))))
                )
            );
            const merged = new Map<string, any>();
            ledgerSnaps.forEach(s => s.docs.forEach(d => merged.set(d.id, { id: d.id, ...d.data() })));
            const entries = Array.from(merged.values()).sort((a, b) => {
                const ta = a.createdAt?.toMillis?.() || new Date(a.createdAt || a.timestamp || 0).getTime();
                const tb = b.createdAt?.toMillis?.() || new Date(b.createdAt || b.timestamp || 0).getTime();
                return tb - ta;
            });
            setBalanceLedger(entries);
        } catch (err: any) {
            setBalanceStatusMsg({ text: `Failed to load balance/ledger: ${err?.message || 'Unknown error'}`, isError: true });
        } finally {
            setIsLoadingBalance(false);
        }
    };

    const handleAdjustLeaveBalance = async (e: React.FormEvent) => {
        e.preventDefault();
        if (isAdjustingBalance) return;
        const targetId = (balanceEmpDoc?.employeeId || balanceEmpId).trim().toUpperCase();
        const delta = Number(balanceDelta);
        if (!targetId || !Number.isFinite(delta) || delta === 0) {
            setBalanceStatusMsg({ text: 'Enter a valid Employee ID and non-zero adjustment days.', isError: true });
            return;
        }
        setIsAdjustingBalance(true);
        setBalanceStatusMsg(null);
        try {
            const fn = httpsCallable<
                { employeeId: string; leaveType: string; deltaDays: number; reason?: string },
                { success: boolean; newBalance: number }
            >(functions, 'adjustLeaveBalanceServer');
            const res = await fn({
                employeeId: targetId,
                leaveType: balanceLeaveType,
                deltaDays: delta,
                ...(balanceReason.trim() ? { reason: balanceReason.trim() } : {})
            });
            setBalanceStatusMsg({ text: `Updated ${balanceLeaveType} for ${targetId}. New balance: ${res.data.newBalance} days.` });
            setBalanceReason('');
            await loadEmployeeBalanceAndLedger(targetId);
        } catch (err: any) {
            setBalanceStatusMsg({ text: `Adjustment failed: ${err?.message || 'Unknown error'}`, isError: true });
        } finally {
            setIsAdjustingBalance(false);
        }
    };

    // BUG-A56-01 & Phase 4 (#3): Clear previous employee record immediately to prevent cross-employee balance flash
    useEffect(() => {
        setSelectedEmpRecord(null);
        if (!selectedRequest?.employeeId) {
            return;
        }
        let cancelled = false;
        resolveEmployeeDoc(selectedRequest.employeeId)
            .then(res => {
                if (!cancelled && res?.data) {
                    setSelectedEmpRecord(res.data);
                }
            })
            .catch(err => console.warn("Failed to load employee doc for leave balance:", err));
        return () => { cancelled = true; };
    }, [selectedRequest?.employeeId]);
    const [isLookupLoading, setIsLookupLoading] = useState(false);
    const [isProcessingAction, setIsProcessingAction] = useState(false);

    // On-demand cursor-paginated historical data (Approved/Rejected/ALL records loaded when tab is clicked — UDF-AUD-133)
    const [historicalRequests, setHistoricalRequests] = useState<LeaveRequest[]>([]);
    const [historicalCursor, setHistoricalCursor] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
    const [historicalHasMore, setHistoricalHasMore] = useState(false);
    const [isLoadingHistorical, setIsLoadingHistorical] = useState(false);
    const [isLoadingMoreHistorical, setIsLoadingMoreHistorical] = useState(false);

    const [localPolicy, setLocalPolicy] = useState<LeavePolicy>(() => {
        if (leavePolicy && Array.isArray(leavePolicy.leaveTypes) && leavePolicy.leaveTypes.length > 0) {
            return leavePolicy;
        }
        return defaultLeavePolicy;
    });

    // Ensure localPolicy syncs when leavePolicy prop updates
    useEffect(() => {
        if (leavePolicy && Array.isArray(leavePolicy.leaveTypes) && leavePolicy.leaveTypes.length > 0) {
            setLocalPolicy(leavePolicy);
        }
    }, [leavePolicy]);

    const config = workflowConfigs.find(c => c.moduleId === 'LEAVES');
    const hasPermission = (p: Permission) => {
        if (isSuperAdmin) return true;
        if (userRole?.isDisabled) return false;
        const userOverrides = (authUser as any)?.permissionOverrides;
        if (userOverrides && userOverrides[p] !== undefined) {
            return !!userOverrides[p];
        }
        return Boolean(userRole?.permissions?.includes(p));
    };

    const hasManagePerm = isSuperAdmin || 
      hasPermission(Permission.MANAGE_LEAVES) ||
      hasPermission(Permission.LEAVES_APPROVE);

    const canManagePolicy = isSuperAdmin || hasPermission(Permission.MANAGE_SYSTEM) || hasPermission(Permission.LEAVES_MANAGE_BALANCES);

    const canReview = (req: LeaveRequest) => {
        if (req.status !== RequestStatus.PENDING) return false;
        if (isSuperAdmin) return true;
        if (!hasPermission(Permission.LEAVES_APPROVE) && !hasPermission(Permission.LEAVES_REJECT)) return false;

        const site = sites.find(s => s.id === req.siteId);
        const effectiveLevel = getEffectiveApprovalLevel(req.currentLevel, site, config, staffUsers, roles);

        const currentLevelConfig = config?.levels.find(l => l.level === effectiveLevel);
        return currentLevelConfig?.roleId === userRole?.id;
    };

    // Fetch first cursor page of historical data on-demand when filter changes to Approved/Rejected/ALL
    useEffect(() => {
        if (filterStatus === RequestStatus.APPROVED || filterStatus === RequestStatus.REJECTED || filterStatus === 'ALL') {
            let cancelled = false;
            setIsLoadingHistorical(true);
            const targetStatus = filterStatus === 'ALL' ? undefined : filterStatus;
            fetchLeaveRequestsPage(targetStatus, allowedSiteIds, 50, null)
                .then(res => {
                    if (cancelled) return;
                    setHistoricalRequests(res.items);
                    setHistoricalCursor(res.lastDoc);
                    setHistoricalHasMore(res.hasMore);
                })
                .catch(err => console.error('Failed to fetch historical leave data:', err))
                .finally(() => {
                    if (!cancelled) setIsLoadingHistorical(false);
                });
            return () => { cancelled = true; };
        }
    }, [filterStatus, allowedSiteIds]);

    const handleLoadMoreHistorical = async () => {
        if (isLoadingMoreHistorical || !historicalHasMore || !historicalCursor) return;
        setIsLoadingMoreHistorical(true);
        try {
            const targetStatus = filterStatus === 'ALL' ? undefined : filterStatus;
            const res = await fetchLeaveRequestsPage(targetStatus, allowedSiteIds, 50, historicalCursor);
            setHistoricalRequests(prev => {
                const seen = new Set(prev.map(r => r.id));
                return [...prev, ...res.items.filter(item => !seen.has(item.id))];
            });
            setHistoricalCursor(res.lastDoc);
            setHistoricalHasMore(res.hasMore);
        } catch (err) {
            console.error('Failed to load more leave requests:', err);
        } finally {
            setIsLoadingMoreHistorical(false);
        }
    };

    const getEmployeeBalance = (employeeId: string, type: string) => {
        // Compute balance directly from master employees collection or selected record (UDF-AUD-64)
        const matchesSelected = selectedEmpRecord && (
            selectedEmpRecord.employeeId === employeeId ||
            selectedEmpRecord.id === employeeId ||
            selectedEmpRecord.portalId === employeeId
        );

        if (matchesSelected) {
            const keyMap: Record<string, string> = {
                'Casual Leave': 'casual',
                'Sick Leave': 'sick',
                'Earned Leave': 'earned',
                'Privilege Leave': 'privilege'
            };
            const shortKey = keyMap[type] || type.toLowerCase();
            const configType = leavePolicy?.leaveTypes?.find(lt => lt.label === type || lt.typeId === type || lt.typeId === shortKey);
            const total = configType?.defaultQuota ?? 12;
            const rawBalance = selectedEmpRecord.leaveBalance?.[shortKey];
            const hasExplicitRemaining = rawBalance !== undefined;
            const numRaw = Number(rawBalance);
            const remaining = hasExplicitRemaining ? Math.max(0, numRaw) : total;
            const used = hasExplicitRemaining 
                ? (numRaw < 0 ? Math.min(total, -numRaw) : Math.max(0, total - numRaw))
                : 0;

            if (type === LeaveType.UNPAID) return { total: '∞', used, remaining: '∞' };
            return { total, used, remaining: Math.max(0, remaining) };
        }

        const empBalance = leaveBalances.find(b => 
            b.employeeId === employeeId || 
            b.id === employeeId || 
            (b as any).portalId === employeeId
        );
        if (!empBalance) return { total: 0, used: 0, remaining: 0 };
        const bal = empBalance.balances[type];
        if (type === LeaveType.UNPAID) return { total: '∞', used: bal?.used || 0, remaining: '∞' };
        const t = Math.max(0, bal?.total || 0);
        const u = Math.max(0, bal?.used || 0);
        return { total: t, used: u, remaining: Math.max(0, t - u) };
    };

    const closeDetailsModal = () => {
        if (isProcessingAction) return;
        setIsDetailsModalOpen(false);
        setSelectedRequest(null);
        setAdminComments('');
    };

    const openDetailsModal = (request: LeaveRequest) => {
        setSelectedRequest(request);
        setAdminComments('');
        setIsDetailsModalOpen(true);
    };

    // Merge real-time pending data with on-demand historical data
    const allRequests = useMemo(() => {
        const merged = [...leaveRequests];
        // Add historical records that aren't already in the real-time list
        const existingIds = new Set(leaveRequests.map(r => r.id));
        historicalRequests.forEach(hr => {
            if (!existingIds.has(hr.id)) merged.push(hr);
        });
        return merged.map(r => localStatusOverrides[r.id] ? { ...r, status: localStatusOverrides[r.id] } : r);
    }, [leaveRequests, historicalRequests, localStatusOverrides]);

    const filteredRequests = useMemo(() => {
        return allRequests.filter(req => {
            const matchesStatus = filterStatus === 'ALL' || req.status === filterStatus;
            return matchesStatus;
        }).sort((a, b) => new Date(b.submissionDate).getTime() - new Date(a.submissionDate).getTime());
    }, [allRequests, filterStatus]);

    const selectedBalance = selectedRequest ? getEmployeeBalance(selectedRequest.employeeId, selectedRequest.leaveType) : null;

    const handlePolicyChange = (typeId: string, field: keyof LeaveTypeConfig, value: any) => {
        setLocalPolicy(prev => ({
            ...prev,
            leaveTypes: prev.leaveTypes.map(t => t.typeId === typeId ? { ...t, [field]: value } : t)
        }));
    };

    const handleAddLeaveType = () => {
        const newType: LeaveTypeConfig = {
            typeId: `custom-${uuidv4().slice(0, 8)}`,
            label: 'New Leave Type',
            defaultQuota: 0,
            isActive: true
        };
        setLocalPolicy(prev => ({ ...prev, leaveTypes: [...prev.leaveTypes, newType] }));
    };

    const handleDeleteLeaveType = (typeId: string) => {
        if (window.confirm("Are you sure you want to remove this leave type?")) {
            setLocalPolicy(prev => ({ ...prev, leaveTypes: prev.leaveTypes.filter(t => t.typeId !== typeId) }));
        }
    };

    const savePolicy = async () => {
        if (!onUpdateLeavePolicy) return;
        const hasInvalidQuota = (localPolicy?.leaveTypes ?? []).some(
            lt => typeof lt.defaultQuota !== 'number' || Number.isNaN(lt.defaultQuota) || lt.defaultQuota < 0
        );
        if (hasInvalidQuota) {
            alert("Leave quota (Days / Yr) cannot be negative or invalid.");
            return;
        }
        try {
            await onUpdateLeavePolicy(localPolicy);
            alert("Leave policy updated successfully.");
        } catch (err: any) {
            alert(`Failed to update leave policy: ${err?.message || 'Unknown error'}`);
        }
    };

    return (
        <div className="p-0">
            {(isSuperAdmin || canManagePolicy) && (
                <div className="flex space-x-4 mb-6 border-b border-gray-200 pb-2">
                    <button onClick={() => setActiveTab('REQUESTS')} className={`flex items-center space-x-2 px-4 py-2 border-b-2 font-medium text-sm transition-colors ${activeTab === 'REQUESTS' ? 'border-blue-600 text-blue-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                        <CalendarCheck size={18} /><span>Leave Requests</span>
                    </button>
                    <button onClick={() => {
                        setActiveTab('POLICY');
                        setLocalPolicy({
                            ...(leavePolicy || defaultLeavePolicy),
                            leaveTypes: Array.isArray(leavePolicy?.leaveTypes) ? leavePolicy.leaveTypes : (defaultLeavePolicy?.leaveTypes ?? [])
                        });
                    }} className={`flex items-center space-x-2 px-4 py-2 border-b-2 font-medium text-sm transition-colors ${activeTab === 'POLICY' ? 'border-purple-600 text-purple-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                        <Settings size={18} /><span>Leave Policy</span>
                    </button>
                    <button onClick={() => {
                        setActiveTab('BALANCES');
                        const reloadId = (balanceEmpDoc?.employeeId || balanceEmpId).trim();
                        if (reloadId) {
                            void loadEmployeeBalanceAndLedger(reloadId);
                        }
                    }} className={`flex items-center space-x-2 px-4 py-2 border-b-2 font-medium text-sm transition-colors ${activeTab === 'BALANCES' ? 'border-emerald-600 text-emerald-600' : 'border-transparent text-gray-500 hover:text-gray-700'}`}>
                        <Wallet size={18} /><span>Balances &amp; Ledger</span>
                    </button>
                </div>
            )}

            {activeTab === 'REQUESTS' ? (
                <>
                    <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
                        <div className="flex gap-2">
                            {['ALL', RequestStatus.PENDING, RequestStatus.APPROVED, RequestStatus.REJECTED].map(s => {
                                const pendingCount = allRequests.filter(r => r.status === RequestStatus.PENDING).length;
                                const activeCount = s === 'ALL' ? allRequests.length : allRequests.filter(r => r.status === s).length;
                                const label = s === 'ALL' ? 'Total' : s;
                                const showCount = s === RequestStatus.PENDING || (filterStatus === s && !isLoadingHistorical);
                                const countText = s === RequestStatus.PENDING
                                    ? ` (${pendingCount})`
                                    : showCount
                                        ? ` (${activeCount}${historicalHasMore ? '+' : ''})`
                                        : '';
                                return (
                                    <Button key={s} variant={filterStatus === s ? 'primary' : 'secondary'} size="sm" onClick={() => setFilterStatus(s as any)}>
                                        {label}{countText}
                                        {s !== RequestStatus.PENDING && filterStatus === s && isLoadingHistorical && (
                                            <Loader2 size={12} className="ml-1 animate-spin" />
                                        )}
                                    </Button>
                                );
                            })}
                        </div>
                    </div>

                    {/* Mobile Card List (M-03) */}
                    <div className="block md:hidden space-y-3">
                        {filteredRequests.length === 0 ? (
                            <div className="bg-white rounded-xl border border-gray-200 px-4 py-10 text-center text-gray-400 italic shadow-sm">
                                No requests.
                            </div>
                        ) : filteredRequests.map(req => {
                            const site = sites.find(s => s.id === req.siteId);
                            const effectiveLevel = getEffectiveApprovalLevel(req.currentLevel, site, config, staffUsers, roles);
                            const lvlConfig = config?.levels.find(l => l.level === effectiveLevel);
                            const rName = roles?.find(r => r.id === lvlConfig?.roleId)?.name || `Role ${lvlConfig?.roleId || ''}`;
                            return (
                                <div key={req.id} className="bg-white rounded-xl border border-gray-200 p-4 shadow-sm space-y-2">
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="font-semibold text-gray-900 text-sm truncate">{req.employeeName}</p>
                                            <p className="text-xs text-gray-600">{req.leaveType}</p>
                                        </div>
                                        <span className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${req.status === RequestStatus.APPROVED ? 'bg-green-100 text-green-700' : req.status === RequestStatus.REJECTED ? 'bg-red-100 text-red-700' : 'bg-yellow-100 text-yellow-700'}`}>
                                            {req.status}
                                        </span>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 pt-2 border-t border-gray-100">
                                        <span className="text-xs text-gray-500 truncate">{`Level ${effectiveLevel}: ${rName}`}</span>
                                        <Button variant="ghost" size="sm" onClick={() => openDetailsModal(req)} className="shrink-0">
                                            <Eye size={16} className="mr-1" /> Review
                                        </Button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {/* Desktop Table */}
                    <div className="hidden md:block bg-white shadow-md rounded-lg overflow-x-auto border border-gray-200">
                        <table className="min-w-full divide-y divide-gray-200">
                            <thead className="bg-gray-50">
                                <tr>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Employee</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Type</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Approval Step</th>
                                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">Status</th>
                                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Action</th>
                                </tr>
                            </thead>
                            <tbody className="bg-white divide-y divide-gray-200">
                                {filteredRequests.length === 0 ? (
                                    <tr><td colSpan={5} className="px-4 py-10 text-center text-gray-400 italic">No requests.</td></tr>
                                ) : filteredRequests.map(req => (
                                    <tr key={req.id} className="hover:bg-gray-50">
                                        <td className="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">{req.employeeName}</td>
                                        <td className="px-4 py-3 whitespace-nowrap text-sm text-gray-600">{req.leaveType}</td>
                                        <td className="px-4 py-3 whitespace-nowrap text-sm text-gray-500">
                                            {(() => {
                                                const site = sites.find(s => s.id === req.siteId);
                                                const effectiveLevel = getEffectiveApprovalLevel(req.currentLevel, site, config, staffUsers, roles);
                                                const lvlConfig = config?.levels.find(l => l.level === effectiveLevel);
                                                const rName = roles?.find(r => r.id === lvlConfig?.roleId)?.name || `Role ${lvlConfig?.roleId || ''}`;
                                                return `Level ${effectiveLevel}: ${rName}`;
                                            })()}
                                        </td>
                                        <td className="px-4 py-3 whitespace-nowrap text-sm">
                                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${req.status === RequestStatus.APPROVED ? 'bg-green-100 text-green-700' : req.status === RequestStatus.REJECTED ? 'bg-red-100 text-red-700' : 'bg-yellow-100 text-yellow-700'}`}>
                                                {req.status}
                                            </span>
                                        </td>
                                        <td className="px-4 py-3 whitespace-nowrap text-right">
                                            <Button variant="ghost" size="sm" onClick={() => openDetailsModal(req)}><Eye size={16} /></Button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {(filterStatus === 'ALL' || filterStatus === RequestStatus.APPROVED || filterStatus === RequestStatus.REJECTED) && historicalHasMore && (
                        <div className="mt-4 flex justify-center">
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={handleLoadMoreHistorical}
                                disabled={isLoadingMoreHistorical}
                            >
                                {isLoadingMoreHistorical ? (
                                    <><Loader2 size={14} className="mr-1.5 animate-spin" /> Loading older leaves...</>
                                ) : (
                                    `Load More History (Loaded: ${filteredRequests.length})`
                                )}
                            </Button>
                        </div>
                    )}
                </>
            ) : activeTab === 'BALANCES' ? (
                <div className="space-y-6">
                    <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 space-y-4">
                        <h3 className="text-base font-bold text-gray-800 flex items-center gap-2"><Wallet size={18} className="text-emerald-600" /> Adjust Employee Leave Balance &amp; View Ledger</h3>
                        <div className="flex flex-col sm:flex-row gap-3">
                            <Input
                                placeholder="Employee ID (e.g. HY140001)"
                                value={balanceEmpId}
                                onChange={e => setBalanceEmpId(e.target.value)}
                                className="flex-1 font-mono uppercase"
                            />
                            <Button variant="primary" disabled={isLoadingBalance || !balanceEmpId.trim()} onClick={() => loadEmployeeBalanceAndLedger(balanceEmpId)}>
                                {isLoadingBalance ? <Loader2 size={16} className="animate-spin mr-1.5" /> : <Eye size={16} className="mr-1.5" />} Load Balance &amp; Ledger
                            </Button>
                        </div>
                        {balanceStatusMsg && (
                            <p className={`text-xs font-semibold px-3 py-2 rounded-lg border ${balanceStatusMsg.isError ? 'bg-red-50 text-red-700 border-red-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>
                                {balanceStatusMsg.text}
                            </p>
                        )}
                        {balanceEmpDoc && (
                            <div className="space-y-4 pt-2 border-t border-gray-100">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <p className="font-bold text-gray-900">{balanceEmpDoc.applicantName || balanceEmpDoc.employeeName || balanceEmpDoc.name || 'Employee'}</p>
                                        <p className="text-xs font-mono text-gray-500">{balanceEmpDoc.employeeId || balanceEmpDoc.id}</p>
                                    </div>
                                    <div className="flex flex-wrap gap-2 text-xs">
                                        {Object.entries(balanceEmpDoc.leaveBalance || { casual: 12, sick: 7, earned: 15 }).map(([k, v]) => (
                                            <span key={k} className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 font-bold capitalize">
                                                {k}: {String(v)}
                                            </span>
                                        ))}
                                    </div>
                                </div>
                                <form onSubmit={handleAdjustLeaveBalance} className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-slate-50 p-4 rounded-xl border border-slate-200 items-end">
                                    <div>
                                        <label className="block text-[11px] font-bold text-gray-600 uppercase mb-1">Leave Type</label>
                                        <select value={balanceLeaveType} onChange={e => setBalanceLeaveType(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-md bg-white text-sm">
                                            {(leavePolicy?.leaveTypes?.filter(lt => lt.isActive) || [{ label: 'Casual Leave' }, { label: 'Sick Leave' }, { label: 'Earned Leave' }]).map(lt => (
                                                <option key={lt.label} value={lt.label}>{lt.label}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <Input label="Delta Days (+/-)" type="number" step="0.5" value={balanceDelta} onChange={e => setBalanceDelta(e.target.value)} required />
                                    <Input label="Reason" placeholder="e.g. Manual credit / audit correction" value={balanceReason} onChange={e => setBalanceReason(e.target.value)} />
                                    <Button type="submit" variant="primary" className="bg-emerald-600 hover:bg-emerald-700" disabled={isAdjustingBalance}>
                                        {isAdjustingBalance ? 'Applying...' : 'Apply Adjustment'}
                                    </Button>
                                </form>
                                <div>
                                    <h4 className="text-xs font-bold uppercase text-gray-500 mb-2 flex items-center gap-1.5"><History size={14} /> Immutable Leave Ledger ({balanceLedger.length})</h4>
                                    {balanceLedger.length === 0 ? (
                                        <p className="text-xs text-gray-400 italic py-3">No ledger entries yet for this employee.</p>
                                    ) : (
                                        <div className="overflow-x-auto border border-gray-200 rounded-lg">
                                            <table className="min-w-full divide-y divide-gray-200 text-xs">
                                                <thead className="bg-gray-50">
                                                    <tr>
                                                        <th className="px-3 py-2 text-left font-bold text-gray-500">Type</th>
                                                        <th className="px-3 py-2 text-left font-bold text-gray-500">Delta</th>
                                                        <th className="px-3 py-2 text-left font-bold text-gray-500">New Bal</th>
                                                        <th className="px-3 py-2 text-left font-bold text-gray-500">Reason</th>
                                                        <th className="px-3 py-2 text-left font-bold text-gray-500">By</th>
                                                    </tr>
                                                </thead>
                                                <tbody className="divide-y divide-gray-100 bg-white">
                                                    {balanceLedger.map((entry: any) => (
                                                        <tr key={entry.id}>
                                                            <td className="px-3 py-2 font-semibold">{entry.leaveType || entry.type || '-'}</td>
                                                            <td className={`px-3 py-2 font-bold ${Number(entry.deltaDays ?? entry.delta ?? 0) >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>{Number(entry.deltaDays ?? entry.delta ?? 0) > 0 ? `+${entry.deltaDays ?? entry.delta}` : String(entry.deltaDays ?? entry.delta ?? 0)}</td>
                                                            <td className="px-3 py-2 font-mono">{entry.newBalance ?? entry.balanceAfter ?? '-'}</td>
                                                            <td className="px-3 py-2 text-gray-600">{entry.reason || entry.action || '-'}</td>
                                                            <td className="px-3 py-2 text-gray-500">{entry.actorName || entry.adjustedBy || entry.createdBy || '-'}</td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <div className="bg-white rounded-lg shadow border border-gray-200 p-6 max-w-4xl">
                    <div className="flex flex-wrap items-center justify-between gap-4 mb-6 border-b border-gray-100 pb-4">
                        <div>
                            <h3 className="text-xl font-bold text-gray-900">Leave Policy Configuration</h3>
                            <p className="text-xs text-gray-500 mt-1">Configure company-wide annual leave quotas and visibility rules for employees.</p>
                        </div>
                        <div className="flex items-center space-x-2">
                            <Button onClick={() => setLocalPolicy(defaultLeavePolicy)} variant="secondary" size="sm">
                                <RotateCcw size={16} className="mr-1.5" /> Restore Defaults
                            </Button>
                            <Button onClick={handleAddLeaveType} variant="secondary" size="sm">
                                <Plus size={16} className="mr-1.5" /> Add Leave Type
                            </Button>
                            <Button onClick={savePolicy} variant="primary" size="sm">
                                <Save size={16} className="mr-1.5" /> Save Policy
                            </Button>
                        </div>
                    </div>

                    {/* Visibility Settings Toggle */}
                    <div className="mb-6 p-4 rounded-xl border border-purple-100 bg-purple-50/50 flex items-center justify-between">
                        <div>
                            <p className="text-sm font-semibold text-gray-900">Show Leave Balances To Employees</p>
                            <p className="text-xs text-gray-500">Allows employees to view their remaining leave balances on their employee portal dashboard.</p>
                        </div>
                        <button
                            onClick={() => setLocalPolicy(prev => ({ ...prev, showBalancesToEmployees: !prev.showBalancesToEmployees }))}
                            className="focus:outline-none"
                            type="button"
                        >
                            {localPolicy.showBalancesToEmployees ? (
                                <ToggleRight size={36} className="text-purple-600 transition-colors" />
                            ) : (
                                <ToggleLeft size={36} className="text-gray-400 transition-colors" />
                            )}
                        </button>
                    </div>

                    {/* Leave Types List */}
                    <div className="space-y-4">
                        <div className="flex items-center justify-between">
                            <h4 className="text-xs font-bold uppercase tracking-wider text-gray-400">Leave Types & Annual Default Quotas</h4>
                            <span className="text-xs text-gray-400">{(localPolicy?.leaveTypes ?? []).length} Total Types</span>
                        </div>
                        {(localPolicy?.leaveTypes ?? []).map((lt) => (
                            <div key={lt.typeId} className="flex items-center justify-between p-4 rounded-xl border bg-white border-gray-200 shadow-sm hover:border-gray-300 transition-all">
                                <div className="flex items-center space-x-4 flex-grow">
                                    <button onClick={() => handlePolicyChange(lt.typeId, 'isActive', !lt.isActive)} type="button" title={lt.isActive ? "Active (Click to disable)" : "Disabled (Click to enable)"}>
                                        {lt.isActive ? <ToggleRight size={28} className="text-green-500" /> : <ToggleLeft size={28} className="text-gray-400" />}
                                    </button>
                                    <Input value={lt.label} onChange={(e) => handlePolicyChange(lt.typeId, 'label', e.target.value)} className="font-semibold" />
                                </div>
                                <div className="flex items-center space-x-3 w-56 justify-end">
                                    <div className="flex items-center space-x-2">
                                        <span className="text-xs text-gray-500 whitespace-nowrap">Days / Yr:</span>
                                        <Input type="number" min={0} value={lt.defaultQuota} onChange={(e) => handlePolicyChange(lt.typeId, 'defaultQuota', Math.max(0, parseInt(e.target.value, 10) || 0))} className="w-20 text-center font-mono font-bold" />
                                    </div>
                                    <button onClick={() => handleDeleteLeaveType(lt.typeId)} className="text-red-400 hover:text-red-600 p-1.5 rounded hover:bg-red-50 transition-colors" title="Delete Leave Type" type="button">
                                        <Trash2 size={18} />
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {selectedRequest && isDetailsModalOpen && (
                <Modal isOpen={isDetailsModalOpen} onClose={closeDetailsModal} title="Leave Details" size="lg">
                    <div className="space-y-6">
                        <div className="grid grid-cols-2 gap-4">
                            <div><p className="text-xs text-gray-400 uppercase font-bold">Employee</p><p>{selectedRequest.employeeName}</p></div>
                            <div><p className="text-xs text-gray-400 uppercase font-bold">Type</p><p>{selectedRequest.leaveType}</p></div>
                            <div><p className="text-xs text-gray-400 uppercase font-bold">Dates</p><p>{selectedRequest.startDate} to {selectedRequest.endDate}</p></div>
                             <div>
                                 <p className="text-xs text-gray-400 uppercase font-bold">Current Step</p>
                                 <p className="text-blue-600 font-medium">
                                     {(() => {
                                         const site = sites.find(s => s.id === selectedRequest.siteId);
                                         const effectiveLevel = getEffectiveApprovalLevel(selectedRequest.currentLevel, site, config, staffUsers, roles);
                                         const lvlConfig = config?.levels.find(l => l.level === effectiveLevel);
                                         const rName = roles?.find(r => r.id === lvlConfig?.roleId)?.name || `Role ${lvlConfig?.roleId || ''}`;
                                         return `Level ${effectiveLevel}: ${rName}`;
                                     })()}
                                 </p>
                             </div>
                        </div>

                        {(isSuperAdmin || hasPermission(Permission.LEAVES_DELETE)) && (
                            <div className="flex justify-end border-b border-gray-100 pb-4">
                                <Button
                                    variant="danger"
                                    size="sm"
                                    onClick={async () => {
                                        if (onDelete && selectedRequest) {
                                            const idToDelete = selectedRequest.id;
                                            try {
                                                const deleted = await onDelete(idToDelete);
                                                if (deleted === false) return;
                                                setHistoricalRequests(prev => prev.filter(r => r.id !== idToDelete));
                                                if (balanceEmpDoc?.employeeId && balanceEmpDoc.employeeId === selectedRequest.employeeId) {
                                                    void loadEmployeeBalanceAndLedger(balanceEmpDoc.employeeId);
                                                }
                                                closeDetailsModal();
                                            } catch (err: any) {
                                                alert(`Failed to delete leave record: ${err?.message || 'Unknown error'}`);
                                            }
                                        }
                                    }}
                                    className="!bg-red-50 !text-red-600 hover:!bg-red-600 hover:!text-white border-red-200"
                                >
                                    <Trash2 size={16} className="mr-2" /> Delete Permanent Record
                                </Button>
                            </div>
                        )}

                        {selectedBalance && (
                            <div className="bg-blue-50 border border-blue-100 rounded-md p-3 flex justify-between">
                                <div className="text-blue-800 font-medium font-bold">Available {selectedRequest.leaveType} Balance:</div>
                                <div className="font-bold text-blue-900">{selectedBalance.remaining} / {selectedBalance.total} Days</div>
                            </div>
                        )}

                        {((selectedRequest as any).supportingDoc || (selectedRequest as any).document || (selectedRequest as any).supportingDocument) && (
                            <div className="bg-indigo-50 border border-indigo-100 rounded-md p-3 flex items-center justify-between">
                                <span className="text-xs font-bold text-indigo-800 uppercase">Supporting / Medical Document</span>
                                <SecureDocumentLink
                                    path={typeof ((selectedRequest as any).supportingDoc || (selectedRequest as any).document) === 'string'
                                        ? ((selectedRequest as any).supportingDoc || (selectedRequest as any).document)
                                        : ((selectedRequest as any).document?.url || (selectedRequest as any).supportingDocument)}
                                    className="text-sm font-semibold text-indigo-600 hover:text-indigo-800 underline"
                                >
                                    View Attached Document
                                </SecureDocumentLink>
                            </div>
                        )}

                        <div className="bg-gray-50 p-3 rounded-md border border-gray-200">
                            <p className="text-xs text-gray-400 uppercase font-bold mb-1">Reason</p>
                            <p className="text-sm text-gray-700">{selectedRequest.reason || 'None.'}</p>
                        </div>

                        {selectedRequest.approvalHistory.length > 0 && (
                            <div>
                                <p className="text-xs text-gray-400 uppercase font-bold mb-2 flex items-center"><History size={14} className="mr-1" /> History</p>
                                <div className="space-y-2 border-l-2 border-gray-100 ml-2 pl-4">
                                    {selectedRequest.approvalHistory.map((h, i) => (
                                        <div key={i} className="relative mb-2">
                                            <div className="absolute -left-[22px] top-1.5 w-3 h-3 rounded-full bg-blue-500" />
                                            <p className="text-sm font-semibold">{h.actionByRole} ({h.actionBy}) <span className="text-xs font-normal text-gray-400">— Level {h.level} {h.status}</span></p>
                                            {h.comments && <p className="text-xs text-gray-500 italic">"{h.comments}"</p>}
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {canReview(selectedRequest) && (
                            <div className="pt-4 border-t border-gray-100 space-y-4">
                                <Textarea label="Decision Comments" value={adminComments} onChange={e => setAdminComments(e.target.value)} placeholder="Decision notes..." />
                                <div className="flex flex-col sm:flex-row justify-between items-end gap-4 mt-4">
                                    {(() => {
                                        const site = sites.find(s => s.id === selectedRequest.siteId);
                                        const effectiveLevel = getEffectiveApprovalLevel(selectedRequest.currentLevel, site, config, staffUsers, roles);
                                        return (
                                            <div className="flex flex-col space-y-1">
                                                <label className="text-[10px] font-bold text-amber-600 uppercase">Revert to Level</label>
                                                <div className="flex gap-2">
                                                    {isSuperAdmin ? (
                                                        <PremiumSelect
                                                            options={config?.levels.map(l => {
                                                                const roleAssigned = isRoleAssignedToSite(l.roleId, site, staffUsers, roles, Permission.LEAVES_VIEW_SCOPE_ALL);
                                                                const isLastLevel = l.level === config.levels[config.levels.length - 1].level;
                                                                const suffix = (roleAssigned || isLastLevel) ? '' : ' (No staff assigned)';
                                                                return {
                                                                    value: String(l.level),
                                                                    label: `Level ${l.level}: ${roles?.find(r => r.id === l.roleId)?.name || `Step ${l.level}`}${suffix}`
                                                                };
                                                            }) || []}
                                                            value={String(revertTargetLevel)}
                                                            onChange={(val) => setRevertTargetLevel(Number(val))}
                                                            className="w-48"
                                                        />
                                                    ) : null}

                                                    {hasPermission(Permission.LEAVES_REVERT_DECISION) && (isSuperAdmin || effectiveLevel > 1) && (
                                                         <Button
                                                             variant="secondary"
                                                             size="sm"
                                                             disabled={isProcessingAction}
                                                             onClick={async () => {
                                                                 const target = isSuperAdmin ? revertTargetLevel : effectiveLevel - 1;
                                                                 if (window.confirm(`Revert to Level ${target}?`)) {
                                                                     try {
                                                                         setIsProcessingAction(true);
                                                                         await onRevert?.(selectedRequest.id, target);
                                                                         closeDetailsModal();
                                                                     } catch (err: any) {
                                                                         console.error('[Leaves] Revert failed:', err);
                                                                     } finally {
                                                                         setIsProcessingAction(false);
                                                                     }
                                                                 }
                                                             }}
                                                             className="bg-amber-100 text-amber-700"
                                                         >
                                                             {isSuperAdmin ? 'Revert' : 'Revert One Step'}
                                                         </Button>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })()}
                                    <div className="flex gap-2">
                                        {hasPermission(Permission.LEAVES_REJECT) && (
                                            <Button 
                                                variant="danger" 
                                                disabled={isProcessingAction}
                                                onClick={async () => { 
                                                    try {
                                                        setIsProcessingAction(true);
                                                        await onAction(selectedRequest.id, RequestStatus.REJECTED, adminComments); 
                                                        setLocalStatusOverrides(prev => ({ ...prev, [selectedRequest.id]: RequestStatus.REJECTED }));
                                                        closeDetailsModal(); 
                                                    } catch (err: any) {
                                                        console.error('[Leaves] Reject failed:', err);
                                                    } finally {
                                                        setIsProcessingAction(false);
                                                    }
                                                }}
                                            >
                                                Reject
                                            </Button>
                                        )}
                                        {hasPermission(Permission.LEAVES_APPROVE) && (() => {
                                            const site = sites.find(s => s.id === selectedRequest.siteId);
                                            const effectiveLevel = getEffectiveApprovalLevel(selectedRequest.currentLevel, site, config, staffUsers, roles);
                                            const maxLevels = config?.levels.length || 1;
                                            const hasMoreLevels = effectiveLevel < maxLevels;

                                            return (
                                                <div className="flex gap-2">
                                                    <Button 
                                                        variant="primary" 
                                                        disabled={isProcessingAction}
                                                        onClick={async () => { 
                                                            try {
                                                                setIsProcessingAction(true);
                                                                await onAction(selectedRequest.id, RequestStatus.APPROVED, adminComments, false); 
                                                                if (!hasMoreLevels) {
                                                                    setLocalStatusOverrides(prev => ({ ...prev, [selectedRequest.id]: RequestStatus.APPROVED }));
                                                                }
                                                                closeDetailsModal(); 
                                                            } catch (err: any) {
                                                                console.error('[Leaves] Approve failed:', err);
                                                            } finally {
                                                                setIsProcessingAction(false);
                                                            }
                                                        }} 
                                                        className="bg-green-600 hover:bg-green-700"
                                                    >
                                                        {hasMoreLevels ? `Approve Level ${effectiveLevel}` : 'Final Approval'}
                                                    </Button>
                                                    {isSuperAdmin && hasMoreLevels && (
                                                        <Button 
                                                            variant="primary" 
                                                            disabled={isProcessingAction}
                                                            onClick={async () => { 
                                                                if (window.confirm("Bypass remaining levels and grant Direct Final Approval?")) {
                                                                    try {
                                                                        setIsProcessingAction(true);
                                                                        await onAction(selectedRequest.id, RequestStatus.APPROVED, adminComments, true); 
                                                                        setLocalStatusOverrides(prev => ({ ...prev, [selectedRequest.id]: RequestStatus.APPROVED }));
                                                                        closeDetailsModal(); 
                                                                    } catch (err: any) {
                                                                        console.error('[Leaves] Direct final approve failed:', err);
                                                                    } finally {
                                                                        setIsProcessingAction(false);
                                                                    }
                                                                }
                                                            }} 
                                                            className="bg-emerald-700 hover:bg-emerald-800 font-semibold"
                                                        >
                                                            Direct Final Approval
                                                        </Button>
                                                    )}
                                                </div>
                                            );
                                        })()}
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                </Modal>
            )}
        </div>
    );
};

export default AdminLeaveManagementPage;


