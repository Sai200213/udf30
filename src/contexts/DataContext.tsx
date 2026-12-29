import log from "@/src/utils/logger";
import { db, auth } from '../firebase/config';
import { doc, onSnapshot, query, collection, where } from 'firebase/firestore';
import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import {
    SubmittedFormData,
    LeaveRequest,
    AccountUpdateRequest,
    ResignationRequest,
    DisciplinaryAction,
    LeaveBalance,
    FirestoreEmployee,
    Notification,
    DashboardAnalytics,
    DraftSubmission,
    UserType
} from '../../types';
import {
    getGlobalStats,
    subscribeToEmployeeByUid,
    subscribeToSubmissionsByUid,
    subscribeToDrafts
} from '../services/employeeService';
import {
    subscribeToLeaveRequests,
    subscribeToMyLeaveRequests,
    subscribeToAccountUpdates,
    subscribeToMyAccountUpdates,
    subscribeToResignationRequests,
    subscribeToMyResignations,
    subscribeToDisciplinaryActions,
    subscribeToMyDisciplinaryActions
} from '../services/requestService';
import {
    subscribeToRoles,
    subscribeToStaffUsers,
    subscribeToWorkflows,
    subscribeToSites,
    subscribeToFormSections,
    subscribeToEditableFields,
    subscribeToLeavePolicy,
    subscribeToPortalConfig
} from '../services/adminService';
import { useAuth } from '../context/AuthContext';
import { resolveEffectivePortalType } from '../utils/portalUtils';
import {
    Role,
    StaffUser,
    WorkflowConfig,
    Site,
    FormSection,
    LeavePolicy,
    PortalConfig,
    Permission
} from '../../types';
import {
    defaultRoles,
    defaultStaff,
    defaultWorkflows,
    defaultSites,
    defaultFormSections,
    defaultEditableFields,
    defaultLeavePolicy,
    defaultPortalConfig
} from '../constants/defaults';

interface DataContextType {
    // Data
    submittedForms: SubmittedFormData[];
    leaveRequests: LeaveRequest[];
    accountUpdateRequests: AccountUpdateRequest[];
    resignationRequests: ResignationRequest[];
    disciplinaryActions: DisciplinaryAction[];
    leaveBalances: LeaveBalance[];
    employees: FirestoreEmployee[];
    notifications: Notification[];
    drafts: DraftSubmission[];

    setNotifications: React.Dispatch<React.SetStateAction<Notification[]>>;

    // Basic Setters
    setSubmittedForms: React.Dispatch<React.SetStateAction<SubmittedFormData[]>>;
    setLeaveRequests: React.Dispatch<React.SetStateAction<LeaveRequest[]>>;
    setAccountUpdateRequests: React.Dispatch<React.SetStateAction<AccountUpdateRequest[]>>;
    setResignationRequests: React.Dispatch<React.SetStateAction<ResignationRequest[]>>;
    setDisciplinaryActions: React.Dispatch<React.SetStateAction<DisciplinaryAction[]>>;
    setLeaveBalances: React.Dispatch<React.SetStateAction<LeaveBalance[]>>;
    setEmployees: React.Dispatch<React.SetStateAction<FirestoreEmployee[]>>;

    // Structural Data
    roles: Role[];
    staffUsers: StaffUser[];
    workflowConfigs: WorkflowConfig[];
    sites: Site[];
    sections: FormSection[];
    editableFieldIds: string[];
    leavePolicy: LeavePolicy | null;
    portalConfig: PortalConfig | null;
    allowedSiteIds?: string[];
    staffAssignedSiteIds: string[];

    // Structural Setters
    setRoles: React.Dispatch<React.SetStateAction<Role[]>>;
    setStaffUsers: React.Dispatch<React.SetStateAction<StaffUser[]>>;
    setWorkflowConfigs: React.Dispatch<React.SetStateAction<WorkflowConfig[]>>;
    setSites: React.Dispatch<React.SetStateAction<Site[]>>;
    setSections: React.Dispatch<React.SetStateAction<FormSection[]>>;
    setEditableFieldIds: React.Dispatch<React.SetStateAction<string[]>>;
    setLeavePolicy: React.Dispatch<React.SetStateAction<LeavePolicy | null>>;
    setPortalConfig: React.Dispatch<React.SetStateAction<PortalConfig | null>>;

    // Hydration Status
    isRolesLoaded: boolean;
    isSitesLoaded: boolean;
    isStaffLoaded: boolean;

