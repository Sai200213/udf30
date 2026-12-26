import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Site, Vacancy, Role, Permission } from '../types';
import { useData } from '../src/contexts/DataContext';
import { getVacancies, getOpenVacancies, createVacancy, updateVacancy, deleteVacancy } from '../src/services/vacancyService';
import { defaultFormSections } from '../src/constants/defaults';
import { MapPin, Phone, ExternalLink, Plus, Edit2, Trash2, X, Briefcase, Building, Search, Info } from 'lucide-react';
import { AppView } from '../App';

interface AdminVacancyManagerProps {
    userRole?: Role;
    isSuperAdmin?: boolean;
    navigateTo?: (view: AppView) => void;
}

type VacancyTab = 'active' | 'all_sites';
type SiteStatusFilter = 'Active' | 'Inactive' | 'All';

const AdminVacancyManager: React.FC<AdminVacancyManagerProps> = ({ userRole, isSuperAdmin = false }) => {
    const { sites, allowedSiteIds, user, sections, portalConfig, staffUsers } = useData();

    // P7-8-M1: Fall back to active assigned staff phone number when site.contactNumber is empty (kept private inside admin & copied onto public vacancies on save)
    const getEffectiveContact = useCallback((site?: Site): { phone: string; fromStaffName?: string } => {
        if (!site) return { phone: '' };
        const explicit = (site.contactNumber || '').trim();
        if (explicit) return { phone: explicit };
        const activeStaff = (staffUsers || []).filter(s => !s.isDisabled && (s.phoneNumber || '').trim());
        if (site.supervisorId) {
            const direct = activeStaff.find(s => s.id === site.supervisorId);
            if (direct) return { phone: direct.phoneNumber!.trim(), fromStaffName: direct.name };
        }
        if (site.supervisorIds?.length) {
            for (const id of site.supervisorIds) {
                const sup = activeStaff.find(u => u.id === id);
                if (sup) return { phone: sup.phoneNumber!.trim(), fromStaffName: sup.name };
            }
        }
        const byManaged = activeStaff.find(s => s.sitesManaged?.includes(site.id));
        if (byManaged) return { phone: byManaged.phoneNumber!.trim(), fromStaffName: byManaged.name };
        return { phone: '' };
    }, [staffUsers]);
    const [activeTab, setActiveTab] = useState<VacancyTab>('active');
    const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null);
    const [siteVacancies, setSiteVacancies] = useState<Vacancy[]>([]);
    const [openVacancies, setOpenVacancies] = useState<Vacancy[]>([]);
    const [loadingSummary, setLoadingSummary] = useState(true);
    const [summaryError, setSummaryError] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [siteStatusFilter, setSiteStatusFilter] = useState<SiteStatusFilter>('Active');

    // Granular Permissions
    const hasPermission = (p: Permission) => {
        if (isSuperAdmin) return true;
        if (userRole?.isDisabled) return false;
        const userOverrides = (user as any)?.permissionOverrides;
        if (userOverrides && userOverrides[p] !== undefined) {
            return !!userOverrides[p];
        }
        return userRole?.permissions?.includes(p) || false;
    };

    const canPostVacancy = isSuperAdmin || hasPermission(Permission.VACANCIES_POST) || hasPermission(Permission.VACANCIES_MANAGE);
    const canManageVacancies = isSuperAdmin || hasPermission(Permission.VACANCIES_MANAGE);

    // Filter sites based on permissions
    const visibleSites = useMemo(() => {
        if (!allowedSiteIds) return sites;
        return sites.filter(s => allowedSiteIds.includes(s.id));
    }, [sites, allowedSiteIds]);

    const visibleSiteIdsSet = useMemo(() => new Set(visibleSites.map(s => s.id)), [visibleSites]);
    const activePostableSites = useMemo(
        () => visibleSites.filter(s => s.status === 'Active'),
        [visibleSites]
    );

    // Vacancy Edit/Create State
    const [isVacancyModalOpen, setIsVacancyModalOpen] = useState(false);
    const [editingVacancy, setEditingVacancy] = useState<Vacancy | null>(null);
    const [modalSiteId, setModalSiteId] = useState<string>('');
    const [vacancyForm, setVacancyForm] = useState<Partial<Vacancy>>({
        title: '', department: '', count: 1, description: '',
        salaryRange: '', type: 'Full-time', status: 'Open',
        postedDate: new Date().toISOString().split('T')[0]
    });

    const [loading, setLoading] = useState(false);
    const [deletingVacancyId, setDeletingVacancyId] = useState<string | null>(null);
    const [isSavingVacancy, setIsSavingVacancy] = useState(false);

    // Compute designation options for whichever site the modal targets
    const targetSiteIdForModal = modalSiteId || selectedSiteId || '';
    const designationOptions = useMemo(() => {
        const sourceSections = sections.length > 0 ? sections : defaultFormSections;
        const jobSection = sourceSections.find(s => s.name === 'Job Details');
        const designationField = jobSection?.fields.find(f => {
            const lbl = f.label.trim().toLowerCase();
            return lbl === 'post of apply' || lbl === 'designation' || lbl === 'role' || lbl === 'job title';
        });

        const allOptions = portalConfig?.designations && portalConfig.designations.length > 0
            ? portalConfig.designations
            : (designationField?.options || []);

        const targetSite = sites.find(s => s.id === targetSiteIdForModal);
        if (targetSite?.allowedDesignations && targetSite.allowedDesignations.length > 0) {
            return allOptions.filter(opt => targetSite.allowedDesignations?.includes(opt));
        }
        if (targetSite && designationField?.optionsMap) {
            const mapped = designationField.optionsMap[targetSite.id] || designationField.optionsMap[targetSite.name];
            if (mapped && mapped.length > 0) return mapped;
        }
        return allOptions;
    }, [sections, targetSiteIdForModal, sites, portalConfig]);

    // Ensure an edited vacancy's existing title remains selectable even if removed from library
    const modalTitleOptions = useMemo(() => {
        const currentTitle = String(editingVacancy?.title || '').trim();
        if (currentTitle && !designationOptions.includes(currentTitle)) {
            return [currentTitle, ...designationOptions];
        }
        return designationOptions;
    }, [designationOptions, editingVacancy]);

    const openSummaryReqIdRef = useRef(0);
    const siteVacanciesReqIdRef = useRef(0);

    const loadOpenSummary = useCallback(async () => {
        // M-43: Ignore stale responses on rapid reload/site switches
        const reqId = ++openSummaryReqIdRef.current;
        setLoadingSummary(true);
        setSummaryError(null);
        try {
            const openList = await getOpenVacancies();
            if (reqId !== openSummaryReqIdRef.current) return;
            setOpenVacancies(openList);
        } catch (err) {
            if (reqId !== openSummaryReqIdRef.current) return;
            console.error('Failed to load open vacancies summary:', err);
            setSummaryError('Could not load open vacancy counts. Please try again.');
        } finally {
            if (reqId === openSummaryReqIdRef.current) setLoadingSummary(false);
        }
    }, []);

    useEffect(() => {
        loadOpenSummary();
    }, [loadOpenSummary]);

    // Map siteId -> open vacancies (scoped to visibleSites)
    const openBySiteId = useMemo(() => {
        const map = new Map<string, Vacancy[]>();
        for (const vac of openVacancies) {
            if (!vac.siteId || !visibleSiteIdsSet.has(vac.siteId)) continue;
            const list = map.get(vac.siteId) || [];
            list.push(vac);
            map.set(vac.siteId, list);
        }
        return map;
    }, [openVacancies, visibleSiteIdsSet]);

    // Tab 1: Sites that currently have at least one open vacancy
    const sitesWithOpenVacancies = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return visibleSites
            .filter(s => (openBySiteId.get(s.id)?.length || 0) > 0)
            .filter(s => {
                if (!q) return true;
                const vacs = openBySiteId.get(s.id) || [];
                return (
                    (s.name || '').toLowerCase().includes(q) ||
                    (s.location || '').toLowerCase().includes(q) ||
                    vacs.some(v => (v.title || '').toLowerCase().includes(q))
                );
            })
            .sort((a, b) => {
                const countA = (openBySiteId.get(a.id) || []).reduce((sum, v) => sum + (Number(v.count) || 0), 0);
                const countB = (openBySiteId.get(b.id) || []).reduce((sum, v) => sum + (Number(v.count) || 0), 0);
                return countB - countA || (a.name || '').localeCompare(b.name || '');
            });
    }, [visibleSites, openBySiteId, searchQuery]);

    // Tab 2: Compact list of all visible sites (sorted with open vacancies first)
    const filteredAllSites = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return visibleSites
            .filter(s => {
                if (!isSuperAdmin && s.status !== 'Active') return false;
                if (siteStatusFilter !== 'All' && s.status !== siteStatusFilter) return false;
                if (!q) return true;
                return (
                    (s.name || '').toLowerCase().includes(q) ||
                    (s.location || '').toLowerCase().includes(q) ||
                    (s.address || '').toLowerCase().includes(q)
                );
            })
            .sort((a, b) => {
                const openA = (openBySiteId.get(a.id)?.length || 0) > 0 ? 1 : 0;
                const openB = (openBySiteId.get(b.id)?.length || 0) > 0 ? 1 : 0;
                return openB - openA || (a.name || '').localeCompare(b.name || '');
            });
    }, [visibleSites, isSuperAdmin, siteStatusFilter, searchQuery, openBySiteId]);

    const totalOpenSitesCount = useMemo(
        () => visibleSites.filter(s => (openBySiteId.get(s.id)?.length || 0) > 0).length,
        [visibleSites, openBySiteId]
    );

    const loadVacancies = useCallback(async (siteId: string) => {
        const reqId = ++siteVacanciesReqIdRef.current;
        setLoading(true);
        try {
            const data = await getVacancies(siteId);
            if (reqId !== siteVacanciesReqIdRef.current) return;
            setSiteVacancies(data);
        } catch (error) {
            if (reqId !== siteVacanciesReqIdRef.current) return;
            console.error(error);
        } finally {
            if (reqId === siteVacanciesReqIdRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!selectedSiteId) return;
        loadVacancies(selectedSiteId);
    }, [selectedSiteId, loadVacancies]);

    const openCreateModal = (preselectedSiteId?: string) => {
        const fallbackSite = preselectedSiteId || activePostableSites[0]?.id || '';
        setEditingVacancy(null);
        setModalSiteId(fallbackSite);
        setVacancyForm({
            title: '',
            department: '',
            count: 1,
            description: '',
            salaryRange: '',
            type: 'Full-time',
            status: 'Open',
            postedDate: new Date().toISOString().split('T')[0]
        });
        setIsVacancyModalOpen(true);
    };

    const openEditModal = (vacancy: Vacancy) => {
        setEditingVacancy(vacancy);
        setModalSiteId(vacancy.siteId || selectedSiteId || '');
        setVacancyForm(vacancy);
        setIsVacancyModalOpen(true);
    };

    const handleSaveVacancy = async () => {
        if (isSavingVacancy) return;
        const targetSiteId = modalSiteId || selectedSiteId;
        if (!targetSiteId) {
            alert('Please select a site for this vacancy.');
            return;
        }
        if (!canPostVacancy) {
            alert('You do not have permission to post or edit vacancies.');
            return;
        }
        // H-27: Validate target site strictly against visibleSites (user's allowed branch scope)
        const site = visibleSites.find(s => s.id === targetSiteId);
        if (!site) {
            alert('You are not authorized to manage vacancies for this site.');
            return;
        }

        if (!vacancyForm.title || !vacancyForm.title.trim()) {
            alert('Please select a job title or designation.');
            return;
        }
        const parsedCount = Number(vacancyForm.count);
        if (!Number.isInteger(parsedCount) || parsedCount < 1) {
            alert('Please enter a whole number of at least 1 opening.');
            return;
        }

        setIsSavingVacancy(true);
        try {
            const { id: _dropId, ...restVacancyForm } = vacancyForm as any;
            const payload = {
                ...restVacancyForm,
                title: vacancyForm.title.trim(),
                count: parsedCount,
                createdAt: (editingVacancy as any)?.createdAt || new Date().toISOString(),
                siteId: targetSiteId,
                siteName: site.name,
                // Inherit authoritative contact & location info managed in Site Management
                location: site.address || site.location || '',
                googleMapsLink: site.googleMapsLink || '',
                contactNumber: getEffectiveContact(site).phone || ''
            } as any;

            const adminUid = (user as any)?.uid || user?.id || 'admin';
            const adminName = (user as any)?.displayName || user?.name || user?.email || 'Admin';

            if (editingVacancy) {
                await updateVacancy(editingVacancy.id, payload, adminUid, adminName);
            } else {
                await createVacancy(payload, adminUid, adminName);
            }
            setIsVacancyModalOpen(false);
            if (selectedSiteId === targetSiteId) {
                await loadVacancies(selectedSiteId);
            }
            await loadOpenSummary();
        } catch (error) {
            console.error(error);
            alert('Failed to save vacancy.');
        } finally {
            setIsSavingVacancy(false);
        }
    };

    const handleDeleteVacancy = async (id: string) => {
        if (deletingVacancyId) return;
        if (!canManageVacancies) {
            alert('You do not have permission to delete vacancies.');
            return;
        }
        const vacToDelete = siteVacancies.find(v => v.id === id);
        if (!vacToDelete) return;
        if (confirm(`Are you sure you want to delete vacancy "${vacToDelete.title}"?`)) {
            setDeletingVacancyId(id);
            try {
                const { moveToRecycleBin, rollbackRecycleBinArchive } = await import('../src/services/recycleBinService');
                const { showUndoToast } = await import('../src/utils/undoToast');
                const adminUid = (user as any)?.uid || user?.id || 'admin';
                const adminName = (user as any)?.displayName || user?.name || user?.email || 'Admin';
                const binId = await moveToRecycleBin({
                    itemType: 'VACANCY',
                    name: `${vacToDelete.title} (${vacToDelete.siteName || 'Site'})`,
                    originalId: vacToDelete.id,
                    originalCollection: 'vacancies',
                    data: vacToDelete,
                    deletedByUid: adminUid,
                    deletedByName: adminName,
                    metadata: { siteId: vacToDelete.siteId, siteName: vacToDelete.siteName }
                });
                try {
                    await deleteVacancy(id, adminUid, adminName);
                } catch (delErr) {
                    // H-26 & F-03: Roll back via server callable matching archive permissions
                    try {
                        await rollbackRecycleBinArchive(binId);
                    } catch {}
                    throw delErr;
                }
                setSiteVacancies(prev => prev.filter(v => v.id !== id));
                await loadOpenSummary();
                if (selectedSiteId) await loadVacancies(selectedSiteId);
                showUndoToast({
                    message: `Vacancy "${vacToDelete.title}" moved to Recycle Bin`,
                    recycleBinId: binId,
                    onUndo: () => {
                        if (selectedSiteId) loadVacancies(selectedSiteId);
                        loadOpenSummary();
                    }
                });
            } catch (err: any) {
                console.error('Failed to delete vacancy:', err);
                alert('Failed to delete vacancy: ' + (err.message || 'Unknown error'));
            } finally {
                setDeletingVacancyId(null);
            }
        }
    };

    const renderVacancyModal = () => {
        if (!isVacancyModalOpen) return null;
        const chosenSite = sites.find(s => s.id === (modalSiteId || selectedSiteId));
        return (
            <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
                    <div className="flex justify-between items-center p-6 border-b">
                        <h3 className="text-lg font-bold text-gray-900">
                            {editingVacancy ? 'Edit Vacancy' : 'Post New Vacancy'}
                        </h3>
                        <button
                            disabled={isSavingVacancy}
                            onClick={() => setIsVacancyModalOpen(false)}
                            className="p-1 rounded hover:bg-gray-100 disabled:opacity-40"
                            aria-label="Close"
                        >
                            <X size={20} />
                        </button>
                    </div>
                    <div className="p-6 space-y-4">
                        {/* Site Selector when creating from header (locked inside a site detail view or edit) */}
                        {!selectedSiteId && !editingVacancy && (
                            <div>
                                <label className="block text-sm font-medium mb-1">Deployment Site</label>
                                <select
                                    className="w-full p-2 border rounded-lg bg-white"
                                    value={modalSiteId}
                                    onChange={e => {
                                        setModalSiteId(e.target.value);
                                        setVacancyForm(prev => ({ ...prev, title: '' }));
                                    }}
                                >
                                    <option value="">Select Site</option>
                                    {activePostableSites.map(s => (
                                        <option key={s.id} value={s.id}>{s.name} — {s.location}</option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {chosenSite && (
                            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
                                <span className="font-semibold text-slate-800">{chosenSite.name}</span>
                                <span className="flex items-center gap-1">
                                    <Phone size={12} /> {(() => { const c = getEffectiveContact(chosenSite); return c.phone ? (c.fromStaffName ? `${c.phone} (from ${c.fromStaffName})` : c.phone) : 'No contact set in Site Management'; })()}
                                </span>
                                <span className="flex items-center gap-1">
                                    <MapPin size={12} /> {chosenSite.googleMapsLink ? 'Map link linked' : 'No map link set'}
                                </span>
                            </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-sm font-medium mb-1">Job Title / Designation</label>
                                <select
                                    className="w-full p-2 border rounded-lg bg-white"
                                    value={vacancyForm.title || ''}
                                    onChange={e => setVacancyForm({ ...vacancyForm, title: e.target.value })}
                                >
                                    <option value="">Select Designation</option>
                                    {modalTitleOptions.map(opt => (
                                        <option key={opt} value={opt}>{opt}</option>
                                    ))}
                                </select>
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-1">Department</label>
                                <input
                                    className="w-full p-2 border rounded-lg"
                                    value={vacancyForm.department || ''}
                                    onChange={e => setVacancyForm({ ...vacancyForm, department: e.target.value })}
                                    placeholder="e.g. Security"
                                />
                            </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                            <div>
                                <label className="block text-sm font-medium mb-1">Openings</label>
                                <input
                                    type="number"
                                    min={1}
                                    step={1}
                                    className="w-full p-2 border rounded-lg"
                                    value={vacancyForm.count || ''}
                                    onChange={e => setVacancyForm({
                                        ...vacancyForm,
                                        count: e.target.value === '' ? 0 : parseInt(e.target.value, 10) || 0
                                    })}
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-1">Salary Range</label>
                                <input
                                    className="w-full p-2 border rounded-lg"
                                    value={vacancyForm.salaryRange || ''}
                                    onChange={e => setVacancyForm({ ...vacancyForm, salaryRange: e.target.value })}
                                    placeholder="e.g. 15,000 - 18,000"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-medium mb-1">Job Type</label>
                                <select
                                    className="w-full p-2 border rounded-lg bg-white"
                                    value={vacancyForm.type || 'Full-time'}
                                    onChange={e => setVacancyForm({ ...vacancyForm, type: e.target.value as any })}
                                >
                                    <option>Full-time</option>
                                    <option>Part-time</option>
                                    <option>Contract</option>
                                </select>
                            </div>
                        </div>

                        <div>
                            <label className="block text-sm font-medium mb-1">Job Description</label>
                            <textarea
                                className="w-full p-2 border rounded-lg h-24"
                                value={vacancyForm.description || ''}
                                onChange={e => setVacancyForm({ ...vacancyForm, description: e.target.value })}
                            />
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-sm font-medium mb-1">Status</label>
                                <select
                                    className="w-full p-2 border rounded-lg bg-white"
                                    value={vacancyForm.status || 'Open'}
                                    onChange={e => setVacancyForm({ ...vacancyForm, status: e.target.value as any })}
                                >
                                    <option>Open</option>
                                    <option>Closed</option>
                                </select>
                            </div>
                        </div>

                        <div className="flex justify-end pt-4 border-t">
                            <button
                                disabled={isSavingVacancy}
                                onClick={() => setIsVacancyModalOpen(false)}
                                className="px-4 py-2 text-gray-600 mr-2 rounded-lg hover:bg-gray-100 disabled:opacity-40"
                            >
                                Cancel
                            </button>
                            <button
                                disabled={isSavingVacancy}
                                onClick={handleSaveVacancy}
                                className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-medium disabled:opacity-50"
                            >
                                {isSavingVacancy ? 'Saving...' : 'Save Vacancy'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        );
    };

    // Overview Screen (2 sub-tabs: Active Vacancies + All Sites)
    if (!selectedSiteId) {
        return (
            <div className="p-4 sm:p-6">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
                    <div>
                        <h2 className="text-2xl font-bold text-gray-800">Vacancies & Hiring</h2>
                        <p className="text-sm text-gray-500 mt-1">
                            View sites with active job openings or browse all sites to post vacancies.
                        </p>
                    </div>
                    {canPostVacancy && activePostableSites.length > 0 && (
                        <button
                            onClick={() => openCreateModal()}
                            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-green-600 hover:bg-green-700 text-white rounded-lg text-sm font-semibold transition-colors shadow-sm"
                        >
                            <Plus size={18} /> Post Vacancy
                        </button>
                    )}
                </div>

                {/* Sub-tabs + Search bar */}
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 mb-6">
                    <div className="inline-flex bg-gray-100 p-1 rounded-xl w-fit">
                        <button
                            onClick={() => setActiveTab('active')}
                            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-2 ${
                                activeTab === 'active'
                                    ? 'bg-white text-blue-600 shadow-sm'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            <Briefcase size={15} />
                            Active Vacancies
                            <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${
                                activeTab === 'active' ? 'bg-blue-50 text-blue-700' : 'bg-gray-200 text-gray-600'
                            }`}>
                                {loadingSummary ? '...' : totalOpenSitesCount}
                            </span>
                        </button>
                        <button
                            onClick={() => setActiveTab('all_sites')}
                            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-2 ${
                                activeTab === 'all_sites'
                                    ? 'bg-white text-blue-600 shadow-sm'
                                    : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            <Building size={15} />
                            All Sites
                            <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${
                                activeTab === 'all_sites' ? 'bg-blue-50 text-blue-700' : 'bg-gray-200 text-gray-600'
                            }`}>
                                {visibleSites.filter(s => isSuperAdmin || s.status === 'Active').length}
                            </span>
                        </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        {activeTab === 'all_sites' && isSuperAdmin && (
                            <div className="inline-flex bg-white border border-gray-200 rounded-lg p-0.5 text-xs font-semibold">
                                {(['Active', 'Inactive', 'All'] as SiteStatusFilter[]).map(status => (
                                    <button
                                        key={status}
                                        onClick={() => setSiteStatusFilter(status)}
                                        className={`px-3 py-1.5 rounded-md transition-colors ${
                                            siteStatusFilter === status
                                                ? 'bg-blue-600 text-white'
                                                : 'text-gray-600 hover:bg-gray-50'
                                        }`}
                                    >
                                        {status}
                                    </button>
                                ))}
                            </div>
                        )}
                        <div className="relative flex-1 sm:flex-none sm:w-64">
                            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                            <input
                                type="text"
                                value={searchQuery}
                                onChange={e => setSearchQuery(e.target.value)}
                                placeholder={activeTab === 'active' ? 'Search site or job title...' : 'Search site or location...'}
                                className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                        </div>
                    </div>
                </div>

                {summaryError && (
                    <div className="mb-4 p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm flex items-center justify-between gap-2">
                        <span>{summaryError}</span>
                        <button onClick={loadOpenSummary} className="font-bold underline text-xs">Retry</button>
                    </div>
                )}

                {visibleSites.length === 0 ? (
                    <div className="bg-white rounded-2xl border border-dashed border-gray-300 p-12 text-center max-w-xl mx-auto my-8">
                        <div className="w-16 h-16 bg-blue-50 text-blue-600 rounded-full flex items-center justify-center mx-auto mb-4">
                            <Building size={32} />
                        </div>
                        <h3 className="text-lg font-bold text-gray-900 mb-2">No Assigned Operational Sites</h3>
                        <p className="text-sm text-gray-600 leading-relaxed">
                            Job openings are organized by site. Once sites are configured and assigned in Site Management, they will appear here.
                        </p>
                    </div>
                ) : activeTab === 'active' ? (
                    loadingSummary ? (
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                            {[1, 2, 3].map(i => (
                                <div key={i} className="h-36 bg-white border border-gray-200 rounded-xl animate-pulse" />
                            ))}
                        </div>
                    ) : sitesWithOpenVacancies.length === 0 ? (
                        <div className="bg-white rounded-2xl border border-dashed border-gray-300 p-12 text-center max-w-xl mx-auto my-6">
                            <div className="w-14 h-14 bg-gray-100 text-gray-400 rounded-full flex items-center justify-center mx-auto mb-3">
                                <Briefcase size={28} />
                            </div>
                            <h3 className="text-base font-bold text-gray-900 mb-1">
                                {searchQuery.trim() ? 'No matching active vacancies' : 'No Active Vacancies Right Now'}
                            </h3>
                            <p className="text-sm text-gray-500 mb-5">
                                {searchQuery.trim()
                                    ? 'Try a different site name or job title.'
                                    : 'Only sites with open job postings appear here. Open "All Sites" or post a new vacancy below.'}
                            </p>
                            {canPostVacancy && !searchQuery.trim() && activePostableSites.length > 0 && (
                                <button
                                    onClick={() => openCreateModal()}
                                    className="inline-flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold px-4 py-2 rounded-lg text-sm"
                                >
                                    <Plus size={16} /> Post First Vacancy
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                            {sitesWithOpenVacancies.map(site => {
                                const openList = openBySiteId.get(site.id) || [];
                                const totalOpenings = openList.reduce((sum, v) => sum + (Number(v.count) || 0), 0);
                                return (
                                    <div
                                        key={site.id}
                                        onClick={() => setSelectedSiteId(site.id)}
                                        className="bg-white p-5 rounded-xl shadow-sm border border-gray-200 cursor-pointer hover:border-blue-500 hover:shadow-md transition-all flex flex-col justify-between"
                                    >
                                        <div>
                                            <div className="flex items-start justify-between gap-2 mb-1.5">
                                                <h3 className="text-base font-bold text-gray-900 leading-snug">{site.name}</h3>
                                                <span className="shrink-0 px-2.5 py-0.5 rounded-full text-xs font-bold bg-green-100 text-green-800">
                                                    {totalOpenings} Open
                                                </span>
                                            </div>
                                            <div className="text-xs text-gray-500 flex items-center mb-3">
                                                <MapPin size={13} className="mr-1 shrink-0" /> {site.location}
                                            </div>
                                            <div className="flex flex-wrap gap-1.5 mb-3">
                                                {openList.slice(0, 3).map(v => (
                                                    <span
                                                        key={v.id}
                                                        className="text-[11px] font-medium bg-blue-50 text-blue-700 px-2 py-0.5 rounded-md"
                                                    >
                                                        {v.title} ({v.count})
                                                    </span>
                                                ))}
                                                {openList.length > 3 && (
                                                    <span className="text-[11px] font-medium text-gray-500 px-1 py-0.5">
                                                        +{openList.length - 3} more
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                        <div className="pt-3 border-t border-gray-100 flex items-center justify-between text-xs">
                                            <span className="text-gray-500 font-medium">
                                                {openList.length} active role{openList.length === 1 ? '' : 's'}
                                            </span>
                                            <span className="text-blue-600 font-semibold flex items-center gap-1">
                                                {canPostVacancy ? 'Manage' : 'View'} <ExternalLink size={13} />
                                            </span>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )
                ) : (
                    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                        {/* Mobile Card List (M-52) */}
                        <div className="block md:hidden divide-y divide-gray-100">
                            {filteredAllSites.length === 0 ? (
                                <div className="px-6 py-10 text-center text-gray-400 text-sm">No sites match your filter.</div>
                            ) : (
                                filteredAllSites.map(site => {
                                    const openList = openBySiteId.get(site.id) || [];
                                    const totalOpenings = openList.reduce((sum, v) => sum + (Number(v.count) || 0), 0);
                                    return (
                                        <div key={site.id} onClick={() => setSelectedSiteId(site.id)} className="p-4 space-y-2 text-xs cursor-pointer active:bg-blue-50/40">
                                            <div className="flex items-start justify-between gap-2">
                                                <div className="min-w-0">
                                                    <div className="text-sm font-semibold text-gray-900 break-words">{site.name}</div>
                                                    <div className="text-gray-600">{site.location}</div>
                                                </div>
                                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${site.status === 'Active' ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
                                                    {site.status}
                                                </span>
                                            </div>
                                            <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-gray-100">
                                                <span className="text-gray-500">{getEffectiveContact(site).phone || '—'} {site.googleMapsLink ? '• Map linked' : ''}</span>
                                                <div className="flex items-center gap-2">
                                                    {totalOpenings > 0 ? (
                                                        <span className="inline-flex px-2 py-0.5 rounded-full text-[11px] font-bold bg-green-100 text-green-800">{totalOpenings} Open</span>
                                                    ) : (
                                                        <span className="text-gray-400">None</span>
                                                    )}
                                                    <span className="text-blue-600 font-semibold inline-flex items-center gap-1">{canPostVacancy ? 'Manage' : 'View'} <ExternalLink size={12} /></span>
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })
                            )}
                        </div>
                        <div className="hidden md:block overflow-x-auto">
                            <table className="min-w-full divide-y divide-gray-200 text-sm">
                                <thead className="bg-gray-50">
                                    <tr>
                                        <th className="px-5 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Site</th>
                                        <th className="px-4 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Location</th>
                                        <th className="px-4 py-3 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Contact / Map</th>
                                        <th className="px-4 py-3 text-center text-xs font-bold text-gray-500 uppercase tracking-wider">Open Jobs</th>
                                        <th className="px-4 py-3 text-center text-xs font-bold text-gray-500 uppercase tracking-wider">Status</th>
                                        <th className="px-5 py-3 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">Action</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-gray-100 bg-white">
                                    {filteredAllSites.length === 0 ? (
                                        <tr>
                                            <td colSpan={6} className="px-6 py-10 text-center text-gray-400">
                                                No sites match your filter.
                                            </td>
                                        </tr>
                                    ) : (
                                        filteredAllSites.map(site => {
                                            const openList = openBySiteId.get(site.id) || [];
                                            const totalOpenings = openList.reduce((sum, v) => sum + (Number(v.count) || 0), 0);
                                            return (
                                                <tr
                                                    key={site.id}
                                                    onClick={() => setSelectedSiteId(site.id)}
                                                    className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                                                >
                                                    <td className="px-5 py-3.5 font-semibold text-gray-900 whitespace-nowrap">
                                                        {site.name}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-gray-600">
                                                        {site.location}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-xs text-gray-500 whitespace-nowrap">
                                                        <div className="flex flex-col gap-0.5">
                                                            <span>{getEffectiveContact(site).phone || '—'}</span>
                                                            {site.googleMapsLink ? (
                                                                <span className="text-blue-600 font-medium">Map linked</span>
                                                            ) : (
                                                                <span className="text-gray-400">No map</span>
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="px-4 py-3.5 text-center whitespace-nowrap">
                                                        {totalOpenings > 0 ? (
                                                            <span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-bold bg-green-100 text-green-800">
                                                                {totalOpenings} Open
                                                            </span>
                                                        ) : (
                                                            <span className="text-xs text-gray-400">None</span>
                                                        )}
                                                    </td>
                                                    <td className="px-4 py-3.5 text-center whitespace-nowrap">
                                                        <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${
                                                            site.status === 'Active'
                                                                ? 'bg-emerald-50 text-emerald-700'
                                                                : 'bg-red-50 text-red-700'
                                                        }`}>
                                                            {site.status}
                                                        </span>
                                                    </td>
                                                    <td className="px-5 py-3.5 text-right whitespace-nowrap">
                                                        <span className="text-blue-600 font-semibold text-xs inline-flex items-center gap-1">
                                                            {canPostVacancy ? 'Manage' : 'View'} <ExternalLink size={13} />
                                                        </span>
                                                    </td>
                                                </tr>
                                            );
                                        })
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {renderVacancyModal()}
            </div>
        );
    }

    // Site Detail View (read-only site details + vacancies CRUD)
    const activeSite = sites.find(s => s.id === selectedSiteId);

    return (
        <div className="p-4 sm:p-6 max-w-6xl mx-auto">
            <button
                onClick={() => setSelectedSiteId(null)}
                className="mb-4 text-sm text-gray-500 hover:text-gray-900 flex items-center font-medium"
            >
                ← Back to Vacancies
            </button>

            {/* Read-only Site Details Summary */}
            <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 sm:p-6 mb-8">
                <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                    <div>
                        <h2 className="text-2xl font-bold text-gray-900">{activeSite?.name}</h2>
                        <p className="text-sm text-gray-500">{activeSite?.location}</p>
                    </div>
                    <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-lg">
                        <Info size={13} /> Edit address, map link & contact in Site Management
                    </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-3 border-t border-gray-100">
                    <div className="space-y-1">
                        <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Full Address</label>
                        <p className="text-gray-800 text-sm">{activeSite?.address || activeSite?.location || 'No address set'}</p>
                    </div>

                    <div className="space-y-1">
                        <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Google Maps Link</label>
                        {activeSite?.googleMapsLink && /^https?:\/\//i.test(activeSite.googleMapsLink) ? (
                            <a
                                href={activeSite.googleMapsLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-blue-600 text-sm flex items-center hover:underline"
                            >
                                <MapPin size={14} className="mr-1" /> View on Map
                            </a>
                        ) : (
                            <p className="text-sm text-gray-400">No link set</p>
                        )}
                    </div>

                    <div className="space-y-1">
                        <label className="text-[11px] font-bold text-gray-400 uppercase tracking-wider">Public Hiring Contact</label>
                        <p className="text-gray-800 text-sm flex items-center">
                            <Phone size={14} className="mr-2 text-gray-400" />
                            {(() => { const c = getEffectiveContact(activeSite); return c.phone ? (c.fromStaffName ? `${c.phone} (from ${c.fromStaffName})` : c.phone) : 'No contact set'; })()}
                        </p>
                    </div>
                </div>
            </div>

            {/* Vacancies Section */}
            <div className="flex flex-wrap justify-between items-center gap-3 mb-5">
                <h3 className="text-xl font-bold text-gray-800 flex items-center">
                    <Briefcase className="mr-2" size={20} /> Site Vacancies
                </h3>
                {canPostVacancy && (
                    <button
                        onClick={() => openCreateModal(selectedSiteId)}
                        className="bg-green-600 text-white px-4 py-2 rounded-lg hover:bg-green-700 flex items-center shadow-sm font-semibold text-sm"
                    >
                        <Plus size={18} className="mr-1" /> Post Vacancy
                    </button>
                )}
            </div>

            <div className="grid gap-4">
                {loading ? (
                    <p className="text-sm text-gray-500 py-6">Loading vacancies...</p>
                ) : siteVacancies.length === 0 ? (
                    <div className="bg-gray-50 border border-dashed border-gray-300 rounded-xl p-12 text-center text-gray-500">
                        No vacancies posted for this site yet.
                    </div>
                ) : (
                    siteVacancies.map(vacancy => (
                        <div
                            key={vacancy.id}
                            className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex flex-wrap justify-between items-center gap-3 group hover:border-blue-300 transition-all"
                        >
                            <div>
                                <h4 className="font-bold text-gray-900">{vacancy.title}</h4>
                                <div className="text-sm text-gray-500 flex flex-wrap items-center mt-1 gap-x-3 gap-y-1">
                                    {vacancy.department && (
                                        <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded text-xs">{vacancy.department}</span>
                                    )}
                                    <span>{vacancy.count} Openings</span>
                                    <span>{vacancy.type}</span>
                                    {vacancy.salaryRange && (
                                        <span className="font-medium text-gray-600">₹{vacancy.salaryRange}</span>
                                    )}
                                </div>
                            </div>
                            <div className="flex items-center space-x-2">
                                <span className={`mr-2 px-2.5 py-1 rounded-full text-xs font-bold ${
                                    vacancy.status === 'Open' ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-800'
                                }`}>
                                    {vacancy.status}
                                </span>
                                {canPostVacancy && (
                                    <button
                                        onClick={() => openEditModal(vacancy)}
                                        className="p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-full"
                                        title="Edit Vacancy"
                                    >
                                        <Edit2 size={18} />
                                    </button>
                                )}
                                {canManageVacancies && (
                                    <button
                                        disabled={deletingVacancyId !== null}
                                        onClick={() => handleDeleteVacancy(vacancy.id)}
                                        className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-full disabled:opacity-40 disabled:cursor-not-allowed"
                                        title={deletingVacancyId === vacancy.id ? 'Deleting...' : 'Delete Vacancy'}
                                    >
                                        <Trash2 size={18} />
                                    </button>
                                )}
                            </div>
                        </div>
                    ))
                )}
            </div>

            {renderVacancyModal()}
        </div>
    );
};

export default AdminVacancyManager;
