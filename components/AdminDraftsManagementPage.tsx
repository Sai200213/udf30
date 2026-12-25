
import React, { useState, useMemo } from 'react';
import { DraftSubmission, Role, SubmittedFormData, Permission, User } from '../types';
import Button from './common/Button';
import Modal from './common/Modal';
import { Trash2, Search, FileClock, Info, LayoutDashboard, CheckCircle2 } from 'lucide-react';
import { deleteDraftSubmission, purgeAbandonedDrafts } from '../src/services/employeeService';
import { logSystemAction } from '../src/services/auditService';
import Input from './common/Input';

interface AdminDraftsManagementPageProps {
    drafts: DraftSubmission[];
    isSuperAdmin: boolean;
    userRole?: Role;
    submittedForms?: SubmittedFormData[];
    allowedSiteIds?: string[];
    authUser?: User | null;
}

const AdminDraftsManagementPage: React.FC<AdminDraftsManagementPageProps> = ({
    drafts, isSuperAdmin, userRole, submittedForms = [] as SubmittedFormData[], allowedSiteIds, authUser
}) => {
    const [searchTerm, setSearchTerm] = useState('');
    const [isDeleting, setIsDeleting] = useState<string | null>(null);
    const [isPurging, setIsPurging] = useState(false);
    const [isCleaningStale, setIsCleaningStale] = useState(false);
    const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

    const hasPerm = (p: Permission) => {
        if (isSuperAdmin) return true;
        if (userRole?.isDisabled === true) return false;
        const overrides = (authUser as any)?.permissionOverrides;
        if (overrides && overrides[p] !== undefined) return Boolean(overrides[p]);
        return Boolean(userRole?.permissions?.includes(p));
    };
    const hasDraftScopeAll = isSuperAdmin || hasPerm(Permission.SUBMISSIONS_VIEW_SCOPE_ALL) || hasPerm(Permission.MANAGE_SITES) || hasPerm('MANAGE_ALL_SITES' as Permission);
    const canDeleteDrafts = hasPerm(Permission.DELETE_SUBMISSION);

    const getDraftSiteId = (draft: DraftSubmission): string => {
        const src: any = draft.data || (draft as any).profileData || {};
        const inner = src.data || src;
        return String(
            (draft as any).siteId ||
            src.siteId ||
            inner.siteId ||
            inner['5f36ee22-a654-47f0-bd87-9f2dc1f8cc3d'] ||
            inner['52ae217b-2602-4337-a1cd-a1f9bd36a4b0'] ||
            ''
        ).trim();
    };

    // Build lookup set of candidates who already submitted (pending review or approved)
    const submittedIdentifierSet = useMemo(() => {
        const set = new Set<string>();
        (submittedForms || []).forEach(s => {
            if (s.id) set.add(s.id.toLowerCase());
            if (s.employeeId) set.add(s.employeeId.toLowerCase());
            if ((s as any).ownerUid) set.add(String((s as any).ownerUid).toLowerCase());
            if ((s as any).linkedUid) set.add(String((s as any).linkedUid).toLowerCase());
            if ((s as any).uid) set.add(String((s as any).uid).toLowerCase());
        });
        return set;
    }, [submittedForms]);

    // Partition drafts: truly unsubmitted drafts vs. stale drafts belonging to already-submitted personnel (C-07: scope stale list to allowed sites)
    const { unsubmittedDrafts, staleSubmittedDrafts } = useMemo(() => {
        const unsubmitted: DraftSubmission[] = [];
        const stale: DraftSubmission[] = [];

        drafts.forEach(d => {
            const draftIdLower = (d.id || '').toLowerCase();
            const ownerLower = (d.ownerUid || '').toLowerCase();
            const isAlreadySubmitted = submittedIdentifierSet.has(draftIdLower) || (ownerLower && submittedIdentifierSet.has(ownerLower));
            if (isAlreadySubmitted) {
                const draftSiteId = getDraftSiteId(d);
                if (hasDraftScopeAll || (Array.isArray(allowedSiteIds) && draftSiteId && allowedSiteIds.includes(draftSiteId))) {
                    stale.push(d);
                }
            } else {
                unsubmitted.push(d);
            }
        });

        return { unsubmittedDrafts: unsubmitted, staleSubmittedDrafts: stale };
    }, [drafts, submittedIdentifierSet, hasDraftScopeAll, allowedSiteIds]);

    const handleCleanStaleDrafts = async () => {
        if (!canDeleteDrafts || isCleaningStale || staleSubmittedDrafts.length === 0) return;
        if (!window.confirm(`Clean up ${staleSubmittedDrafts.length} stale draft(s)? These candidates have already submitted and are in the review pipeline or active roster.`)) return;

        setIsCleaningStale(true);
        try {
            let count = 0;
            for (let i = 0; i < staleSubmittedDrafts.length; i += 10) {
                const chunk = staleSubmittedDrafts.slice(i, i + 10);
                await Promise.all(chunk.map(d => deleteDraftSubmission(d.id)));
                count += chunk.length;
            }
            await logSystemAction('DELETE', 'SUBMISSION', `Purged ${count} stale drafts of already-submitted personnel`);
            setActionBanner({ type: 'success', text: `Cleaned up ${count} stale draft(s)!` });
        } catch (err: any) {
            console.error("Clean stale drafts failed:", err);
            setActionBanner({ type: 'error', text: `Clean failed: ${err.message || err}` });
        } finally {
            setIsCleaningStale(false);
        }
    };

    const handlePurgeOldDrafts = async () => {
        // H-46: Enforce SuperAdmin + busy guard at entry
        if (!isSuperAdmin || isPurging) return;
        if (!window.confirm("PURGE ABANDONED DRAFTS: Are you sure you want to permanently delete all drafts inactive for more than 30 days? This will erase their database records and storage files.")) return;

        setIsPurging(true);
        try {
            const res = await purgeAbandonedDrafts(30);
            await logSystemAction('DELETE', 'SUBMISSION', `Purged ${res.deletedCount} abandoned drafts older than 30 days`);
            setActionBanner({ type: 'success', text: `Purge complete! Deleted ${res.deletedCount} abandoned draft(s) older than 30 days.` });
        } catch (error: any) {
            console.error("Purge failed:", error);
            setActionBanner({ type: 'error', text: `Purge failed: ${error.message || error}` });
        } finally {
            setIsPurging(false);
        }
    };

    const getDraftName = (draft: DraftSubmission) => {
        const src = draft.data || (draft as any).profileData || {};
        const searchData = src.data || src;

        // Check canonical applicant name field UUID (UDF-AUD-93)
        const NAME_UUID = '7debf274-baee-4bac-a137-4b4b46719874';
        if (typeof searchData[NAME_UUID] === 'string' && searchData[NAME_UUID].trim()) {
            return searchData[NAME_UUID].trim();
        }

        const possibleNameFields = [
            'applicantName', 'fullName', 'full_name', 'name', 
            'Full Name', 'Applicant Name', 'firstName', 'lastName'
        ];

        for (const field of possibleNameFields) {
            if (searchData[field] && typeof searchData[field] === 'string' && searchData[field].trim()) {
                return String(searchData[field]).trim();
            }
        }

        if (searchData.firstName || searchData.lastName) {
            const combined = `${searchData.firstName || ''} ${searchData.lastName || ''}`.trim();
            if (combined) return combined;
        }

        if ((draft as any).applicantName) return String((draft as any).applicantName);
        if ((draft as any).email) return String((draft as any).email);

        return 'Incomplete Applicant';
    };

    const filteredDrafts = unsubmittedDrafts.filter(draft => {
        // Fail-closed site scoping for site-restricted supervisors (UDF-AUD-264)
        if (!hasDraftScopeAll) {
            if (!allowedSiteIds || allowedSiteIds.length === 0) return false;
            const draftSiteId = getDraftSiteId(draft);
            if (!draftSiteId || !allowedSiteIds.includes(draftSiteId)) return false;
        }
        const name = getDraftName(draft).toLowerCase();
        const id = draft.id.toLowerCase();
        return name.includes(searchTerm.toLowerCase()) || id.includes(searchTerm.toLowerCase());
    }).sort((a, b) => {
        const tb = new Date(b.lastUpdated).getTime();
        const ta = new Date(a.lastUpdated).getTime();
        return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });

    const handleDelete = async (id: string) => {
        // H-47: Enforce delete permission + busy guard at entry
        if (!canDeleteDrafts || isDeleting) return;
        if (!window.confirm("Are you sure you want to permanently delete this draft? This cannot be undone.")) return;

        setIsDeleting(id);
        try {
            await deleteDraftSubmission(id);
            await logSystemAction('DELETE', 'SUBMISSION', `Permanently deleted onboarding draft ${id}`);
        } catch (error) {
            console.error("Failed to delete draft:", error);
            setActionBanner({ type: 'error', text: "Error deleting draft. Please try again." });
        } finally {
            setIsDeleting(null);
        }
    };

    const formatDate = (dateStr: string) => {
        try {
            const d = new Date(dateStr);
            return Number.isNaN(d.getTime()) ? 'Unknown' : d.toLocaleString();
        } catch (e) {
            return 'Unknown';
        }
    };

    return (
        <div className="p-0">
            {actionBanner && (
                <div className={`mb-4 p-3 rounded-lg text-sm font-medium border flex items-center justify-between ${actionBanner.type === 'success' ? 'bg-green-50 border-green-200 text-green-800' : 'bg-red-50 border-red-200 text-red-800'}`}>
                    <span>{actionBanner.text}</span>
                    <button type="button" onClick={() => setActionBanner(null)} className="text-xs font-bold underline ml-4">Dismiss</button>
                </div>
            )}
            <div className="mb-8 p-6 bg-white rounded-lg shadow-sm border border-gray-200">
                <div className="flex justify-between items-center flex-wrap gap-4">
                    <div>
                        <h3 className="text-xl font-semibold text-gray-700 mb-2 flex items-center">
                            <FileClock className="mr-2 text-amber-500" /> Onboarding Drafts
                        </h3>
                        <p className="text-sm text-gray-500">
                            These are saved forms from applicants who haven't submitted yet.
                        </p>
                    </div>
                    <div className="flex items-center gap-3">
                        <div className="bg-amber-50 border border-amber-200 text-amber-700 px-4 py-2 rounded-lg text-sm flex items-center">
                            <Info size={16} className="mr-2" />
                            <span>Drafts are hidden from main review pipeline until submitted.</span>
                        </div>
                        {isSuperAdmin && (
                            <Button
                                variant="outline"
                                className="border-red-300 text-red-600 hover:bg-red-50 font-medium text-xs px-3 py-2 flex items-center"
                                onClick={handlePurgeOldDrafts}
                                disabled={isPurging}
                            >
                                <Trash2 size={14} className="mr-1.5" />
                                {isPurging ? 'Purging...' : 'Purge Old Drafts (>30 Days)'}
                            </Button>
                        )}
                    </div>
                </div>

                <div className="mt-6 relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                    <Input
                        className="pl-10 h-11 border-gray-200 focus:border-amber-400 focus:ring-amber-400"
                        placeholder="Search by Applicant Name or Recovery ID..."
                        value={searchTerm}
                        onChange={e => setSearchTerm(e.target.value)}
                    />
                </div>

                {staleSubmittedDrafts.length > 0 && isSuperAdmin && (
                    <div className="mt-4 p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center justify-between text-xs text-emerald-800">
                        <div className="flex items-center gap-2">
                            <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
                            <span>
                                <strong>{staleSubmittedDrafts.length} legacy draft(s)</strong> belong to candidates who already submitted or are active employees. They are hidden from this view.
                            </span>
                        </div>
                        <Button
                            size="sm"
                            variant="secondary"
                            onClick={handleCleanStaleDrafts}
                            disabled={isCleaningStale}
                            className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs"
                        >
                            {isCleaningStale ? 'Cleaning...' : `Clean Up ${staleSubmittedDrafts.length} Stale Draft(s)`}
                        </Button>
                    </div>
                )}
            </div>

            {/* Mobile Card List (M-52) */}
            <div className="block md:hidden space-y-3">
                {filteredDrafts.length === 0 ? (
                    <div className="bg-white rounded-xl border border-gray-200 px-6 py-12 text-center shadow-sm">
                        <div className="flex flex-col items-center justify-center text-gray-400">
                            <LayoutDashboard size={40} className="mb-2 opacity-20" />
                            <p className="italic text-sm">No matching drafts found.</p>
                        </div>
                    </div>
                ) : (
                    filteredDrafts.map(draft => (
                        <div key={draft.id} className="bg-white rounded-xl border border-gray-200 p-4 shadow-sm space-y-2.5">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="text-sm font-bold text-gray-900 break-words">{getDraftName(draft)}</div>
                                    <div className="text-[11px] font-mono text-gray-400 break-all">{draft.id}</div>
                                </div>
                                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-amber-100 text-amber-700 border border-amber-200 shrink-0">
                                    Step {draft.sectionIndex + 1}
                                </span>
                            </div>
                            <div className="flex items-center justify-between gap-2 pt-2 border-t border-gray-100">
                                <span className="text-xs text-gray-500">{formatDate(draft.lastUpdated)}</span>
                                {canDeleteDrafts ? (
                                    <Button
                                        variant="danger"
                                        size="sm"
                                        onClick={() => handleDelete(draft.id)}
                                        disabled={isDeleting === draft.id}
                                        className="bg-red-50 text-red-600 hover:bg-red-600 hover:text-white border-red-100"
                                    >
                                        {isDeleting === draft.id ? 'Deleting...' : <><Trash2 size={14} className="mr-1" /> Delete</>}
                                    </Button>
                                ) : (
                                    <span className="text-xs text-gray-400 font-medium">Read Only</span>
                                )}
                            </div>
                        </div>
                    ))
                )}
            </div>

            <div className="hidden md:block bg-white shadow-md rounded-xl overflow-x-auto border border-gray-200">
                <table className="min-w-full divide-y divide-gray-200">
                    <thead className="bg-gray-50">
                        <tr>
                            <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Applicant / Recovery ID</th>
                            <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Last Saved</th>
                            <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">Progress</th>
                            <th className="px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">Actions</th>
                        </tr>
                    </thead>
                    <tbody className="bg-white divide-y divide-gray-200">
                        {filteredDrafts.length === 0 ? (
                            <tr>
                                <td colSpan={4} className="px-6 py-12 text-center">
                                    <div className="flex flex-col items-center justify-center text-gray-400">
                                        <LayoutDashboard size={48} className="mb-2 opacity-20" />
                                        <p className="italic text-lg">No matching drafts found.</p>
                                    </div>
                                </td>
                            </tr>
                        ) : (
                            filteredDrafts.map(draft => (
                                <tr key={draft.id} className="hover:bg-amber-50/30 transition-colors">
                                    <td className="px-6 py-4 whitespace-nowrap">
                                        <div className="flex flex-col">
                                            <span className="text-sm font-bold text-gray-900">{getDraftName(draft)}</span>
                                            <span className="text-xs font-mono text-gray-400">{draft.id}</span>
                                        </div>
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-600">
                                        {formatDate(draft.lastUpdated)}
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap">
                                        <span className="px-3 py-1 rounded-full text-[10px] font-black uppercase bg-amber-100 text-amber-700 border border-amber-200">
                                            Step {draft.sectionIndex + 1}
                                        </span>
                                    </td>
                                    <td className="px-6 py-4 whitespace-nowrap text-right">
                                        {canDeleteDrafts ? (
                                            <Button
                                                variant="danger"
                                                size="sm"
                                                onClick={() => handleDelete(draft.id)}
                                                disabled={isDeleting === draft.id}
                                                className="bg-red-50 text-red-600 hover:bg-red-600 hover:text-white border-red-100"
                                            >
                                                {isDeleting === draft.id ? 'Deleting...' : <><Trash2 size={16} className="mr-1" /> Delete</>}
                                            </Button>
                                        ) : (
                                            <span className="text-xs text-gray-400 font-medium">Read Only</span>
                                        )}
                                    </td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>
            </div>
        </div>
    );
};

export default AdminDraftsManagementPage;