    // Stats
    stats: {
        pendingSubmissions: number;
        activeEmployees: number;
        pendingLeaves: number;
        pendingUpdates: number;
        pendingProfiles: number;
        pendingResignations: number;
    };
    dashboardAnalytics: DashboardAnalytics | null;
    refreshGlobalStats: () => Promise<void>;
    ensureModuleSubscribed: (module: 'LEAVES' | 'ACCOUNT_UPDATES' | 'DISCIPLINE' | 'RESIGNATIONS' | 'DRAFTS') => void;
}

const DataContext = createContext<DataContextType | undefined>(undefined);

export const DataProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const { user, loading: authLoading } = useAuth();
    const location = useLocation();
    const [submittedForms, setSubmittedForms] = useState<SubmittedFormData[]>([]);
    const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
    const [accountUpdateRequests, setAccountUpdateRequests] = useState<AccountUpdateRequest[]>([]);
    const [resignationRequests, setResignationRequests] = useState<ResignationRequest[]>([]);
    const [disciplinaryActions, setDisciplinaryActions] = useState<DisciplinaryAction[]>([]);
    const [leaveBalancesRaw, setLeaveBalancesRaw] = useState<LeaveBalance[]>([]);
    const [employees, setEmployees] = useState<FirestoreEmployee[]>([]);
    const [notifications, setNotifications] = useState<Notification[]>([]);
    const [drafts, setDrafts] = useState<DraftSubmission[]>([]);

    // Structural State
    const [roles, setRoles] = useState<Role[]>(defaultRoles);
    const [staffUsers, setStaffUsers] = useState<StaffUser[]>([]);
    const [workflowConfigs, setWorkflowConfigs] = useState<WorkflowConfig[]>(defaultWorkflows);
    const [sites, setSites] = useState<Site[]>(defaultSites);
    const [sections, setSections] = useState<FormSection[]>(defaultFormSections);
    const [editableFieldIds, setEditableFieldIds] = useState<string[]>(defaultEditableFields);
    const [leavePolicy, setLeavePolicy] = useState<LeavePolicy | null>(defaultLeavePolicy);
    const [portalConfig, setPortalConfig] = useState<PortalConfig | null>(defaultPortalConfig);

    // Hydration tracking for clean rendering without permission or scope flicker
    const [isRolesLoaded, setIsRolesLoaded] = useState(false);
    const [isSitesLoaded, setIsSitesLoaded] = useState(false);
    const [isStaffLoaded, setIsStaffLoaded] = useState(false);

    const [stats, setStats] = useState({
        pendingSubmissions: 0,
        activeEmployees: 0,
        pendingLeaves: 0,
        pendingUpdates: 0,
        pendingProfiles: 0,
        pendingResignations: 0
    });

    const userRoleObj = useMemo(() => {
        if (!user) return undefined;
        return roles.find(r => r.id === (user as any)?.roleId);
    }, [user, roles]);

    const isSuperAdmin = useMemo(() => {
        if (!user) return false;
        return (user as any)?.roleId === 'role-super-admin' || user?.id === 'super-admin';
    }, [user]);

    const hasPermission = useCallback((p: Permission) => {
        if (!user) return false;
        if (isSuperAdmin) return true;
        if (userRoleObj?.isDisabled === true) return false;
        const overrides = (user as any)?.permissionOverrides;
        if (overrides && overrides[p] !== undefined) {
            return Boolean(overrides[p]);
        }
        return Boolean(userRoleObj?.permissions?.includes(p));
    }, [user, isSuperAdmin, userRoleObj]);

    const staffAssignedSiteIds = useMemo(() => {
        if (!user || isSuperAdmin || userRoleObj?.isDisabled === true) return [];

        const validUserId = user.id && typeof user.id === 'string' && user.id.trim() !== '' ? user.id : null;
        const validUserEmail = user.email && typeof user.email === 'string' && user.email.trim() !== '' ? user.email : null;

        const userObj = staffUsers.find(u => (validUserId && u.id === validUserId) || (validUserEmail && u.email === validUserEmail)) || user;
        const managed = Array.isArray((userObj as any)?.sitesManaged) ? (userObj as any).sitesManaged.filter(Boolean) : [];
        
        const targetIds = [validUserId, (userObj as any)?.id, (userObj as any)?.username].filter(id => Boolean(id && typeof id === 'string' && id.trim() !== ''));
        
        const supervised = targetIds.length > 0 
            ? sites.filter(s => (s.supervisorId && targetIds.includes(s.supervisorId)) || (Array.isArray(s.supervisorIds) && s.supervisorIds.some(id => targetIds.includes(id)))).map(s => s.id)
            : [];

        return Array.from(new Set([...managed, ...supervised]));
    }, [user, staffUsers, sites, isSuperAdmin, userRoleObj]);

    // Session Caching & On-Demand Subscription Manager (Phase 2 & 3 + COST-03/06)
    const subscribedModulesRef = useRef<Set<string>>(new Set());
    const dynamicUnsubsRef = useRef<(() => void)[]>([]);
    const empQueryIdsRef = useRef<string[]>([]);

    useEffect(() => {
        if (!user || (user as any).type !== 'Employee') {
            empQueryIdsRef.current = [];
            return;
        }
        const emp = employees[0] as any;
        empQueryIdsRef.current = Array.from(new Set([
            (user as any).portalId,
            (user as any).employeeId,
            user.id,
            emp?.id,
            emp?.portalId,
            emp?.employeeId
        ].filter(Boolean))) as string[];
    }, [user, employees]);

    const ensureModuleSubscribed = useCallback((moduleId: 'LEAVES' | 'ACCOUNT_UPDATES' | 'DISCIPLINE' | 'RESIGNATIONS' | 'DRAFTS') => {
        if (!user) return;
        const userType = (user as any).type;
        if (userType !== 'Admin' && userType !== 'Employee') return;
        // Wait for roles & staff hydration before locking the on-demand Admin subscription scope
        if (userType === 'Admin' && !isSuperAdmin && (!isRolesLoaded || !isStaffLoaded)) return;
        const cacheKey = `${userType}:${moduleId}`;
        if (subscribedModulesRef.current.has(cacheKey)) return;
        subscribedModulesRef.current.add(cacheKey);

        log.log(`[DataContext] On-demand subscribing (${userType}) to module: ${moduleId}`);

        if (userType === 'Employee') {
            const queryIds = empQueryIdsRef.current.length > 0
                ? empQueryIdsRef.current
                : ([(user as any).portalId, (user as any).employeeId, user.id].filter(Boolean) as string[]);

            if (moduleId === 'LEAVES') {
                const unsub = subscribeToMyLeaveRequests(queryIds, (reqs) => {
                    log.log(`[DataContext] Received ${reqs.length} personal leave requests (on-demand)`);
                    setLeaveRequests(reqs);
                });
                dynamicUnsubsRef.current.push(unsub);
            } else if (moduleId === 'ACCOUNT_UPDATES') {
                const unsub = subscribeToMyAccountUpdates(queryIds, (reqs) => {
                    log.log(`[DataContext] Received ${reqs.length} personal account updates (on-demand)`);
                    setAccountUpdateRequests(reqs);
                });
                dynamicUnsubsRef.current.push(unsub);
            } else if (moduleId === 'RESIGNATIONS') {
                const unsub = subscribeToMyResignations(queryIds, (reqs) => {
                    log.log(`[DataContext] Received ${reqs.length} personal resignations (on-demand)`);
                    setResignationRequests(reqs);
                });
                dynamicUnsubsRef.current.push(unsub);
            } else if (moduleId === 'DISCIPLINE') {
                const unsub = subscribeToMyDisciplinaryActions(queryIds, (actions) => {
                    log.log(`[DataContext] Received ${actions.length} personal disciplinary actions (on-demand)`);
                    setDisciplinaryActions(actions);
                });
                dynamicUnsubsRef.current.push(unsub);
            }
            return;
        }

        // Phase 4 (#2): Scope each module strictly to its own *_VIEW_SCOPE_ALL permission to match firestore.rules
        if (moduleId === 'LEAVES') {
            const hasLeaveGlobal = isSuperAdmin || hasPermission(Permission.LEAVES_VIEW_SCOPE_ALL);
            const unsub = subscribeToLeaveRequests((reqs) => {
                log.log(`[DataContext] Received ${reqs.length} pending leave requests (on-demand)`);
                setLeaveRequests(reqs);
            }, hasLeaveGlobal ? undefined : staffAssignedSiteIds);
            dynamicUnsubsRef.current.push(unsub);
        } else if (moduleId === 'ACCOUNT_UPDATES') {
            const hasUpdateGlobal = isSuperAdmin || hasPermission(Permission.ACCOUNT_UPDATES_VIEW_SCOPE_ALL);
            const unsub = subscribeToAccountUpdates((reqs) => {
                log.log(`[DataContext] Received ${reqs.length} pending account updates (on-demand)`);
                setAccountUpdateRequests(reqs);
            }, hasUpdateGlobal ? undefined : staffAssignedSiteIds);
            dynamicUnsubsRef.current.push(unsub);
        } else if (moduleId === 'DISCIPLINE') {
            const hasDisciplineGlobal = isSuperAdmin || hasPermission(Permission.DISCIPLINE_VIEW_SCOPE_ALL);
            const unsub = subscribeToDisciplinaryActions((actions) => {
                log.log(`[DataContext] Received ${actions.length} disciplinary actions (on-demand)`);
                setDisciplinaryActions(actions);
            }, hasDisciplineGlobal ? undefined : staffAssignedSiteIds);
            dynamicUnsubsRef.current.push(unsub);
        } else if (moduleId === 'RESIGNATIONS') {
            const hasResigGlobal = isSuperAdmin || hasPermission(Permission.RESIGNATIONS_VIEW_SCOPE_ALL);
            const unsub = subscribeToResignationRequests((reqs) => {
                log.log(`[DataContext] Received ${reqs.length} resignations (on-demand)`);
                setResignationRequests(reqs);
            }, hasResigGlobal ? undefined : staffAssignedSiteIds);
            dynamicUnsubsRef.current.push(unsub);
        } else if (moduleId === 'DRAFTS') {
            const hasDraftsGlobal = isSuperAdmin || hasPermission(Permission.SUBMISSIONS_VIEW_SCOPE_ALL);
            const unsub = subscribeToDrafts((drafts) => {
                log.log(`[DataContext] Received ${drafts.length} drafts (on-demand)`);
                setDrafts(drafts);
            }, 100, hasDraftsGlobal ? undefined : staffAssignedSiteIds);
            dynamicUnsubsRef.current.push(unsub);
        }
    }, [user, isSuperAdmin, hasPermission, staffAssignedSiteIds, isRolesLoaded, isStaffLoaded]);

    useEffect(() => {
        return () => {
            subscribedModulesRef.current.clear();
            dynamicUnsubsRef.current.forEach(u => u());
            dynamicUnsubsRef.current = [];
        };
    }, [user?.id]);

    const [dashboardAnalytics, setDashboardAnalytics] = useState<DashboardAnalytics | null>(null);

    const leaveBalances = useMemo<LeaveBalance[]>(() => {
        if (!employees || employees.length === 0) return [];
        return employees.map(emp => {
            const validIds = [emp.id, emp.employeeId, (emp as any).portalId, (emp as any).submissionId, (emp as any).uid].filter(Boolean);
            const empLeaves = leaveRequests.filter(r => validIds.includes(r.employeeId) && r.status === 'Approved');
            
            const policyBalances: Record<string, { total: number; used: number }> = {};
            const hasExplicitBalance: Record<string, boolean> = {};

            if (leavePolicy && leavePolicy.leaveTypes) {
                leavePolicy.leaveTypes.forEach(lt => {
                    const keyMap: Record<string, string> = {
                        'Casual Leave': 'casual',
                        'Sick Leave': 'sick',
                        'Earned Leave': 'earned',
                        'Privilege Leave': 'privilege'
                    };
                    const shortKey = keyMap[lt.label] || lt.typeId.toLowerCase();
                    const hasStored = emp.leaveBalance?.[shortKey] !== undefined && emp.leaveBalance?.[shortKey] !== null;
                    const rawStored = hasStored ? Number(emp.leaveBalance[shortKey]) : lt.defaultQuota;
                    const remaining = rawStored < 0 ? Math.max(0, lt.defaultQuota + rawStored) : Math.max(0, rawStored);
                    const total = hasStored ? Math.max(lt.defaultQuota, remaining) : lt.defaultQuota;
                    const used = hasStored ? Math.max(0, total - remaining) : 0;

                    hasExplicitBalance[lt.label] = hasStored;
                    if (lt.typeId) hasExplicitBalance[lt.typeId] = hasStored;

                    policyBalances[lt.label] = { total, used };
                    if (lt.typeId && lt.typeId !== lt.label) {
                        policyBalances[lt.typeId] = { total, used };
                    }
                });
            }

            // Fallback aggregation only when an employee lacks explicit Firestore emp.leaveBalance
            empLeaves.forEach(req => {
                const leaveKey = req.leaveType;
                const matchedType = leavePolicy?.leaveTypes?.find(lt => lt.typeId === leaveKey || lt.label === leaveKey);
                const keysToUpdate = new Set<string>();
                if (matchedType) {
                    keysToUpdate.add(matchedType.label);
                    if (matchedType.typeId) keysToUpdate.add(matchedType.typeId);
                } else {
                    keysToUpdate.add(leaveKey);
                }
                const [sY, sM, sD] = req.startDate.split('-').map(Number);
                const [eY, eM, eD] = req.endDate.split('-').map(Number);
                const startUTC = Date.UTC(sY, sM - 1, sD);
                const endUTC = Date.UTC(eY, eM - 1, eD);
                const days = Math.round((endUTC - startUTC) / (1000 * 3600 * 24)) + 1;
                const usedDays = Math.max(0, days);

                keysToUpdate.forEach(k => {
                    if (hasExplicitBalance[k]) return;
                    if (!policyBalances[k]) {
                        policyBalances[k] = { total: 0, used: 0 };
                    }
                    policyBalances[k].used += usedDays;
                });
            });

            return {
                employeeId: emp.employeeId || emp.id,
                portalId: (emp as any).portalId || emp.id,
                id: emp.id,
                uid: (emp as any).uid || (emp as any).linkedUid || null,
                year: new Date().getFullYear(),
                balances: policyBalances
            };
        });
    }, [employees, leaveRequests, leavePolicy]);

    const setLeaveBalances = useCallback((val: any) => {
        setLeaveBalancesRaw(val);
    }, []);

    const allowedSiteIds = useMemo(() => {
        if (!user) return [];
        if (isSuperAdmin) return undefined;
        if (userRoleObj?.isDisabled === true) return [];

        // Check permissionOverrides & role disabled state before granting global site scope
        const hasAllScope = hasPermission(Permission.EMPLOYEES_VIEW_SCOPE_ALL) ||
                            hasPermission(Permission.SUBMISSIONS_VIEW_SCOPE_ALL) ||
                            hasPermission(Permission.MANAGE_SITES) ||
                            hasPermission('MANAGE_ALL_SITES' as Permission);
        if (hasAllScope) return undefined;

        return staffAssignedSiteIds;
    }, [user, isSuperAdmin, userRoleObj, hasPermission, staffAssignedSiteIds]);

    const isEmployeeSession = (user as any)?.type === UserType.EMPLOYEE;

    const scopedLeaveRequests = useMemo(() => {
        if (isEmployeeSession || isSuperAdmin || hasPermission(Permission.LEAVES_VIEW_SCOPE_ALL)) return leaveRequests;
        if (staffAssignedSiteIds.length === 0) return [];
        return leaveRequests.filter(r => staffAssignedSiteIds.includes(r.siteId || ''));
    }, [leaveRequests, staffAssignedSiteIds, isEmployeeSession, isSuperAdmin, hasPermission]);

    const scopedAccountUpdateRequests = useMemo(() => {
        if (isEmployeeSession || isSuperAdmin || hasPermission(Permission.ACCOUNT_UPDATES_VIEW_SCOPE_ALL)) return accountUpdateRequests;
        if (staffAssignedSiteIds.length === 0) return [];
        return accountUpdateRequests.filter(r => staffAssignedSiteIds.includes(r.siteId || ''));
    }, [accountUpdateRequests, staffAssignedSiteIds, isEmployeeSession, isSuperAdmin, hasPermission]);

    const scopedResignationRequests = useMemo(() => {
        if (isEmployeeSession || isSuperAdmin || hasPermission(Permission.RESIGNATIONS_VIEW_SCOPE_ALL)) return resignationRequests;
        if (staffAssignedSiteIds.length === 0) return [];
        return resignationRequests.filter(r => staffAssignedSiteIds.includes(r.siteId || ''));
    }, [resignationRequests, staffAssignedSiteIds, isEmployeeSession, isSuperAdmin, hasPermission]);

    const scopedDisciplinaryActions = useMemo(() => {
        if (isEmployeeSession || isSuperAdmin || hasPermission(Permission.DISCIPLINE_VIEW_SCOPE_ALL)) return disciplinaryActions;
        if (staffAssignedSiteIds.length === 0) return [];
        return disciplinaryActions.filter(r => staffAssignedSiteIds.includes(r.siteId || ''));
    }, [disciplinaryActions, staffAssignedSiteIds, isEmployeeSession, isSuperAdmin, hasPermission]);

    const scopedDrafts = useMemo(() => {
        if (isSuperAdmin || hasPermission(Permission.SUBMISSIONS_VIEW_SCOPE_ALL)) return drafts;
        if (staffAssignedSiteIds.length === 0) return [];
        
        const unitField = sections
            .flatMap(s => s.fields || [])
            .find(f => f && f.label && (f.label.toLowerCase().includes('unit') || f.label.toLowerCase().includes('facility')));
        const unitFieldId = unitField?.id;

        return drafts.filter(draft => {
            const data = draft.data || {};
            const searchData = data.data || data;
            const draftLocation = searchData.location || (unitFieldId ? searchData[unitFieldId] : undefined);
            if (!draftLocation) return false;
            
            const allowedSiteNames = sites.filter(s => staffAssignedSiteIds.includes(s.id)).map(s => s.name.toLowerCase());
            const draftLocStr = String(draftLocation).toLowerCase();
            return staffAssignedSiteIds.includes(draftLocation) || allowedSiteNames.some(name => draftLocStr.includes(name));
        });
    }, [drafts, staffAssignedSiteIds, isSuperAdmin, hasPermission, sections, sites]);

    const scopedSubmittedForms = useMemo(() => {
        if (isSuperAdmin || hasPermission(Permission.SUBMISSIONS_VIEW_SCOPE_ALL)) return submittedForms;
        if (staffAssignedSiteIds.length === 0) return [];
        
        const SITE_FIELD_ID = '52ae217b-2602-4337-a1cd-a1f9bd36a4b0';
        return submittedForms.filter(sub => {
            const val = String((sub as any).siteId || (sub as any).siteName || sub.data?.[SITE_FIELD_ID] || sub.data?.siteId || sub.data?.siteName || '');
            if (!val) return false;
            if (staffAssignedSiteIds.includes(val)) return true;
            const site = sites.find(s => s.name.toLowerCase() === val.toLowerCase() || s.id.toLowerCase() === val.toLowerCase());
            if (site && staffAssignedSiteIds.includes(site.id)) return true;
            return false;
        });
    }, [submittedForms, staffAssignedSiteIds, isSuperAdmin, hasPermission, sites]);

    const refreshGlobalStats = useCallback(async () => {
        if (!auth.currentUser) return;
        try {
            const { getGlobalStats, getDashboardAnalytics } = await import('../services/employeeService');
            if (!auth.currentUser) return;

            const userRoleObj = roles.find(r => r.id === (user as any)?.roleId);
            const isSuper = (user as any)?.roleId === 'role-super-admin' || user?.id === 'super-admin' || isSuperAdmin;
            const hasPermission = (p: Permission) => {
                if (isSuper) return true;
                if (userRoleObj?.isDisabled === true) return false;
                const overrides = (user as any)?.permissionOverrides;
                if (overrides && overrides[p] !== undefined) {
                    return Boolean(overrides[p]);
                }
                return Boolean(userRoleObj?.permissions?.includes(p));
            };
            const hasViewScopeAll = isSuper || 
                hasPermission(Permission.SUBMISSIONS_VIEW_SCOPE_ALL) ||
                hasPermission(Permission.EMPLOYEES_VIEW_SCOPE_ALL) ||
                hasPermission(Permission.MANAGE_SITES) ||
                Boolean((userRoleObj?.permissions as any)?.includes('MANAGE_ALL_SITES'));

            // For non-super-admins and site-restricted staff, filter stats by their assigned sites
            let siteNames: string[] | undefined;
            let unitFieldId: string | undefined;
            let effectiveSiteIds: string[] | undefined = allowedSiteIds;

            if (!hasViewScopeAll) {
                const allowedSites = sites.filter(s => (allowedSiteIds || []).includes(s.id));
                siteNames = allowedSites.map(s => s.name);
                const unitField = sections
                    .flatMap(s => s.fields || [])
                    .find(f => f && f.label && (f.label.toLowerCase().includes('unit') || f.label.toLowerCase().includes('facility')));
                unitFieldId = unitField?.id;
            } else {
                effectiveSiteIds = undefined;
            }

            const allowed = {
                submissions: hasPermission(Permission.SUBMISSIONS_VIEW),
                employees: hasPermission(Permission.EMPLOYEES_VIEW),
                leaves: hasPermission(Permission.LEAVES_VIEW),
                updates: hasPermission(Permission.ACCOUNT_UPDATES_VIEW),
                profiles: hasPermission(Permission.EMPLOYEES_VIEW),
                resignations: hasPermission(Permission.RESIGNATIONS_VIEW)
            };

            const newStats = await getGlobalStats(unitFieldId, siteNames, allowed, effectiveSiteIds);
            setStats(newStats);

            // Fetch Dashboard Analytics
            const analytics = await getDashboardAnalytics(sites, sections, leavePolicy, {
                employees: allowed.employees,
                leaves: allowed.leaves
            }, effectiveSiteIds);
            setDashboardAnalytics(analytics);
        } catch (error) {
            console.error('[DataContext] Error fetching stats:', error);
        }
    }, [user, roles, sites, sections, leavePolicy, allowedSiteIds]);

    // Refresh stats when allowedSiteIds or key metadata resolves
    const allowedSiteIdsKey = (allowedSiteIds || []).join(',');
    useEffect(() => {
        if (!authLoading && user && (user as any).type === 'Admin') {
            refreshGlobalStats();
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user?.id, allowedSiteIdsKey, sites.length, roles.length]);

    // 1. General & Structural Subscriptions (No roles dependency, runs on mount/login)
    useEffect(() => {
        const portalType = resolveEffectivePortalType();

        if (authLoading || !user || portalType === 'onboarding') {
            log.log('[DataContext] Not authenticated, loading, or in Onboarding mode. Skipping general subscriptions.');
            // Clear data if logged out or in onboarding mode
            if (!user || portalType === 'onboarding') {
                setSubmittedForms([]);
                setEmployees([]);
                setLeaveRequests([]);
                setAccountUpdateRequests([]);
                setResignationRequests([]);
                setDisciplinaryActions([]);
                setLeaveBalances([]);
                setNotifications([]);
                setDrafts([]);
                setIsRolesLoaded(true);
                setIsStaffLoaded(true);
            }
            return;
        }

        log.log('[DataContext] Setting up general Firestore subscriptions for user:', user.id);

        let unsubDrafts = () => { };
        let unsubResignations = () => { };
        let unsubEmployees = () => { };
        let unsubFallbackEmp = () => { };
        let unsubSubmissions = () => { };
        let unsubLeaves = () => { };
        let unsubAccountUpdates = () => { };
        let unsubDisciplinary = () => { };

        if ((user as any).type === 'Admin') {
            log.log('[DataContext] User is Admin (drafts & resignations loaded on-demand via ensureModuleSubscribed)');
        } else if ((user as any).type === 'Employee') {
            log.log('[DataContext] User is Employee, loading canonical personal record (COST-03 lazy tabs)...');
            const employeeId = (user as any).employeeId;
            const portalId = (user as any).portalId;
            const firebaseUid = auth.currentUser?.uid;
            const lookupKey = portalId && portalId !== employeeId ? portalId : (firebaseUid || user.id);

            let hasSubFallback = false;
            unsubEmployees = subscribeToEmployeeByUid(
                lookupKey,
                (emp) => {
                    if (emp) {
                        log.log('[DataContext] Received personal employee record');
                        setEmployees([emp]);
                    } else if (!hasSubFallback) {
                        hasSubFallback = true;
                        unsubSubmissions = subscribeToSubmissionsByUid(user.id, (subs) => {
                            if (subs.length > 0) {
                                log.log(`[DataContext] Received personal submission: ${subs[0].id}`);
                                setSubmittedForms(subs.map((d: any) => ({
                                    ...d,
                                    data: d.formData || d.data,
                                    submissionDate: typeof d.timestamp === 'object' ? new Date().toISOString() : d.timestamp,
                                } as any)));
                            }
                        });
                    }
                },
                portalId
            );
        }

        // --- Role Subscriptions (Restricted to authenticated users) ---
        let unsubRoles = () => { };

        if ((user as any).type === 'Admin') {
            log.log('[DataContext] Admin/Staff user verified, subscribing to roles data...');
            // Roles (Subscribed to only for Admin/Staff to prevent employee RBAC exposure - UDF-AUD-253)
            unsubRoles = subscribeToRoles((r) => {
                log.log(`[DataContext] Received ${r.length} roles`);
                setRoles(r);
                setIsRolesLoaded(true);
            });
        } else {
            setRoles([]);
            setIsRolesLoaded(true);
        }

        return () => {
            log.log('[DataContext] Cleaning up general subscriptions...');
            unsubDrafts();
            unsubResignations();
            unsubEmployees();
            unsubFallbackEmp();
            unsubSubmissions();
            unsubLeaves();
            unsubAccountUpdates();
            unsubDisciplinary();
            unsubRoles();
        };
    }, [user, authLoading]);

    // 1b. Public Metadata Loads (Sites, Form Sections, Portal Config — COST-02 cached 15m, skipped on marketing pages)
    // Loaded on-demand via getDoc/localStorage cache only on portals/forms that actually consume them.
    const appTarget = (import.meta as any).env?.VITE_APP_TARGET;
    const needsPublicStructuralData =
        Boolean(user) ||
        appTarget === 'admin' ||
        appTarget === 'employee' ||
        /^\/(join|apply|correct-details|claim-profile|setup-account|careers|vacancies|login|admin|employee)/i.test(location.pathname);

    useEffect(() => {
        if (!needsPublicStructuralData) {
            setIsSitesLoaded(true);
            return;
        }
        log.log('[DataContext] Loading cached public structural data (sites, sections, portalConfig)...');
        const unsubSites = subscribeToSites((s) => {
            log.log(`[DataContext] Loaded ${s.length} sites`);
            setSites(s);
            setIsSitesLoaded(true);
        });

        const unsubSections = subscribeToFormSections((sec) => {
            log.log(`[DataContext] Loaded ${sec.length} form sections`);
            setSections(sec);
        });

        const unsubPortalConfig = subscribeToPortalConfig((cfg) => {
            log.log(`[DataContext] Loaded portal config`);
            setPortalConfig(cfg);
        });

        return () => {
            unsubSites();
            unsubSections();
            unsubPortalConfig();
        };
    }, [needsPublicStructuralData]);

    // 1c. Authenticated Internal Settings Subscriptions (Leave Policy, Workflows, Editable Fields)
    // Protected by Firestore rules (allow read: if isAuthenticated()); subscribed only when a user is signed in
    // to prevent unauthenticated 'permission-denied' console errors on login and landing pages.
    useEffect(() => {
        if (authLoading || !user) {
            setLeavePolicy(null);
            setWorkflowConfigs([]);
            setEditableFieldIds([]);
            return;
        }

        log.log('[DataContext] User authenticated, subscribing to internal settings (leave policy, workflows, editable fields)...');
        const unsubLeavePolicy = subscribeToLeavePolicy((pol) => {
            log.log(`[DataContext] Received leave policy`);
            setLeavePolicy(pol);
        });

        const unsubWorkflows = subscribeToWorkflows((w) => {
            log.log(`[DataContext] Received ${w.length} workflows`);
            setWorkflowConfigs(w);
        });

        const unsubEditableFields = subscribeToEditableFields((ids) => {
            log.log(`[DataContext] Received ${ids.length} editable field IDs`);
            setEditableFieldIds(ids);
        });

        return () => {
            log.log('[DataContext] Cleaning up authenticated settings subscriptions...');
            unsubLeavePolicy();
            unsubWorkflows();
            unsubEditableFields();
        };
    }, [user, authLoading]);

    // 2. Permission-Guarded Admin Subscriptions (Depends on roles, refreshes when roles load)
    useEffect(() => {
        const portalType = resolveEffectivePortalType();
        if (authLoading || !user || portalType === 'onboarding') return;

        let unsubLeaves = () => { };
        let unsubAccountUpdates = () => { };
        let unsubDisciplinary = () => { };
        let unsubStaff = () => { };

        if ((user as any).type === 'Admin') {
            // Refresh stats on mount or when roles/permissions change
            refreshGlobalStats();

            const userRoleObj = roles.find(r => r.id === (user as any)?.roleId);
            const isSuperAdmin = (user as any)?.roleId === 'role-super-admin' || user?.id === 'super-admin';
            const hasPermission = (p: Permission) => {
                if (isSuperAdmin) return true;
                if (userRoleObj?.isDisabled === true) return false;
                const overrides = (user as any)?.permissionOverrides;
                if (overrides && overrides[p] !== undefined) {
                    return Boolean(overrides[p]);
                }
                return Boolean(userRoleObj?.permissions?.includes(p));
            };

            // Leaves, Account Updates, & Disciplinary are loaded on-demand via ensureModuleSubscribed when tab activates
            // Staff Users - always subscribe for admins so that site supervisors and workflow progression can resolve skips correctly
            unsubStaff = subscribeToStaffUsers((users) => {
                log.log(`[DataContext] Received ${users.length} staff users`);
                setStaffUsers(users);
                setIsStaffLoaded(true);
            });
        } else {
            setIsStaffLoaded(true);
        }

        return () => {
            log.log('[DataContext] Cleaning up guarded subscriptions...');
            unsubLeaves();
            unsubAccountUpdates();
            unsubDisciplinary();
            unsubStaff();
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user, authLoading, roles]);
    // NOTE: refreshGlobalStats is intentionally EXCLUDED from deps.
    // It is a useCallback that captures allowedSiteIds/sites/sections which get new array
    // references on EVERY Firestore snapshot. Including it causes 50+ re-renders/sec (infinite loop).
    // It is called correctly on mount and when roles/user actually change.

    const value: DataContextType = {
        submittedForms: scopedSubmittedForms,
        leaveRequests: scopedLeaveRequests,
        accountUpdateRequests: scopedAccountUpdateRequests,
        resignationRequests: scopedResignationRequests,
        disciplinaryActions: scopedDisciplinaryActions,
        leaveBalances,
        employees,
        notifications,
        drafts: scopedDrafts,
        setSubmittedForms,
        setLeaveRequests,
        setAccountUpdateRequests,
        setResignationRequests,
        setDisciplinaryActions,
        setLeaveBalances,
        setEmployees,
        setNotifications,
        roles,
        staffUsers,
        workflowConfigs,
        sites,
        sections,
        editableFieldIds,
        leavePolicy,
        portalConfig,
        allowedSiteIds,
        staffAssignedSiteIds,
        isRolesLoaded,
        isSitesLoaded,
        isStaffLoaded,
        setRoles,
        setStaffUsers,
        setWorkflowConfigs,
        setSites,
        setSections,
        setEditableFieldIds,
        setLeavePolicy,
        setPortalConfig,
        stats,
        dashboardAnalytics,
        refreshGlobalStats,
        ensureModuleSubscribed
    };

    return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
};

export const useData = () => {
    const context = useContext(DataContext);
    if (context === undefined) {
        throw new Error('useData must be used within a DataProvider');
    }
    return context;
};




