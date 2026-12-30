import React, { useState, useEffect, useCallback } from 'react';
import { LegacyClaimConfig, LegacyImportedEmployee, LegacyVerificationMetric, Role, Permission } from '../types';
import {
    subscribeToLegacyClaimConfig,
    updateLegacyClaimConfig,
    subscribeToLegacyImports,
    bulkUploadLegacyImports,
    deleteLegacyImport,
    clearAllLegacyImports,
    updateLegacyImport
} from '../src/services/adminService';
import Button from './common/Button';
import { parseFlexibleDate } from '../src/utils/bulkImportUtils';
import {
    Settings, Upload, Trash2, Users, Shield, Phone, CreditCard, Calendar,
    FileSpreadsheet, CheckCircle, AlertCircle, Loader2, ChevronDown, X, Info, ToggleLeft, ToggleRight, Search, Download, Edit2, Save
} from 'lucide-react';
/** Quote-aware CSV parser: handles escaped quotes (""), quoted newlines, and lossless scientific notation */
const parseCSV = (text: string): Record<string, string>[] => {
    const normalizeValue = (val: string): string => {
        const trimmed = val.trim();
        const sciMatch = trimmed.match(/^([+\-]?)(\d+)(?:\.(\d+))?[eE]([+\-]?\d+)$/);
        if (sciMatch) {
            const sign = sciMatch[1] === '-' ? '-' : '';
            const intPart = sciMatch[2];
            const fracPart = sciMatch[3] || '';
            const exp = parseInt(sciMatch[4], 10);
            if (Number.isFinite(exp) && Math.abs(exp) <= 100) {
                const digits = intPart + fracPart;
                const decimalPos = intPart.length + exp;
                if (decimalPos >= digits.length) {
                    return sign + digits + '0'.repeat(decimalPos - digits.length);
                }
                if (decimalPos <= 0) {
                    return sign + '0.' + '0'.repeat(-decimalPos) + digits;
                }
                return sign + digits.slice(0, decimalPos) + '.' + digits.slice(decimalPos);
            }
        }
        return trimmed;
    };

    const rows: string[][] = [];
    let currentRow: string[] = [];
    let currentCell = '';
    let inQuotes = false;
    const cleanText = text.replace(/^\uFEFF/, '');

    for (let i = 0; i < cleanText.length; i++) {
        const ch = cleanText[i];
        if (inQuotes) {
            if (ch === '"') {
                if (cleanText[i + 1] === '"') {
                    currentCell += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                currentCell += ch;
            }
        } else {
            if (ch === '"') {
                inQuotes = true;
            } else if (ch === ',') {
                currentRow.push(currentCell.trim());
                currentCell = '';
            } else if (ch === '\r' || ch === '\n') {
                if (ch === '\r' && cleanText[i + 1] === '\n') i++;
                currentRow.push(currentCell.trim());
                if (currentRow.some(c => c !== '')) rows.push(currentRow);
                currentRow = [];
                currentCell = '';
            } else {
                currentCell += ch;
            }
        }
    }
    currentRow.push(currentCell.trim());
    if (currentRow.some(c => c !== '')) rows.push(currentRow);

    if (rows.length < 2) return [];
    const headers = rows[0];
    return rows.slice(1).map(values => {
        const obj: Record<string, string> = {};
        headers.forEach((h, i) => { obj[h] = normalizeValue(values[i] || ''); });
        return obj;
    });
};

/** Normalize a header string to a camelCase key we expect */
const findField = (row: Record<string, string>, ...candidates: string[]): string => {
    for (const key of candidates) {
        // Exact match
        if (row[key] !== undefined) return row[key];
        // Case-insensitive match
        const lower = key.toLowerCase();
        const found = Object.keys(row).find(k => k.toLowerCase() === lower || k.toLowerCase().replace(/[\s_-]+/g, '') === lower.replace(/[\s_-]+/g, ''));
        if (found) return row[found];
    }
    return '';
};

const DEFAULT_CONFIG: LegacyClaimConfig = {
    enabled: false,
    verificationMetrics: ['phone'],
    verificationLabel: 'Registered Phone Number',
};

const METRIC_OPTIONS: { value: LegacyVerificationMetric; label: string; icon: React.ReactNode; description: string }[] = [
    { value: 'phone', label: 'Phone Number', icon: <Phone size={18} />, description: 'Employee must enter the phone number from your Excel sheet.' },
    { value: 'aadhaar', label: 'Aadhaar Number', icon: <Shield size={18} />, description: 'Employee must enter the Aadhaar number from your Excel sheet. Most secure.' },
    { value: 'pan', label: 'PAN Card Number', icon: <CreditCard size={18} />, description: 'Employee must enter their PAN number (Permanent Account Number).' },
    { value: 'bankAccount', label: 'Bank Account Number', icon: <CreditCard size={18} />, description: 'Verification by Bank Account Number (Last 4 digits recommended).' },
    { value: 'fatherName', label: "Father's Name", icon: <Users size={18} />, description: 'Verification by Father\'s Name as per records.' },
    { value: 'dob', label: 'Date of Birth', icon: <Calendar size={18} />, description: 'Employee must enter their Date of Birth. Easiest but least secure.' },
];

const METRIC_LABELS: Record<LegacyVerificationMetric, string> = {
    phone: 'Phone Number',
    aadhaar: 'Aadhaar Number',
    pan: 'PAN Card Number',
    bankAccount: 'Bank Account Number',
    fatherName: "Father's Name",
    dob: 'Date of Birth',
};

interface AdminLegacySystemsPageProps {
    logAction: (actionType: string, targetModule: string, details: string) => void;
    isSuperAdmin?: boolean;
    userRole?: Role;
}

const AdminLegacySystemsPage: React.FC<AdminLegacySystemsPageProps> = ({ logAction, isSuperAdmin = false, userRole }) => {
    const canManageLegacySettings = Boolean(
        isSuperAdmin || (userRole?.isDisabled !== true && userRole?.permissions?.includes(Permission.MANAGE_SYSTEM))
    );
    const [config, setConfig] = useState<LegacyClaimConfig>(DEFAULT_CONFIG);
    const [imports, setImports] = useState<LegacyImportedEmployee[]>([]);
    const [deletingImportId, setDeletingImportId] = useState<string | null>(null);
    const [isClearingAllImports, setIsClearingAllImports] = useState(false);
    const [activeTab, setActiveTab] = useState<'SETTINGS' | 'IMPORTS'>(() => canManageLegacySettings ? 'SETTINGS' : 'IMPORTS');
    const [isSaving, setIsSaving] = useState(false);
    const [isUploading, setIsUploading] = useState(false);
    const [uploadResult, setUploadResult] = useState<{ success: number; errors: string[] } | null>(null);
    const [searchTerm, setSearchTerm] = useState('');
    const [showClearConfirm, setShowClearConfirm] = useState(false);
    const [editingImport, setEditingImport] = useState<LegacyImportedEmployee | null>(null);
    const [editFormData, setEditFormData] = useState<Record<string, string>>({});
    const [editError, setEditError] = useState<string | null>(null);

    // Subscribe to live data
    useEffect(() => {
        const unsubConfig = subscribeToLegacyClaimConfig((cfg) => {
            setConfig(cfg || DEFAULT_CONFIG);
        });
        const unsubImports = subscribeToLegacyImports((data) => {
            setImports(data);
        });
        return () => { unsubConfig(); unsubImports(); };
    }, []);

    useEffect(() => {
        setShowClearConfirm(false);
    }, [activeTab]);

    useEffect(() => {
        if (!canManageLegacySettings && activeTab === 'SETTINGS') {
            setActiveTab('IMPORTS');
        }
    }, [canManageLegacySettings, activeTab]);

    // --- Settings Handlers ---
    const handleToggleEnabled = async () => {
        if (isSaving) return;
        const updated = { ...config, enabled: !config.enabled };
        setIsSaving(true);
        try {
            await updateLegacyClaimConfig(updated);
            logAction('UPDATE', 'SYSTEM', `Legacy Profile Claim ${updated.enabled ? 'enabled' : 'disabled'}`);
        } catch (err: any) {
            alert(`Failed to update Legacy Profile Claim status: ${err?.message || 'Unknown error'}`);
        } finally {
            setIsSaving(false);
        }
    };

    const handleMetricToggle = async (metric: LegacyVerificationMetric) => {
        if (isSaving) return;
        let newMetrics = [...(config.verificationMetrics || [])];
        if (newMetrics.includes(metric)) {
            // Don't allow removing the last one
            if (newMetrics.length > 1) {
                newMetrics = newMetrics.filter(m => m !== metric);
            }
        } else {
            newMetrics.push(metric);
        }

        const updated = { ...config, verificationMetrics: newMetrics };
        setIsSaving(true);
        try {
            await updateLegacyClaimConfig(updated);
            logAction('UPDATE', 'SYSTEM', `Legacy verification metrics updated: ${newMetrics.join(', ')}`);
        } catch (err: any) {
            alert(`Failed to update verification metrics: ${err?.message || 'Unknown error'}`);
        } finally {
            setIsSaving(false);
        }
    };

    // --- Upload Handlers ---
    const handleFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
        if (isUploading) {
            e.target.value = '';
            return;
        }
        const file = e.target.files?.[0];
        if (!file) return;

        setIsUploading(true);
        setUploadResult(null);

        try {
            let parsed: Record<string, string>[] = [];
            const lowerName = file.name.toLowerCase();
            if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls')) {
                const XLSX = await import('xlsx');
                const buf = await file.arrayBuffer();
                const wb = XLSX.read(buf, { type: 'array' });
                const firstSheet = wb.SheetNames[0];
                if (firstSheet) {
                    const sheetRows = XLSX.utils.sheet_to_json<Record<string, any>>(wb.Sheets[firstSheet], { raw: false, defval: '' });
                    parsed = sheetRows.map(r => {
                        const normalized: Record<string, string> = {};
                        Object.keys(r || {}).forEach(k => { normalized[k] = String(r[k] ?? '').trim(); });
                        return normalized;
                    });
                }
            } else {
                const text = await file.text();
                parsed = parseCSV(text);
            }

            if (parsed.length === 0) {
                setUploadResult({ success: 0, errors: ['No valid data rows found in the file. Ensure a header row exists.'] });
                return;
            }

            // Collect per-row validation errors BEFORE filtering invalid rows (UDF-AUD-134)
            const errors: string[] = [];
            const validRows: LegacyImportedEmployee[] = [];
            parsed.forEach((row, i) => {
                const employeeId = findField(row, 'employeeId', 'Employee ID', 'employee_id', 'EmpID', 'Emp ID').trim();
                const fullName = findField(row, 'fullName', 'Full Name', 'full_name', 'Name', 'Employee Name').trim();

                if (!employeeId) {
                    errors.push(`Row ${i + 1}: Missing Employee ID`);
                    return;
                }
                if (!fullName) {
                    errors.push(`Row ${i + 1}: Missing Full Name`);
                    return;
                }

                const rawDob = findField(row, 'dateOfBirth', 'Date of Birth', 'DOB', 'date_of_birth', 'Birth Date').trim();
                const dateOfBirth = rawDob ? (parseFlexibleDate(rawDob) || rawDob) : '';

                validRows.push({
                    id: '', // will be set by Firestore
                    employeeId,
                    fullName,
                    phoneNumber: findField(row, 'phoneNumber', 'Phone Number', 'phone', 'Mobile', 'Mobile Number', 'Contact').trim(),
                    aadhaarNumber: findField(row, 'aadhaarNumber', 'Aadhar Card No', 'Aadhaar', 'Aadhaar Number', 'aadhar', 'Aadhar No').trim(),
                    panNumber: findField(row, 'panNumber', 'PAN Number', 'PAN Card', 'PAN No', 'PAN').trim(),
                    bankAccountNumber: findField(row, 'bankAccountNumber', 'Bank Account', 'Account Number', 'Account No', 'A/C No', 'Bank A/C').trim(),
                    fatherName: findField(row, 'fatherName', 'Father Name', 'Father\'s Name', 'Guardian Name', 'Father').trim(),
                    dateOfBirth,
                    designation: findField(row, 'designation', 'Designation', 'Post', 'Position', 'Post of Apply').trim(),
                    location: findField(row, 'location', 'Location', 'Unit', 'Site', 'Unit or Facility', 'Facility').trim(),
                    rawData: row,
                    claimed: false,
                    importedAt: new Date().toISOString(),
                });
            });

            // Smart Merge Logic
            const finalRows = validRows.map(row => {
                const existing = imports.find(imp => imp.employeeId.toUpperCase() === row.employeeId.toUpperCase());
                if (!existing) return row; // Create new

                // We have an existing record. We only want to overwrite fields that are non-empty strings.
                const mergeObj: any = { ...existing };
                
                // Merge direct properties
                Object.keys(row).forEach(key => {
                    if (key !== 'rawData' && key !== 'id' && (row as any)[key]) {
                        mergeObj[key] = (row as any)[key];
                    }
                });

                // Merge rawData
                mergeObj.rawData = { ...existing.rawData };
                if (row.rawData) {
                    Object.keys(row.rawData).forEach(key => {
                        if (row.rawData[key]) mergeObj.rawData[key] = row.rawData[key];
                    });
                }

                return mergeObj as LegacyImportedEmployee;
            });

            if (finalRows.length > 0) {
                await bulkUploadLegacyImports(finalRows);
                logAction('CREATE', 'SYSTEM', `Uploaded/Merged ${finalRows.length} legacy employee records`);
            }

            setUploadResult({ success: finalRows.length, errors });
        } catch (err: any) {
            setUploadResult({ success: 0, errors: [`File parsing error: ${err.message}`] });
        } finally {
            setIsUploading(false);
            // Always reset file input (including empty CSV early return)
            e.target.value = '';
        }
    }, [logAction, imports, isUploading]);

    const handleDeleteImport = async (id: string) => {
        if (deletingImportId) return;
        if (!window.confirm('Remove this legacy record? The employee will no longer be able to claim it.')) return;
        setDeletingImportId(id);
        try {
            await deleteLegacyImport(id);
            logAction('DELETE', 'SYSTEM', `Deleted legacy import: ${id}`);
        } catch (err: any) {
            // H-52: Surface delete failures instead of unhandled rejection
            console.error('Failed to delete legacy import:', err);
            alert(`Failed to delete legacy record: ${err?.message || 'Unknown error'}`);
        } finally {
            setDeletingImportId(null);
        }
    };
    const handleClearAll = async () => {
        if (isClearingAllImports) return;
        setIsClearingAllImports(true);
        try {
            await clearAllLegacyImports();
            logAction('DELETE', 'SYSTEM', `Cleared all legacy employee imports`);
            setShowClearConfirm(false);
        } catch (err: any) {
            console.error('Failed to clear legacy imports:', err);
            alert(`Failed to clear legacy imports: ${err?.message || 'Unknown error'}`);
        } finally {
            setIsClearingAllImports(false);
        }
    };

    const handleSaveEdit = async () => {
        if (isSaving) return;
        if (!editingImport) return;
        const trimmedEmpId = (editFormData.employeeId ?? editingImport.employeeId ?? '').toString().trim();
        const trimmedFullName = (editFormData.fullName ?? '').toString().trim();
        if (!trimmedEmpId) {
            setEditError('Employee ID is required.');
            return;
        }
        if (!trimmedFullName) {
            setEditError('Full Name is required.');
            return;
        }
        const sanitizedFormData = {
            ...editFormData,
            employeeId: trimmedEmpId,
            fullName: trimmedFullName,
        };
        setEditError(null);
        setIsSaving(true);
        try {
            // Update the main fields, also merge into rawData for fallback matching
            const updated = {
                ...editingImport,
                ...sanitizedFormData,
                rawData: {
                    ...editingImport.rawData,
                    ...sanitizedFormData,
                }
            };
            await updateLegacyImport(editingImport.id, updated);
            logAction('UPDATE', 'SYSTEM', `Updated legacy record for ${trimmedEmpId}`);
            setEditingImport(null);
        } catch (e: any) {
            console.error("Error updating legacy import:", e);
            setEditError(e?.message || "Failed to update record.");
        } finally {
            setIsSaving(false);
        }
    };

    const handleDownloadTemplate = () => {
        const headers = [
            "Employee ID", "Full Name", "Phone Number", "Gender", "Date of Birth", "Citizenship", "Blood Group", "Height", "Identity Marks", "Marital Status", "Spouse Name",
            "Qualification", "Post of Apply", "Unit or Facility", "Specific Location / Sub-Unit", "Any Police Case", "Previous Employment History", "Previous Company & Experience",
            "Present Address", "Permanent Address", "Reference Name", "Reference Relationship", "Reference Address", "Reference Contact No",
            "Father's Name", "Mother's Name", "Father's Mobile Number", "Mother's Mobile Number", "Aadhar Card No", "PAN Card No", "UAN No or EPFO", "ESIC No", "PVC (Police Verification Certificate)", "PVC Number",
            "Bank Name", "Account No", "IFSC Code", "Branch Name"
        ];
        const exampleRow = [
            "EMP001", "John Doe", "9876543210", "Male", "1990-01-01", "Indian", "O+", "175cm", "Mole on right cheek", "Single", "",
            "Degree", "Security Guard", "CAPGEMINI", "", "No", "Fresher", "",
            "123 Local St, Hyderabad", "Same as above", "Jane Smith", "Friend", "456 Other Rd, Hyderabad", "9876543211",
            "Richard Doe", "Mary Doe", "9876543212", "9876543213", "123456789012", "ABCDE1234F", "100123456789", "1234567890", "No", "",
            "HDFC Bank", "50100123456789", "HDFC0001234", "Gachibowli"
        ];
        const csvContent = headers.join(",") + "\n" + exampleRow.join(",");
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.setAttribute("download", "Legacy_Employee_Import_Template.csv");
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    };

    // --- Filtering ---
    const filteredImports = imports.filter(imp => {
        if (!searchTerm) return true;
        const s = searchTerm.toLowerCase();
        // H-53: Null-safe search across incomplete legacy rows
        return (imp.fullName || '').toLowerCase().includes(s) ||
            (imp.employeeId || '').toLowerCase().includes(s) ||
            (imp.phoneNumber || '').includes(s) ||
            (imp.panNumber || '').includes(s) ||
            (imp.bankAccountNumber || '').includes(s) ||
            (imp.aadhaarNumber || '').includes(s);
    });

    const unclaimedCount = imports.filter(i => !i.claimed).length;
    const claimedCount = imports.filter(i => i.claimed).length;

    return (
        <div className="space-y-6">
            {/* Page Header */}
            <div className="bg-gradient-to-r from-amber-500 to-orange-600 rounded-2xl p-6 text-white shadow-lg">
                <div className="flex items-center space-x-3 mb-2">
                    <div className="bg-white/20 p-2.5 rounded-xl">
                        <Users size={28} />
                    </div>
                    <div>
                        <h1 className="text-2xl font-bold tracking-tight">Legacy Systems</h1>
                        <p className="text-amber-100 text-sm font-medium">Manage legacy employee imports and profile claim settings</p>
                    </div>
                </div>
                {/* Stats Bar */}
                <div className="flex space-x-6 mt-4 text-sm font-medium">
                    <div className="bg-white/15 px-4 py-2 rounded-lg">
                        <span className="text-amber-200">Total Imported:</span> <span className="font-bold">{imports.length}</span>
                    </div>
                    <div className="bg-white/15 px-4 py-2 rounded-lg">
                        <span className="text-amber-200">Waiting:</span> <span className="font-bold">{unclaimedCount}</span>
                    </div>
                    <div className="bg-white/15 px-4 py-2 rounded-lg">
                        <span className="text-green-200">Claimed:</span> <span className="font-bold">{claimedCount}</span>
                    </div>
                </div>
            </div>

            {/* Tab Bar */}
            <div className="flex space-x-1 bg-gray-100 p-1 rounded-xl">
                {canManageLegacySettings && (
                    <button
                        onClick={() => setActiveTab('SETTINGS')}
                        className={`flex-1 flex items-center justify-center space-x-2 px-4 py-3 rounded-lg text-sm font-semibold transition-all ${activeTab === 'SETTINGS' ? 'bg-white text-amber-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                    >
                        <Settings size={18} />
                        <span>Claim Settings</span>
                    </button>
                )}
                <button
                    onClick={() => setActiveTab('IMPORTS')}
                    className={`flex-1 flex items-center justify-center space-x-2 px-4 py-3 rounded-lg text-sm font-semibold transition-all ${activeTab === 'IMPORTS' ? 'bg-white text-amber-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
                >
                    <FileSpreadsheet size={18} />
                    <span>Legacy Imports ({imports.length})</span>
                </button>
            </div>

            {/* ─── SETTINGS TAB ─── */}
            {canManageLegacySettings && activeTab === 'SETTINGS' && (
                <div className="space-y-6">
                    {/* Feature Toggle */}
                    <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center space-x-4">
                                <div className={`p-3 rounded-xl ${config.enabled ? 'bg-green-50' : 'bg-gray-100'}`}>
                                    <Shield size={24} className={config.enabled ? 'text-green-600' : 'text-gray-400'} />
                                </div>
                                <div>
                                    <h3 className="text-lg font-bold text-gray-800">Enable Profile Claim</h3>
                                    <p className="text-sm text-gray-500">Allow legacy employees to self-verify and claim their pre-imported profiles.</p>
                                </div>
                            </div>
                            <button
                                onClick={handleToggleEnabled}
                                disabled={isSaving}
                                className={`flex items-center space-x-2 px-5 py-2.5 rounded-xl font-semibold text-sm transition-all ${config.enabled ? 'bg-green-100 text-green-700 hover:bg-green-200' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}
                            >
                                {config.enabled ? <ToggleRight size={22} /> : <ToggleLeft size={22} />}
                                <span>{config.enabled ? 'Enabled' : 'Disabled'}</span>
                            </button>
                        </div>
                    </div>

                    {/* Verification Metric Selector */}
                    <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6">
                        <h3 className="text-lg font-bold text-gray-800 mb-1">Verification Metric</h3>
                        <p className="text-sm text-gray-500 mb-6">Choose what the employee must enter (along with their Employee ID) to verify their identity and access their profile.</p>

                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                            {METRIC_OPTIONS.map(opt => {
                                const isSelected = (config.verificationMetrics || []).includes(opt.value);
                                return (
                                    <button
                                        key={opt.value}
                                        onClick={() => handleMetricToggle(opt.value)}
                                        disabled={isSaving}
                                        className={`p-5 rounded-xl border-2 text-left transition-all ${isSelected
                                                ? 'border-amber-500 bg-amber-50 shadow-md'
                                                : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50'
                                            }`}
                                    >
                                        <div className="flex items-center space-x-3 mb-3">
                                            <div className={`p-2 rounded-lg ${isSelected ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-500'}`}>
                                                {opt.icon}
                                            </div>
                                            <span className={`font-bold ${isSelected ? 'text-amber-800' : 'text-gray-700'}`}>
                                                {opt.label}
                                            </span>
                                            {isSelected && (
                                                <CheckCircle size={18} className="text-amber-600 ml-auto" />
                                            )}
                                        </div>
                                        <p className="text-xs text-gray-500 leading-relaxed">{opt.description}</p>
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    {/* How It Works Info */}
                    <div className="bg-blue-50 border border-blue-200 rounded-xl p-5">
                        <div className="flex items-start space-x-3">
                            <Info size={20} className="text-blue-500 mt-0.5 flex-shrink-0" />
                            <div>
                                <h4 className="font-bold text-blue-800 mb-2">How Profile Claim Works</h4>
                                <ol className="text-sm text-blue-700 space-y-1.5 list-decimal list-inside">
                                    <li>You upload an Excel/CSV roster of legacy employees using the <strong>Legacy Imports</strong> tab.</li>
                                    <li>The employee visits the Portal and clicks <strong>"Claim Existing Profile"</strong>.</li>
                                    <li>They enter their <strong>Employee ID</strong> + <strong>ALL</strong> selected verification fields.</li>
                                    <li>If the data matches our records, they get access to a pre-filled Joining Form to complete their profile.</li>
                                    <li>Once submitted and approved, they officially appear in the <strong>Master Employee List</strong>.</li>
                                </ol>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* ─── IMPORTS TAB ─── */}
            {activeTab === 'IMPORTS' && (
                <div className="space-y-6">
                    {/* Upload Card */}
                    <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-6">
                        <h3 className="text-lg font-bold text-gray-800 mb-1">Upload Legacy Employee Roster</h3>
                        <p className="text-sm text-gray-500 mb-4">
                            Upload a CSV or Excel file containing your old employee data. Required columns: <strong>Employee ID</strong> and <strong>Full Name</strong>.
                            Optional: Phone Number, Aadhar Card No, Date of Birth, Designation, Location.
                        </p>

                        <div className="flex items-center space-x-4">
                            <label className="flex items-center space-x-2 px-5 py-3 bg-amber-600 text-white rounded-xl font-semibold text-sm cursor-pointer hover:bg-amber-700 transition-colors shadow-md">
                                {isUploading ? <Loader2 size={18} className="animate-spin" /> : <Upload size={18} />}
                                <span>{isUploading ? 'Processing...' : 'Upload CSV / Excel File'}</span>
                                <input
                                    type="file"
                                    accept=".csv,.txt,.xlsx,.xls"
                                    onChange={handleFileUpload}
                                    className="hidden"
                                    disabled={isUploading}
                                />
                            </label>

                            <Button 
                                onClick={handleDownloadTemplate} 
                                variant="secondary" 
                                className="flex items-center space-x-2 px-5 py-3 border-amber-200 text-amber-700 hover:bg-amber-50 rounded-xl font-semibold text-sm transition-colors"
                            >
                                <Download size={18} />
                                <span>Download Template</span>
                            </Button>

                            {canManageLegacySettings && imports.length > 0 && (
                                <div className="relative">
                                    {showClearConfirm ? (
                                        <div className="flex items-center space-x-2 bg-red-50 border border-red-200 rounded-xl px-4 py-2">
                                            <span className="text-sm text-red-700 font-medium">Delete ALL {imports.length} records?</span>
                                            <Button onClick={handleClearAll} variant="danger" size="sm">Yes, Clear</Button>
                                            <Button onClick={() => setShowClearConfirm(false)} variant="secondary" size="sm">Cancel</Button>
                                        </div>
                                    ) : (
                                        <Button onClick={() => setShowClearConfirm(true)} variant="secondary" className="text-red-600 border-red-200 hover:bg-red-50">
                                            <Trash2 size={16} className="mr-1" /> Clear All
                                        </Button>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Upload Result */}
                        {uploadResult && (
                            <div className={`mt-4 p-4 rounded-lg border ${uploadResult.success > 0 ? 'bg-green-50 border-green-200' : 'bg-red-50 border-red-200'}`}>
                                {uploadResult.success > 0 && (
                                    <p className="text-green-700 font-semibold flex items-center space-x-2">
                                        <CheckCircle size={18} />
                                        <span>Successfully imported {uploadResult.success} employees!</span>
                                    </p>
                                )}
                                {uploadResult.errors.length > 0 && (
                                    <div className="mt-2 space-y-1">
                                        {uploadResult.errors.map((err, i) => (
                                            <p key={i} className="text-red-600 text-sm flex items-center space-x-1">
                                                <AlertCircle size={14} />
                                                <span>{err}</span>
                                            </p>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    {/* Search & Table */}
                    {imports.length > 0 && (
                        <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                            {/* Search Bar */}
                            <div className="p-4 border-b border-gray-100">
                                <div className="relative">
                                    <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                                    <input
                                        type="text"
                                        placeholder="Search by name, Employee ID, phone, or Aadhaar..."
                                        value={searchTerm}
                                        onChange={(e) => setSearchTerm(e.target.value)}
                                        className="w-full pl-10 pr-4 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm focus:ring-2 focus:ring-amber-400 focus:border-transparent"
                                    />
                                </div>
                            </div>

                            {/* Mobile Card List (M-52) */}
                            <div className="block md:hidden divide-y divide-gray-100">
                                {filteredImports.map(imp => (
                                    <div key={imp.id} className={`p-4 space-y-2 text-xs ${imp.claimed ? 'bg-green-50/40' : ''}`}>
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="font-bold text-gray-900 break-words">{imp.fullName}</div>
                                                <div className="font-mono text-gray-600">{imp.employeeId}</div>
                                            </div>
                                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${imp.claimed ? 'bg-green-100 text-green-700' : 'bg-amber-100 text-amber-700'}`}>
                                                {imp.claimed ? 'Claimed' : 'Waiting'}
                                            </span>
                                        </div>
                                        <div className="text-gray-600 space-y-0.5">
                                            <div>Phone: {imp.phoneNumber || '—'} • DOB: {imp.dateOfBirth || '—'}</div>
                                            <div>Aadhaar: {imp.aadhaarNumber ? `****${imp.aadhaarNumber.slice(-4)}` : '—'} • {imp.designation || '—'}</div>
                                        </div>
                                        {!imp.claimed && (
                                            <div className="flex justify-end gap-2 pt-2 border-t border-gray-100">
                                                <button
                                                    onClick={() => {
                                                        setEditError(null);
                                                        setEditingImport(imp);
                                                        setEditFormData({
                                                            employeeId: imp.employeeId,
                                                            fullName: imp.fullName,
                                                            phoneNumber: imp.phoneNumber || '',
                                                            aadhaarNumber: imp.aadhaarNumber || '',
                                                            panNumber: imp.panNumber || '',
                                                            bankAccountNumber: imp.bankAccountNumber || '',
                                                            dateOfBirth: imp.dateOfBirth || '',
                                                            designation: imp.designation || '',
                                                            fatherName: imp.fatherName || '',
                                                            location: imp.location || '',
                                                        });
                                                    }}
                                                    className="p-1.5 text-amber-500 hover:bg-amber-50 rounded-lg"
                                                    title="Edit"
                                                >
                                                    <Edit2 size={16} />
                                                </button>
                                                {canManageLegacySettings && (
                                                    <button
                                                        disabled={deletingImportId !== null}
                                                        onClick={() => handleDeleteImport(imp.id)}
                                                        className="p-1.5 text-red-400 hover:bg-red-50 rounded-lg disabled:opacity-40"
                                                        title="Remove"
                                                    >
                                                        <Trash2 size={16} />
                                                    </button>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>

                            {/* Table */}
                            <div className="hidden md:block overflow-x-auto">
                                <table className="w-full text-sm">
                                    <thead className="bg-gray-50 text-gray-600 text-xs uppercase tracking-wider">
                                        <tr>
                                            <th className="px-4 py-3 text-left font-semibold">Employee ID</th>
                                            <th className="px-4 py-3 text-left font-semibold">Full Name</th>
                                            <th className="px-4 py-3 text-left font-semibold">Phone</th>
                                            <th className="px-4 py-3 text-left font-semibold">Aadhaar</th>
                                            <th className="px-4 py-3 text-left font-semibold">DOB</th>
                                            <th className="px-4 py-3 text-left font-semibold">Designation</th>
                                            <th className="px-4 py-3 text-center font-semibold">Status</th>
                                            <th className="px-4 py-3 text-center font-semibold">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-100">
                                        {filteredImports.map(imp => (
                                            <tr key={imp.id} className={`hover:bg-gray-50 transition-colors ${imp.claimed ? 'bg-green-50/50' : ''}`}>
                                                <td className="px-4 py-3 font-mono font-bold text-gray-700">{imp.employeeId}</td>
                                                <td className="px-4 py-3 font-medium text-gray-800">{imp.fullName}</td>
                                                <td className="px-4 py-3 text-gray-600">{imp.phoneNumber || '—'}</td>
                                                <td className="px-4 py-3 text-gray-600 font-mono">{imp.aadhaarNumber ? `****${imp.aadhaarNumber.slice(-4)}` : '—'}</td>
                                                <td className="px-4 py-3 text-gray-600">{imp.dateOfBirth || '—'}</td>
                                                <td className="px-4 py-3 text-gray-600">{imp.designation || '—'}</td>
                                                <td className="px-4 py-3 text-center">
                                                    {imp.claimed ? (
                                                        <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-xs font-bold bg-green-100 text-green-700">
                                                            <CheckCircle size={12} />
                                                            <span>Claimed</span>
                                                        </span>
                                                    ) : (
                                                        <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-700">
                                                            <span>Waiting</span>
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="px-4 py-3 text-center">
                                                    {!imp.claimed && (
                                                        <div className="flex items-center justify-center space-x-2">
                                                            <button
                                                                onClick={() => {
                                                                    setEditError(null);
                                                                    setEditingImport(imp);
                                                                    setEditFormData({
                                                                        employeeId: imp.employeeId,
                                                                        fullName: imp.fullName,
                                                                        phoneNumber: imp.phoneNumber || '',
                                                                        aadhaarNumber: imp.aadhaarNumber || '',
                                                                        panNumber: imp.panNumber || '',
                                                                        bankAccountNumber: imp.bankAccountNumber || '',
                                                                        dateOfBirth: imp.dateOfBirth || '',
                                                                        designation: imp.designation || '',
                                                                        fatherName: imp.fatherName || '',
                                                                        location: imp.location || '',
                                                                    });
                                                                }}
                                                                className="p-1.5 text-amber-500 hover:text-amber-700 hover:bg-amber-50 rounded-lg transition-colors"
                                                                title="Edit"
                                                            >
                                                                <Edit2 size={16} />
                                                            </button>
                                                            {canManageLegacySettings && (
                                                                <button
                                                                    disabled={deletingImportId !== null}
                                                                    onClick={() => handleDeleteImport(imp.id)}
                                                                    className="p-1.5 text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-40"
                                                                    title="Remove"
                                                                >
                                                                    <Trash2 size={16} />
                                                                </button>
                                                            )}
                                                        </div>
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>

                            {filteredImports.length === 0 && searchTerm && (
                                <div className="p-8 text-center text-gray-400">
                                    No records match "{searchTerm}"
                                </div>
                            )}
                        </div>
                    )}

                    {imports.length === 0 && (
                        <div className="bg-white rounded-xl border border-dashed border-gray-300 p-12 text-center">
                            <FileSpreadsheet size={48} className="mx-auto text-gray-300 mb-4" />
                            <h3 className="text-lg font-bold text-gray-500 mb-2">No Legacy Employees Imported</h3>
                            <p className="text-sm text-gray-400">Upload a CSV file above to get started. These records will be hidden from the Master Employee List until the employees claim and complete their profiles.</p>
                        </div>
                    )}
                </div>
            )}
            {/* ─── EDIT MODAL ─── */}
            {editingImport && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
                    <div className="bg-white rounded-2xl shadow-xl w-full max-w-xl overflow-hidden flex flex-col max-h-[90vh]">
                        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 bg-gray-50/50">
                            <div>
                                <h3 className="text-xl font-bold text-gray-800">Edit Legacy Record</h3>
                                <p className="text-sm border text-gray-500 mt-1 inline-block px-2 bg-white rounded">ID: {editingImport.employeeId}</p>
                            </div>
                            <button
                                disabled={isSaving}
                                onClick={() => { if (!isSaving) setEditingImport(null); }}
                                className="p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 rounded-xl transition-colors disabled:opacity-40"
                            >
                                <X size={20} />
                            </button>
                        </div>
                        
                        <div className="p-6 overflow-y-auto flex-1 space-y-4">
                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1 col-span-2">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Full Name *</label>
                                    <input
                                        type="text"
                                        value={editFormData.fullName || ''}
                                        onChange={e => setEditFormData({ ...editFormData, fullName: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Phone Number</label>
                                    <input
                                        type="text"
                                        value={editFormData.phoneNumber || ''}
                                        onChange={e => setEditFormData({ ...editFormData, phoneNumber: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Aadhaar (+)</label>
                                    <input
                                        type="text"
                                        value={editFormData.aadhaarNumber || ''}
                                        onChange={e => setEditFormData({ ...editFormData, aadhaarNumber: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">PAN Number</label>
                                    <input
                                        type="text"
                                        value={editFormData.panNumber || ''}
                                        onChange={e => setEditFormData({ ...editFormData, panNumber: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Bank Account</label>
                                    <input
                                        type="text"
                                        value={editFormData.bankAccountNumber || ''}
                                        onChange={e => setEditFormData({ ...editFormData, bankAccountNumber: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Date of Birth</label>
                                    <input
                                        type="text"
                                        placeholder="YYYY-MM-DD"
                                        value={editFormData.dateOfBirth || ''}
                                        onChange={e => setEditFormData({ ...editFormData, dateOfBirth: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Designation</label>
                                    <input
                                        type="text"
                                        value={editFormData.designation || ''}
                                        onChange={e => setEditFormData({ ...editFormData, designation: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Father's Name (UDF-AUD-51)</label>
                                    <input
                                        type="text"
                                        value={editFormData.fatherName || ''}
                                        onChange={e => setEditFormData({ ...editFormData, fatherName: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                                <div className="space-y-1">
                                    <label className="text-xs font-semibold text-gray-500 uppercase">Location / Unit</label>
                                    <input
                                        type="text"
                                        value={editFormData.location || ''}
                                        onChange={e => setEditFormData({ ...editFormData, location: e.target.value })}
                                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-500"
                                    />
                                </div>
                            </div>
                            <div className="text-xs text-amber-600 bg-amber-50 p-2 rounded">
                                Note: Editing here only updates the top-level searchable fields. Other custom fields from the CSV are preserved in raw data.
                            </div>
                            {editError && (
                                <div className="text-xs text-red-700 bg-red-50 border border-red-200 p-2.5 rounded">
                                    {editError}
                                </div>
                            )}
                        </div>

                        <div className="px-6 py-4 border-t border-gray-100 bg-gray-50 flex justify-end gap-3">
                            <Button variant="secondary" onClick={() => setEditingImport(null)} disabled={isSaving}>
                                Cancel
                            </Button>
                            <Button onClick={handleSaveEdit} disabled={isSaving} className="flex items-center space-x-2 bg-amber-600 text-white hover:bg-amber-700">
                                {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                                <span>Save Changes</span>
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AdminLegacySystemsPage;
