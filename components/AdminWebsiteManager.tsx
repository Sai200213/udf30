import React, { useState, useEffect, useRef } from 'react';
import { getWebsiteConfig, updateWebsiteConfig, WebsiteServiceData } from '../src/services/websiteService';
import { getBlogPosts, createBlogPost, updateBlogPost, deleteBlogPost, BlogPost } from '../src/services/blogService';
import { uploadFile } from '../src/services/storageService';
import { Edit, Trash, Plus, Globe, Settings, PlusCircle, Save, BookOpen, MapPin, Shield, CheckCircle, Info, ClipboardCheck, HelpCircle, Trophy, UserCheck, MessageSquare, Gift, ShoppingBag, Sparkles, Activity, Database, UploadCloud, Sliders, Lock, Unlock, RefreshCw } from 'lucide-react';
import { db } from '../src/firebase/config';
import { collection, getDocs, getDoc, doc, query, orderBy, where, updateDoc, setDoc, deleteDoc, deleteField, addDoc, limit, writeBatch } from 'firebase/firestore';
import { sanitizeHtml } from '../src/utils/sanitizeHtml';
import { Permission } from '../types';
import { useAuth } from '../src/context/AuthContext';
import { logSystemAction } from '../src/services/auditService';
import { subscribeToPortalConfig } from '../src/services/adminService';
import { setCachedConfig } from '../src/services/configCache';

const getFormattedImageUrl = (url?: string) => {
    if (!url) return '';
    const trimmed = url.trim();
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/')) {
        return trimmed;
    }
    return `/${trimmed}`;
};

const AdminWebsiteManager: React.FC<{ isSuperAdmin: boolean; userRole?: any; allowedSiteIds?: string[] }> = ({ isSuperAdmin, userRole, allowedSiteIds }) => {
    const { user: authUser } = useAuth();
    const [activeTab, setActiveTab] = useState<'blogs' | 'about_services' | 'contact_careers' | 'attendance' | 'quizzes' | 'rewards_rules' | 'usage_billing'>('blogs');
    const [webConfig, setWebConfig] = useState<WebsiteServiceData | null>(null);
    const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
    const scheduleTimer = (fn: () => void, ms: number) => {
        const t = setTimeout(() => {
            timersRef.current.delete(t);
            fn();
        }, ms);
        timersRef.current.add(t);
    };
    useEffect(() => {
        return () => {
            timersRef.current.forEach(clearTimeout);
            timersRef.current.clear();
        };
    }, []);

    const hasPerm = (p: Permission): boolean => {
        if (isSuperAdmin) return true;
        if (userRole?.isDisabled === true) return false;
        const overrides = (authUser as any)?.permissionOverrides;
        if (overrides && overrides[p] !== undefined) return Boolean(overrides[p]);
        return Boolean(userRole?.permissions?.includes(p));
    };
    const hasWebsiteManagePerm = isSuperAdmin || hasPerm(Permission.MANAGE_SYSTEM);
    // H-28: Align Quizzes & Rewards tabs with firestore.rules (GAMIFICATION_MANAGE)
    const hasGamificationManagePerm = hasWebsiteManagePerm || hasPerm(Permission.GAMIFICATION_MANAGE);

    // Usage & Billing States
    const [metrics, setMetrics] = useState<any>(null);
    const [loadingMetrics, setLoadingMetrics] = useState(false);
    const [portalConfig, setPortalConfig] = useState<any>(null);

    const fetchMetrics = async () => {
        setLoadingMetrics(true);
        try {
            const { httpsCallable } = await import('firebase/functions');
            const { functions } = await import('../src/firebase/config');
            const getSystemMetrics = httpsCallable(functions, 'getSystemMetrics');
            const result = await getSystemMetrics();
            setMetrics(result.data);
        } catch (err) {
            console.error("Failed to load system metrics:", err);
        } finally {
            setLoadingMetrics(false);
        }
    };

    const updatePortalConfigField = async (field: string, value: any) => {
        if (!hasWebsiteManagePerm) {
            setMessage('Permission denied: System Management permission required.');
            return;
        }
        try {
            await setDoc(doc(db, 'settings', 'portal_config'), {
                [field]: value
            }, { merge: true });
            const nextCfg = { ...(portalConfig || {}), [field]: value };
            setPortalConfig(nextCfg);
            setCachedConfig('portal_config', nextCfg as any);
            await logSystemAction('UPDATE', 'SETTINGS', `Updated portal configuration safeguard "${field}"`).catch(() => {});
            setMessage('Safeguard configuration updated successfully.');
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err: any) {
            console.error("Failed to update config field:", err);
            setMessage(`Failed to save config: ${err.message}`);
        }
    };

    const [capDraft, setCapDraft] = useState({ dbReadCap: '45000', dbWriteCap: '18000', storageCap: '4800' });
    const [savingCaps, setSavingCaps] = useState(false);

    useEffect(() => {
        if (activeTab === 'usage_billing') {
            const unsub = subscribeToPortalConfig((cfg) => {
                if (cfg) {
                    setPortalConfig(cfg);
                    setCapDraft({
                        dbReadCap: String(cfg.dbReadCap ?? 45000),
                        dbWriteCap: String(cfg.dbWriteCap ?? 18000),
                        storageCap: String(cfg.storageCap ?? 4800)
                    });
                }
            });
            fetchMetrics();
            return () => unsub();
        }
    }, [activeTab]);

    const handleSaveCaps = async () => {
        // M-40: Early busy-return guard
        if (savingCaps) return;
        if (!hasWebsiteManagePerm) {
            setMessage('Permission denied: System Management permission required.');
            return;
        }
        const readCap = Math.floor(Number(capDraft.dbReadCap));
        const writeCap = Math.floor(Number(capDraft.dbWriteCap));
        const storeCap = Math.floor(Number(capDraft.storageCap));
        if (!Number.isFinite(readCap) || readCap <= 0 || !Number.isFinite(writeCap) || writeCap <= 0 || !Number.isFinite(storeCap) || storeCap <= 0) {
            setMessage('Failed to save caps: Read, Write, and Storage caps must be positive numbers greater than 0.');
            return;
        }
        setSavingCaps(true);
        try {
            const updates = { dbReadCap: readCap, dbWriteCap: writeCap, storageCap: storeCap };
            await setDoc(doc(db, 'settings', 'portal_config'), updates, { merge: true });
            const nextCfg = { ...(portalConfig || {}), ...updates };
            setPortalConfig(nextCfg);
            setCachedConfig('portal_config', nextCfg as any);
            await logSystemAction('UPDATE', 'SETTINGS', 'Updated portal circuit-breaker caps').catch(() => {});
            setMessage('Safeguard caps saved successfully.');
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err: any) {
            console.error("Failed to save caps:", err);
            setMessage(`Failed to save caps: ${err.message}`);
        } finally {
            setSavingCaps(false);
        }
    };
    const [posts, setPosts] = useState<BlogPost[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState('');

    // Modal state for blog edit/create
    const [isBlogModalOpen, setIsBlogModalOpen] = useState(false);
    const [editingPost, setEditingPost] = useState<BlogPost | null>(null);
    const [blogTitle, setBlogTitle] = useState('');
    const [blogCategory, setBlogCategory] = useState('Guides');
    const [blogDate, setBlogDate] = useState('');
    const [blogReadTime, setBlogReadTime] = useState('');
    const [blogExcerpt, setBlogExcerpt] = useState('');
    const [blogContent, setBlogContent] = useState('');
    const [blogImageUrl, setBlogImageUrl] = useState('');
    const [blogIsPinned, setBlogIsPinned] = useState(false);
    const [blogIsPrivate, setBlogIsPrivate] = useState(false);
    const [blogEditMode, setBlogEditMode] = useState<'write' | 'preview'>('write');

    // Attendance State
    const [attendanceRecords, setAttendanceRecords] = useState<any[]>([]);
    const [searchQuery, setSearchQuery] = useState('');
    const [dateFilter, setDateFilter] = useState('');

    // Safety Quizzes State
    const [quizzes, setQuizzes] = useState<any[]>([]);
    const [isQuizModalOpen, setIsQuizModalOpen] = useState(false);
    const [editingQuiz, setEditingQuiz] = useState<any | null>(null);
    const [quizQuestionText, setQuizQuestionText] = useState('');
    const [optionA, setOptionA] = useState('');
    const [optionB, setOptionB] = useState('');
    const [optionC, setOptionC] = useState('');
    const [correctAnswer, setCorrectAnswer] = useState<'A' | 'B' | 'C'>('B');
    const [quizExplanation, setQuizExplanation] = useState('');

    // Rules State
    const [attendancePoints, setAttendancePoints] = useState<number>(5);
    const [quizPoints, setQuizPoints] = useState<number>(10);
    const [streakPoints, setStreakPoints] = useState<number>(1);
    const [rulesRewards, setRulesRewards] = useState<any[]>([
        { id: 'cap', name: 'UDF Branded Security Cap', cost: 300 },
        { id: 'bottle', name: 'Stainless Steel Water Bottle', cost: 500 },
        { id: 'jacket', name: 'Premium Warm Winter Jacket', cost: 1200 }
    ]);

    useEffect(() => {
        loadData();
    }, []);

    const loadData = async () => {
        setLoading(true);
        try {
            const [config, blogs] = await Promise.all([
                getWebsiteConfig(),
                getBlogPosts()
            ]);
            setWebConfig(config);
            setPosts(blogs);

            await Promise.all([
                loadAttendanceRecords(),
                loadQuizzes(),
                loadRules()
            ]);
        } catch (err) {
            console.error("Failed to load admin website config:", err);
        } finally {
            setLoading(false);
        }
    };

    const loadAttendanceRecords = async () => {
        try {
            const hasAttendanceScopeAll = isSuperAdmin || hasPerm(Permission.EMPLOYEES_VIEW_SCOPE_ALL) || hasPerm('MANAGE_ALL_SITES' as Permission);
            if (!hasAttendanceScopeAll && (!allowedSiteIds || allowedSiteIds.length === 0)) {
                setAttendanceRecords([]);
                return;
            }
            if (!hasAttendanceScopeAll && allowedSiteIds && allowedSiteIds.length > 0) {
                const chunks: string[][] = [];
                for (let i = 0; i < allowedSiteIds.length; i += 30) {
                    chunks.push(allowedSiteIds.slice(i, i + 30));
                }
                const snaps = await Promise.all(
                    chunks.map(chunk =>
                        getDocs(query(collection(db, 'attendance'), where('siteId', 'in', chunk), orderBy('date', 'desc'), limit(200)))
                    )
                );
                const seen = new Set<string>();
                const merged: any[] = [];
                snaps.forEach(snap => snap.docs.forEach(d => {
                    if (!seen.has(d.id)) {
                        seen.add(d.id);
                        merged.push({ id: d.id, ...d.data() });
                    }
                }));
                merged.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
                setAttendanceRecords(merged.slice(0, 200));
            } else {
                const q = query(collection(db, 'attendance'), orderBy('date', 'desc'), limit(200));
                const snap = await getDocs(q);
                const list = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                setAttendanceRecords(list);
            }
        } catch (err) {
            console.error("Failed to load attendance logs:", err);
        }
    };

    const loadQuizzes = async () => {
        try {
            const [snap, answersSnap] = await Promise.all([
                getDocs(query(collection(db, 'safety_quizzes'), orderBy('createdAt', 'desc'))),
                getDocs(collection(db, 'safety_quiz_answers')).catch(() => ({ docs: [] as any[] }))
            ]);
            const answerMap: Record<string, string> = {};
            answersSnap.docs.forEach((d: any) => {
                const ans = d.data()?.correctAnswer;
                if (ans) answerMap[d.id] = ans;
            });
            const list = snap.docs.map(d => {
                const data = d.data() as any;
                return { id: d.id, ...data, correctAnswer: answerMap[d.id] || data.correctAnswer || 'B' };
            });
            setQuizzes(list);
        } catch (err) {
            console.error("Failed to load safety quizzes:", err);
        }
    };

    const loadRules = async () => {
        try {
            const rulesRef = doc(db, 'settings', 'gamification_rules');
            const rulesSnap = await getDoc(rulesRef);
            if (rulesSnap.exists()) {
                const data = rulesSnap.data() as any;
                setAttendancePoints(data.attendancePoints ?? 5);
                setQuizPoints(data.quizPoints ?? 10);
                setStreakPoints(data.streakPoints ?? 1);
                setRulesRewards(data.rewards ?? [
                    { id: 'cap', name: 'UDF Branded Security Cap', cost: 300 },
                    { id: 'bottle', name: 'Stainless Steel Water Bottle', cost: 500 },
                    { id: 'jacket', name: 'Premium Warm Winter Jacket', cost: 1200 }
                ]);
            }
        } catch (err) {
            console.error("Failed to load point rules:", err);
        }
    };

    const handleSaveQuiz = async (e: React.FormEvent) => {
        e.preventDefault();
        if (saving) return;
        if (!hasGamificationManagePerm) {
            setMessage('Permission denied: Gamification or System Management permission required.');
            return;
        }
        setSaving(true);
        try {
            const nowIso = new Date().toISOString();
            const publicPayload: any = {
                question: quizQuestionText.trim(),
                optionA: optionA.trim(),
                optionB: optionB.trim(),
                optionC: optionC.trim(),
                explanation: quizExplanation.trim(),
                updatedAt: nowIso
            };

            // #591: Commit quiz and answer key atomically in one writeBatch; preserve createdAt on edit
            const batch = writeBatch(db);
            if (editingQuiz) {
                const quizRef = doc(db, 'safety_quizzes', editingQuiz.id);
                const ansRef = doc(db, 'safety_quiz_answers', editingQuiz.id);
                batch.update(quizRef, { ...publicPayload, correctAnswer: deleteField() });
                batch.set(ansRef, { correctAnswer, updatedAt: nowIso }, { merge: true });
                await batch.commit();
                await logSystemAction('UPDATE', 'SYSTEM', `Updated safety quiz question ${editingQuiz.id}`).catch(() => {});
            } else {
                const quizRef = doc(collection(db, 'safety_quizzes'));
                const ansRef = doc(db, 'safety_quiz_answers', quizRef.id);
                batch.set(quizRef, { ...publicPayload, createdAt: nowIso });
                batch.set(ansRef, { correctAnswer, updatedAt: nowIso }, { merge: true });
                await batch.commit();
                await logSystemAction('CREATE', 'SYSTEM', `Created safety quiz question ${quizRef.id}`).catch(() => {});
            }

            setMessage('Quiz question saved successfully!');
            await loadQuizzes();
            setIsQuizModalOpen(false);
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err: any) {
            console.error("Failed to save quiz:", err);
            setMessage(`Failed to save quiz question: ${err?.message || 'Error'}`);
        } finally {
            setSaving(false);
        }
    };

    const handleDeleteQuiz = async (id: string) => {
        if (saving) return;
        if (!hasGamificationManagePerm) {
            setMessage('Permission denied: Gamification or System Management permission required.');
            return;
        }
        if (!window.confirm("Are you sure you want to delete this safety quiz question?")) return;
        setSaving(true);
        try {
            // H-29: Atomically delete quiz and its answer key and surface errors
            const batch = writeBatch(db);
            batch.delete(doc(db, 'safety_quizzes', id));
            batch.delete(doc(db, 'safety_quiz_answers', id));
            await batch.commit();
            await logSystemAction('DELETE', 'SYSTEM', `Deleted safety quiz question ${id}`).catch(() => {});
            setMessage('Quiz question deleted successfully.');
            await loadQuizzes();
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err: any) {
            console.error("Failed to delete quiz:", err);
            setMessage(`Failed to delete quiz question: ${err?.message || 'Error'}`);
        } finally {
            setSaving(false);
        }
    };

    const handleSaveRules = async (e: React.FormEvent) => {
        e.preventDefault();
        if (saving) return;
        if (!hasGamificationManagePerm) {
            setMessage('Permission denied: Gamification or System Management permission required.');
            return;
        }
        // #567: Validate finite non-negative integer points & reward costs, and save with { merge: true }
        const attPts = Number(attendancePoints);
        const qzPts = Number(quizPoints);
        const stPts = Number(streakPoints);
        if (
            !Number.isInteger(attPts) || attPts < 0 ||
            !Number.isInteger(qzPts) || qzPts < 0 ||
            !Number.isInteger(stPts) || stPts < 0
        ) {
            setMessage('Point values must be whole numbers of 0 or higher.');
            return;
        }
        const invalidReward = rulesRewards.find(r => {
            const c = Number(r.cost);
            return !Number.isInteger(c) || c < 0;
        });
        if (invalidReward) {
            setMessage(`Invalid cost for reward "${invalidReward.name || invalidReward.id}". Use a whole number >= 0.`);
            return;
        }

        setSaving(true);
        try {
            const rulesRef = doc(db, 'settings', 'gamification_rules');
            await setDoc(rulesRef, {
                attendancePoints: attPts,
                quizPoints: qzPts,
                streakPoints: stPts,
                rewards: rulesRewards.map(r => ({ ...r, cost: Number(r.cost) }))
            }, { merge: true });
            await logSystemAction('UPDATE', 'SETTINGS', 'Updated gamification points rules and rewards catalog').catch(() => {});
            setMessage('Rules and rewards config saved successfully!');
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err: any) {
            console.error("Failed to save point rules:", err);
            setMessage(`Failed to save rules: ${err?.message || 'Error'}`);
        } finally {
            setSaving(false);
        }
    };

    const updateRewardCost = (id: string, cost: number) => {
        setRulesRewards(prev => prev.map(r => r.id === id ? { ...r, cost } : r));
    };

    const updateRewardName = (id: string, name: string) => {
        setRulesRewards(prev => prev.map(r => r.id === id ? { ...r, name } : r));
    };

    // Save Website Configuration (About, Services, Contact, Careers)
    const handleSaveConfig = async () => {
        if (!webConfig || saving) return;
        if (!hasWebsiteManagePerm) {
            setMessage('Permission denied: System Management permission required.');
            return;
        }
        setSaving(true);
        setMessage('');
        try {
            await updateWebsiteConfig(webConfig);
            await logSystemAction('UPDATE', 'SETTINGS', 'Updated public website configuration').catch(() => {});
            setMessage('Website settings updated successfully!');
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err) {
            console.error(err);
            setMessage('Failed to update settings.');
        } finally {
            setSaving(false);
        }
    };

    // Open blog post form modal (Create)
    const handleCreateBlogClick = () => {
        setEditingPost(null);
        setBlogTitle('');
        setBlogCategory('Guides');
        
        // Default today's date format for display
        const today = new Date();
        const formattedDate = today.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
        setBlogDate(formattedDate);
        setBlogReadTime('5 min read');
        setBlogExcerpt('');
        setBlogContent('');
        setBlogImageUrl('');
        setBlogIsPinned(false);
        setBlogIsPrivate(false);
        setBlogEditMode('write');
        setIsBlogModalOpen(true);
    };

    // Open blog post form modal (Edit)
    const handleEditBlogClick = (post: BlogPost) => {
        setEditingPost(post);
        setBlogTitle(post.title);
        setBlogCategory(post.category);
        setBlogDate(post.date);
        setBlogReadTime(post.readTime);
        setBlogExcerpt(post.excerpt);
        setBlogContent(post.content);
        setBlogImageUrl(post.imageUrl || '');
        setBlogIsPinned(post.isPinned || false);
        setBlogIsPrivate(post.isPrivate || false);
        setBlogEditMode('write');
        setIsBlogModalOpen(true);
    };

    // Save Blog Post (Create or Update)
    const handleSaveBlog = async (e: React.FormEvent) => {
        e.preventDefault();
        if (saving) return;
        if (!hasWebsiteManagePerm) {
            setMessage('Permission denied: System Management permission required.');
            return;
        }
        setSaving(true);
        setMessage('');
        try {
            const blogData = {
                title: blogTitle.trim(),
                category: blogCategory,
                date: blogDate.trim(),
                readTime: blogReadTime.trim(),
                excerpt: blogExcerpt.trim(),
                content: blogContent.trim(),
                imageUrl: blogImageUrl.trim(),
                isPinned: blogIsPinned,
                isPrivate: blogIsPrivate
            };

            if (editingPost) {
                await updateBlogPost(editingPost.id, blogData);
                await logSystemAction('UPDATE', 'SYSTEM', `Updated blog post "${blogData.title}" (${editingPost.id})`).catch(() => {});
                setMessage('Blog post updated successfully!');
            } else {
                const newId = await createBlogPost(blogData);
                await logSystemAction('CREATE', 'SYSTEM', `Created blog post "${blogData.title}" (${newId})`).catch(() => {});
                setMessage('Blog post published successfully!');
            }
            
            setIsBlogModalOpen(false);
            await loadData();
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err) {
            console.error(err);
            setMessage('Failed to save blog post.');
        } finally {
            setSaving(false);
        }
    };

    // Delete Blog Post
    const handleDeleteBlogClick = async (post: BlogPost) => {
        if (!hasWebsiteManagePerm) {
            setMessage('Permission denied: System Management permission required.');
            return;
        }
        if (!window.confirm(`Are you sure you want to delete "${post.title}" and remove its picture?`)) return;
        setSaving(true);
        try {
            await deleteBlogPost(post.id, post.imageUrl);
            await logSystemAction('DELETE', 'SYSTEM', `Deleted blog post "${post.title}" (${post.id})`).catch(() => {});
            setMessage('Blog post and associated picture deleted successfully.');
            await loadData();
            scheduleTimer(() => setMessage(''), 3000);
        } catch (err) {
            console.error(err);
            setMessage('Failed to delete blog post.');
        } finally {
            setSaving(false);
        }
    };

    const insertTextAtCursor = (textToInsert: string) => {
        const textarea = document.getElementById('blog-content-textarea') as HTMLTextAreaElement;
        if (!textarea) {
            // Fallback if textarea is not in DOM
            setBlogContent(prev => prev + textToInsert);
            return;
        }

        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const currentContent = blogContent;

        const newContent = currentContent.substring(0, start) + textToInsert + currentContent.substring(end);
        setBlogContent(newContent);

        scheduleTimer(() => {
            textarea.focus();
            textarea.setSelectionRange(start + textToInsert.length, start + textToInsert.length);
        }, 10);
    };

    const wrapTextAtCursor = (openTag: string, closeTag: string) => {
        const textarea = document.getElementById('blog-content-textarea') as HTMLTextAreaElement;
        if (!textarea) {
            // Fallback if textarea is not in DOM
            setBlogContent(prev => prev + openTag + 'text' + closeTag);
            return;
        }

        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const currentContent = blogContent;
        const selectedText = currentContent.substring(start, end);

        const textToInsert = `${openTag}${selectedText || 'text'}${closeTag}`;
        const newContent = currentContent.substring(0, start) + textToInsert + currentContent.substring(end);
        setBlogContent(newContent);

        scheduleTimer(() => {
            textarea.focus();
            textarea.setSelectionRange(start + openTag.length, start + openTag.length + (selectedText || 'text').length);
        }, 10);
    };

    // Helper to update website configuration fields nested or lists
    const updateConfigField = (field: keyof WebsiteServiceData, value: any) => {
        if (!webConfig) return;
        setWebConfig({
            ...webConfig,
            [field]: value
        });
    };

    // Services list helpers
    const handleServiceChange = (index: number, field: string, value: string) => {
        if (!webConfig) return;
        const list = [...webConfig.services];
        list[index] = { ...list[index], [field]: value };
        updateConfigField('services', list);
    };

    const handleAddService = () => {
        if (!webConfig) return;
        const newService = {
            id: `srv-${Date.now()}`,
            title: 'New Service Title',
            description: 'Enter service description details here.',
            icon: 'Shield'
        };
        updateConfigField('services', [...webConfig.services, newService]);
    };

    const handleRemoveService = (index: number) => {
        if (!webConfig) return;
        const list = webConfig.services.filter((_, i) => i !== index);
        updateConfigField('services', list);
    };

    // Careers benefits list helpers
    const handleBenefitChange = (index: number, value: string) => {
        if (!webConfig) return;
        const list = [...webConfig.careersBenefits];
        list[index] = value;
        updateConfigField('careersBenefits', list);
    };

    const handleAddBenefit = () => {
        if (!webConfig) return;
        updateConfigField('careersBenefits', [...webConfig.careersBenefits, '']);
    };

    const handleRemoveBenefit = (index: number) => {
        if (!webConfig) return;
        const list = webConfig.careersBenefits.filter((_, i) => i !== index);
        updateConfigField('careersBenefits', list);
    };

    if (loading) {
        return (
            <div className="flex justify-center items-center py-24">
                <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600"></div>
            </div>
        );
    }

    return (
        <div className="space-y-6 font-sans">
            {/* Top Status Notification Banner */}
            {message && (
                <div className={`p-4 rounded-2xl text-sm font-bold flex items-center gap-2 shadow-sm transition-all ${
                    message.includes('success') || message.includes('published') || message.includes('deleted')
                        ? 'bg-green-50 text-green-800 border border-green-200'
                        : 'bg-red-50 text-red-800 border border-red-200'
                }`}>
                    <Info size={16} />
                    <span>{message}</span>
                </div>
            )}

            {/* Layout Header */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-white p-6 border rounded-2xl shadow-sm">
                <div>
                    <h2 className="text-xl font-bold text-slate-800 flex items-center gap-2">
                        <Globe className="text-blue-600 h-5 w-5" /> Website Content & Blogs Manager
                    </h2>
                    <p className="text-xs text-slate-500 font-semibold mt-1">Manage public landing pages, security services, careers info, and blog posts.</p>
                </div>
                {(activeTab === 'about_services' || activeTab === 'contact_careers') && (
                    <button
                        onClick={handleSaveConfig}
                        disabled={saving}
                        className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 px-6 rounded-xl text-xs flex items-center gap-1.5 shadow-sm transition-all"
                    >
                        <Save size={14} /> {saving ? 'Saving...' : 'Save Public Layouts'}
                    </button>
                )}
            </div>

            {/* Menu Tabs */}
            <div className="flex border-b border-slate-200 gap-1 overflow-x-auto">
                <button
                    onClick={() => setActiveTab('blogs')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'blogs' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    Blog Post Scheduler
                </button>
                <button
                    onClick={() => setActiveTab('about_services')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'about_services' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    About Us & Services
                </button>
                <button
                    onClick={() => setActiveTab('contact_careers')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'contact_careers' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    Contact & Careers
                </button>
                <button
                    onClick={() => setActiveTab('attendance')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'attendance' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    Attendance Logs
                </button>
                <button
                    onClick={() => setActiveTab('quizzes')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'quizzes' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    Safety Quizzes
                </button>
                <button
                    onClick={() => setActiveTab('rewards_rules')}
                    className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                        activeTab === 'rewards_rules' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                    }`}
                >
                    Gamification & Rules
                </button>
                {isSuperAdmin && (
                    <button
                        onClick={() => setActiveTab('usage_billing')}
                        className={`pb-3 px-5 text-sm font-bold whitespace-nowrap border-b-2 transition-all ${
                            activeTab === 'usage_billing' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                        }`}
                    >
                        Usage & Billing
                    </button>
                )}
            </div>

            {/* Tab 1: Blogs posts management */}
            {activeTab === 'blogs' && (
                <div className="bg-white border rounded-2xl p-6 shadow-sm">
                    <div className="flex justify-between items-center mb-6">
                        <div>
                            <h3 className="text-base font-bold text-slate-800">Public Blog Posts</h3>
                            <p className="text-xs text-slate-500 mt-0.5">Roster of articles displayed on the homepage.</p>
                        </div>
                        <button
                            onClick={handleCreateBlogClick}
                            className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded-xl text-xs flex items-center gap-1 shadow-sm transition-all"
                        >
                            <PlusCircle size={14} /> Add Blog Post
                        </button>
                    </div>

                    {/* Mobile Card List (M-52) */}
                    <div className="block md:hidden space-y-2.5">
                        {posts.length === 0 ? (
                            <div className="p-8 text-center text-slate-400 text-xs">No blog posts found.</div>
                        ) : (
                            posts.map(post => (
                                <div key={post.id} className="border border-slate-200 rounded-xl p-3.5 space-y-2 text-xs">
                                    <div className="font-bold text-slate-900 break-words">{post.title}</div>
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="bg-blue-50 text-blue-700 font-bold px-2 py-0.5 rounded-md text-[10px]">{post.category}</span>
                                            <span className="text-slate-500 font-semibold">{post.date}</span>
                                            <span className="text-slate-400">{post.readTime}</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <button onClick={() => handleEditBlogClick(post)} className="p-1 text-slate-400 hover:text-blue-600" title="Edit Post"><Edit size={16} /></button>
                                            <button onClick={() => handleDeleteBlogClick(post)} className="p-1 text-slate-400 hover:text-red-500" title="Delete Post"><Trash size={16} /></button>
                                        </div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>

                    <div className="hidden md:block overflow-x-auto">
                        <table className="min-w-full text-left text-xs border-collapse">
                            <thead>
                                <tr className="border-b bg-slate-50 text-slate-500 font-bold uppercase tracking-wider">
                                    <th className="p-3">Title</th>
                                    <th className="p-3">Category</th>
                                    <th className="p-3">Date</th>
                                    <th className="p-3">Read Time</th>
                                    <th className="p-3 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {posts.length === 0 ? (
                                    <tr>
                                        <td colSpan={5} className="p-8 text-center text-slate-400">No blog posts found.</td>
                                    </tr>
                                ) : (
                                    posts.map(post => (
                                        <tr key={post.id} className="border-b hover:bg-slate-50/50">
                                            <td className="p-3 font-bold text-slate-900 truncate max-w-xs">{post.title}</td>
                                            <td className="p-3">
                                                <span className="bg-blue-50 text-blue-700 font-bold px-2 py-0.5 rounded-md text-[10px]">
                                                    {post.category}
                                                </span>
                                            </td>
                                            <td className="p-3 text-slate-500 font-semibold">{post.date}</td>
                                            <td className="p-3 text-slate-500 font-semibold">{post.readTime}</td>
                                            <td className="p-3 text-right space-x-2">
                                                <button
                                                    onClick={() => handleEditBlogClick(post)}
                                                    className="p-1 text-slate-400 hover:text-blue-600 transition-colors"
                                                    title="Edit Post"
                                                >
                                                    <Edit size={16} />
                                                </button>
                                                <button
                                                    onClick={() => handleDeleteBlogClick(post)}
                                                    className="p-1 text-slate-400 hover:text-red-500 transition-colors"
                                                    title="Delete Post"
                                                >
                                                    <Trash size={16} />
                                                </button>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Tab 2: About & Services Details */}
            {activeTab === 'about_services' && webConfig && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    {/* About Us Card */}
                    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-4">
                        <h3 className="text-base font-bold text-slate-800 border-b pb-2 mb-2 flex items-center gap-1.5">
                            <BookOpen size={16} className="text-blue-600" /> About Company Text
                        </h3>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Intro/Banner Title</label>
                            <input
                                type="text"
                                value={webConfig.aboutIntroTitle}
                                onChange={(e) => updateConfigField('aboutIntroTitle', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold text-slate-800"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Company Story (Paragraph 1)</label>
                            <textarea
                                value={webConfig.aboutStoryText1}
                                onChange={(e) => updateConfigField('aboutStoryText1', e.target.value)}
                                rows={4}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-700"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Company Story (Paragraph 2)</label>
                            <textarea
                                value={webConfig.aboutStoryText2}
                                onChange={(e) => updateConfigField('aboutStoryText2', e.target.value)}
                                rows={4}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-700"
                            />
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Active Guards Stat</label>
                                <input
                                    type="number"
                                    value={webConfig.aboutActiveOfficersCount}
                                    onChange={(e) => updateConfigField('aboutActiveOfficersCount', parseInt(e.target.value) || 0)}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Secured Sites Stat</label>
                                <input
                                    type="number"
                                    value={webConfig.aboutSecuredSitesCount}
                                    onChange={(e) => updateConfigField('aboutSecuredSitesCount', parseInt(e.target.value) || 0)}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                                />
                            </div>
                        </div>
                    </div>

                    {/* Security Services Card */}
                    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-4">
                        <div className="flex justify-between items-center border-b pb-2 mb-2">
                            <h3 className="text-base font-bold text-slate-800 flex items-center gap-1.5">
                                <Shield size={16} className="text-blue-600" /> Dynamic Services List
                            </h3>
                            <button
                                onClick={handleAddService}
                                className="text-blue-600 hover:text-blue-700 text-xs font-bold flex items-center gap-0.5"
                            >
                                <Plus size={14} /> Add Service
                            </button>
                        </div>

                        <div className="space-y-4 max-h-[450px] overflow-y-auto pr-2">
                            {webConfig.services.map((srv, idx) => (
                                <div key={srv.id} className="border border-slate-100 rounded-xl p-4 bg-slate-50/50 space-y-3 relative">
                                    <button
                                        onClick={() => handleRemoveService(idx)}
                                        className="absolute top-2 right-2 text-slate-400 hover:text-red-500 text-xs"
                                        title="Remove Service"
                                    >
                                        <Trash size={14} />
                                    </button>
                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                        <div className="col-span-2">
                                            <label className="block text-[9px] font-bold text-slate-500 uppercase tracking-wider mb-0.5">Service Title</label>
                                            <input
                                                type="text"
                                                value={srv.title}
                                                onChange={(e) => handleServiceChange(idx, 'title', e.target.value)}
                                                className="w-full px-2 py-1 text-xs border rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 font-bold"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-[9px] font-bold text-slate-500 uppercase tracking-wider mb-0.5">Icon ID</label>
                                            <select
                                                value={srv.icon}
                                                onChange={(e) => handleServiceChange(idx, 'icon', e.target.value)}
                                                className="w-full px-2 py-1 text-xs border rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                                            >
                                                <option value="Shield">Shield</option>
                                                <option value="Eye">Eye / CCTV</option>
                                                <option value="Users">Users / Patrol</option>
                                                <option value="ShieldCheck">Checked Shield</option>
                                                <option value="Award">Award</option>
                                            </select>
                                        </div>
                                    </div>
                                    <div>
                                        <label className="block text-[9px] font-bold text-slate-500 uppercase tracking-wider mb-0.5">Description Summary</label>
                                        <textarea
                                            value={srv.description}
                                            onChange={(e) => handleServiceChange(idx, 'description', e.target.value)}
                                            rows={2}
                                            className="w-full px-2 py-1 text-xs border rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 text-slate-600"
                                        />
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}

            {/* Tab 3: Contact & Careers Pitch */}
            {activeTab === 'contact_careers' && webConfig && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    {/* Contact Details Card */}
                    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-4">
                        <h3 className="text-base font-bold text-slate-800 border-b pb-2 mb-2 flex items-center gap-1.5">
                            <MapPin size={16} className="text-blue-600" /> Contact Coordinates
                        </h3>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Corporate Office Address</label>
                            <textarea
                                value={webConfig.contactAddress}
                                onChange={(e) => updateConfigField('contactAddress', e.target.value)}
                                rows={3}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Support Hotline Phone</label>
                            <input
                                type="text"
                                value={webConfig.contactPhone}
                                onChange={(e) => updateConfigField('contactPhone', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Official Inquiry Email</label>
                            <input
                                type="email"
                                value={webConfig.contactEmail}
                                onChange={(e) => updateConfigField('contactEmail', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                            />
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Weekdays Hours</label>
                                <input
                                    type="text"
                                    value={webConfig.contactHoursWeekdays}
                                    onChange={(e) => updateConfigField('contactHoursWeekdays', e.target.value)}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Sunday Status</label>
                                <input
                                    type="text"
                                    value={webConfig.contactHoursSunday}
                                    onChange={(e) => updateConfigField('contactHoursSunday', e.target.value)}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                                />
                            </div>
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Legal Policies Effective Date (Privacy & Terms)</label>
                            <input
                                type="text"
                                value={webConfig.legalEffectiveDate || ''}
                                placeholder="June 29, 2026"
                                onChange={(e) => updateConfigField('legalEffectiveDate', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-800"
                            />
                        </div>
                    </div>

                    {/* Careers Page Text Details */}
                    <div className="bg-white border rounded-2xl p-6 shadow-sm space-y-4">
                        <h3 className="text-base font-bold text-slate-800 border-b pb-2 mb-2 flex items-center gap-1.5">
                            <PlusCircle size={16} className="text-blue-600" /> Careers Pitch & Benefits
                        </h3>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Careers Title Banner</label>
                            <input
                                type="text"
                                value={webConfig.careersTitle}
                                onChange={(e) => updateConfigField('careersTitle', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold text-slate-800"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Careers Subtitle</label>
                            <input
                                type="text"
                                value={webConfig.careersSubtitle}
                                onChange={(e) => updateConfigField('careersSubtitle', e.target.value)}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-700"
                            />
                        </div>
                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Careers Pitch/Intro Paragraph</label>
                            <textarea
                                value={webConfig.careersPitch}
                                onChange={(e) => updateConfigField('careersPitch', e.target.value)}
                                rows={3}
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-700"
                            />
                        </div>

                        {/* Benefits list editing */}
                        <div className="space-y-2">
                            <div className="flex justify-between items-center">
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider">Careers Benefits Bullet List</label>
                                <button
                                    onClick={handleAddBenefit}
                                    className="text-blue-600 hover:text-blue-700 text-xs font-bold flex items-center gap-0.5"
                                >
                                    <Plus size={12} /> Add Bullet
                                </button>
                            </div>
                            <div className="space-y-2 max-h-[180px] overflow-y-auto pr-1">
                                {webConfig.careersBenefits.map((benefit, idx) => (
                                    <div key={idx} className="flex items-center space-x-2">
                                        <CheckCircle size={14} className="text-emerald-500 flex-shrink-0" />
                                        <input
                                            type="text"
                                            value={benefit}
                                            onChange={(e) => handleBenefitChange(idx, e.target.value)}
                                            placeholder="Enter benefit description..."
                                            className="w-full px-2.5 py-1.5 text-xs border rounded-lg bg-slate-50 focus:bg-white focus:outline-none"
                                        />
                                        <button
                                            onClick={() => handleRemoveBenefit(idx)}
                                            className="text-slate-400 hover:text-red-500 flex-shrink-0"
                                            title="Remove Bullet"
                                        >
                                            <Trash size={14} />
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Attendance Logs */}
            {activeTab === 'attendance' && (
                <div className="bg-white border rounded-2xl p-6 shadow-sm">
                    <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-6">
                        <div>
                            <h3 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                <ClipboardCheck className="text-emerald-600 h-5 w-5" /> Attendance Logs
                            </h3>
                            <p className="text-xs text-slate-500 mt-0.5">Track field officer check-ins and feedback.</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
                            <input
                                type="text"
                                placeholder="Search Name or ID..."
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                className="px-3 py-1.5 border border-slate-200 rounded-xl text-xs bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                            />
                            <input
                                type="date"
                                value={dateFilter}
                                onChange={(e) => setDateFilter(e.target.value)}
                                className="px-3 py-1.5 border border-slate-200 rounded-xl text-xs bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                            />
                        </div>
                    </div>

                    {/* Mobile Card List (M-52) */}
                    <div className="block md:hidden space-y-2.5">
                        {attendanceRecords.length === 0 ? (
                            <div className="p-8 text-center text-slate-400 text-xs">No attendance logs found.</div>
                        ) : (
                            attendanceRecords
                                .filter(r => {
                                    const matchesSearch = !searchQuery ||
                                        r.userName?.toLowerCase().includes(searchQuery.toLowerCase()) ||
                                        r.userId?.toLowerCase().includes(searchQuery.toLowerCase());
                                    const matchesDate = !dateFilter || r.date === dateFilter;
                                    return matchesSearch && matchesDate;
                                })
                                .map((r) => (
                                    <div key={r.id} className="border border-slate-200 rounded-xl p-3.5 space-y-1.5 text-xs">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="font-bold text-slate-800 break-words">{r.userName || 'Employee'} ({r.userId})</span>
                                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${r.status === 'P' ? 'bg-emerald-50 text-emerald-700' : r.status === 'W/O' ? 'bg-blue-50 text-blue-700' : 'bg-red-50 text-red-700'}`}>
                                                {r.status === 'P' ? 'Present' : r.status === 'W/O' ? 'Weekly Off' : 'Absent'}
                                            </span>
                                        </div>
                                        <div className="text-slate-500 font-semibold">{r.date}</div>
                                        {r.idea && <div className="text-slate-600 italic">{r.idea}</div>}
                                    </div>
                                ))
                        )}
                    </div>

                    <div className="hidden md:block overflow-x-auto">
                        <table className="min-w-full text-left text-xs border-collapse">
                            <thead>
                                <tr className="border-b bg-slate-50 text-slate-500 font-bold uppercase tracking-wider">
                                    <th className="p-3">Check-in Date</th>
                                    <th className="p-3">Employee Name</th>
                                    <th className="p-3">Status</th>
                                    <th className="p-3">Feedback Comments / Ideas</th>
                                </tr>
                            </thead>
                            <tbody>
                                {attendanceRecords.length === 0 ? (
                                    <tr>
                                        <td colSpan={4} className="p-8 text-center text-slate-400">No attendance logs found.</td>
                                    </tr>
                                ) : (
                                    attendanceRecords
                                        .filter(r => {
                                            const matchesSearch = !searchQuery || 
                                                r.userName?.toLowerCase().includes(searchQuery.toLowerCase()) || 
                                                r.userId?.toLowerCase().includes(searchQuery.toLowerCase());
                                            const matchesDate = !dateFilter || r.date === dateFilter;
                                            return matchesSearch && matchesDate;
                                        })
                                        .map((r) => (
                                            <tr key={r.id} className="border-b hover:bg-slate-50/50">
                                                <td className="p-3 text-slate-500 font-semibold whitespace-nowrap">{r.date}</td>
                                                <td className="p-3 font-bold text-slate-800">{r.userName || 'Employee'} (ID: {r.userId})</td>
                                                <td className="p-3">
                                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                                        r.status === 'P' ? 'bg-emerald-50 text-emerald-700' :
                                                        r.status === 'W/O' ? 'bg-blue-50 text-blue-700' : 'bg-red-50 text-red-700'
                                                    }`}>
                                                        {r.status === 'P' ? 'Present' : r.status === 'W/O' ? 'Weekly Off' : 'Absent'}
                                                    </span>
                                                </td>
                                                <td className="p-3 text-slate-600 font-semibold italic">{r.idea || '-'}</td>
                                            </tr>
                                        ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Tab 6: Safety Quizzes */}
            {activeTab === 'quizzes' && (
                <div className="bg-white border rounded-2xl p-6 shadow-sm">
                    <div className="flex justify-between items-center mb-6">
                        <div>
                            <h3 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                <HelpCircle className="text-blue-600 h-5 w-5" /> Safety Quiz Scheduler
                            </h3>
                            <p className="text-xs text-slate-500 mt-0.5">Manage daily quiz questions displayed to guards.</p>
                        </div>
                        <button
                            onClick={() => {
                                setEditingQuiz(null);
                                setQuizQuestionText('');
                                setOptionA('');
                                setOptionB('');
                                setOptionC('');
                                setCorrectAnswer('B');
                                setQuizExplanation('');
                                setIsQuizModalOpen(true);
                            }}
                            className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded-xl text-xs flex items-center gap-1 shadow-sm transition-all"
                        >
                            <PlusCircle size={14} /> Add Quiz Question
                        </button>
                    </div>

                    {/* Mobile Card List (M-52) */}
                    <div className="block md:hidden space-y-2.5">
                        {quizzes.length === 0 ? (
                            <div className="p-8 text-center text-slate-400 text-xs">No custom quiz questions found. Displaying system default question.</div>
                        ) : (
                            quizzes.map((q) => (
                                <div key={q.id} className="border border-slate-200 rounded-xl p-3.5 space-y-2 text-xs">
                                    <div className="font-bold text-slate-800 break-words">{q.question}</div>
                                    <div className="space-y-0.5 text-slate-500">
                                        <div>A. {q.optionA}</div>
                                        <div>B. {q.optionB}</div>
                                        <div>C. {q.optionC}</div>
                                    </div>
                                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100">
                                        <span className="bg-emerald-50 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-md font-extrabold text-[10px]">Option {q.correctAnswer}</span>
                                        <div className="flex items-center gap-2">
                                            <button
                                                onClick={() => {
                                                    setEditingQuiz(q);
                                                    setQuizQuestionText(q.question);
                                                    setOptionA(q.optionA);
                                                    setOptionB(q.optionB);
                                                    setOptionC(q.optionC);
                                                    setCorrectAnswer(q.correctAnswer);
                                                    setQuizExplanation(q.explanation || '');
                                                    setIsQuizModalOpen(true);
                                                }}
                                                className="p-1 text-slate-400 hover:text-blue-600"
                                                title="Edit Quiz"
                                            >
                                                <Edit size={16} />
                                            </button>
                                            <button onClick={() => handleDeleteQuiz(q.id)} className="p-1 text-slate-400 hover:text-red-500" title="Delete Quiz"><Trash size={16} /></button>
                                        </div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>

                    <div className="hidden md:block overflow-x-auto">
                        <table className="min-w-full text-left text-xs border-collapse">
                            <thead>
                                <tr className="border-b bg-slate-50 text-slate-500 font-bold uppercase tracking-wider">
                                    <th className="p-3">Quiz Question</th>
                                    <th className="p-3">Options (A / B / C)</th>
                                    <th className="p-3">Correct Answer</th>
                                    <th className="p-3 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {quizzes.length === 0 ? (
                                    <tr>
                                        <td colSpan={4} className="p-8 text-center text-slate-400">
                                            No custom quiz questions found. Displaying system default question.
                                        </td>
                                    </tr>
                                ) : (
                                    quizzes.map((q) => (
                                        <tr key={q.id} className="border-b hover:bg-slate-50/50">
                                            <td className="p-3 font-bold text-slate-800 max-w-sm">
                                                <div>{q.question}</div>
                                                <div className="text-[10px] text-slate-400 font-semibold italic mt-1">{q.explanation}</div>
                                            </td>
                                            <td className="p-3 space-y-0.5 text-slate-500">
                                                <div>A. {q.optionA}</div>
                                                <div>B. {q.optionB}</div>
                                                <div>C. {q.optionC}</div>
                                            </td>
                                            <td className="p-3 text-center">
                                                <span className="bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-1 rounded-md font-extrabold text-[10px]">
                                                    Option {q.correctAnswer}
                                                </span>
                                            </td>
                                            <td className="p-3 text-right space-x-2 whitespace-nowrap">
                                                <button
                                                    onClick={() => {
                                                        setEditingQuiz(q);
                                                        setQuizQuestionText(q.question);
                                                        setOptionA(q.optionA);
                                                        setOptionB(q.optionB);
                                                        setOptionC(q.optionC);
                                                        setCorrectAnswer(q.correctAnswer);
                                                        setQuizExplanation(q.explanation || '');
                                                        setIsQuizModalOpen(true);
                                                    }}
                                                    className="p-1 text-slate-400 hover:text-blue-600 transition-colors"
                                                    title="Edit Quiz"
                                                >
                                                    <Edit size={16} />
                                                </button>
                                                <button
                                                    onClick={() => handleDeleteQuiz(q.id)}
                                                    className="p-1 text-slate-400 hover:text-red-500 transition-colors"
                                                    title="Delete Quiz"
                                                >
                                                    <Trash size={16} />
                                                </button>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Tab 7: Gamification Rules */}
            {activeTab === 'rewards_rules' && (
                <div className="bg-white border rounded-2xl p-6 shadow-sm">
                    <form onSubmit={handleSaveRules} className="space-y-6">
                        <div className="border-b pb-3 flex justify-between items-center">
                            <div>
                                <h3 className="text-base font-bold text-slate-800 flex items-center gap-2">
                                    <Trophy className="text-amber-500 h-5 w-5" /> Gamification & Point Rules
                                </h3>
                                <p className="text-xs text-slate-500 mt-0.5">Configure point payouts for daily activities and adjust store item costs.</p>
                            </div>
                            <button
                                type="submit"
                                disabled={saving}
                                className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 px-6 rounded-xl text-xs flex items-center gap-1.5 shadow-sm transition-all"
                            >
                                <Save size={14} /> {saving ? 'Saving...' : 'Save Rules & Store'}
                            </button>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                            {/* Points configuration */}
                            <div className="bg-slate-50 p-5 rounded-2xl border border-slate-100 space-y-4">
                                <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider border-b pb-2 flex items-center gap-1.5">
                                    <Settings size={14} className="text-slate-500" /> Point Payout Structure
                                </h4>
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                        Shift Attendance Payout (Check-in)
                                    </label>
                                    <div className="flex items-center space-x-2">
                                        <input
                                            type="number"
                                            value={attendancePoints}
                                            onChange={(e) => setAttendancePoints(Number(e.target.value))}
                                            required
                                            min={0}
                                            className="w-24 px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                        />
                                        <span className="text-xs font-semibold text-slate-500">Points per day</span>
                                    </div>
                                    <p className="text-[10px] text-slate-400 mt-1">Given to guards when they check in as "Present".</p>
                                </div>
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                        Daily Safety Quiz Payout (Correct Answer)
                                    </label>
                                    <div className="flex items-center space-x-2">
                                        <input
                                            type="number"
                                            value={quizPoints}
                                            onChange={(e) => setQuizPoints(Number(e.target.value))}
                                            required
                                            min={0}
                                            className="w-24 px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                        />
                                        <span className="text-xs font-semibold text-slate-500">Points per day</span>
                                    </div>
                                    <p className="text-[10px] text-slate-400 mt-1">Given to guards when they answer the safety quiz correctly.</p>
                                </div>
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                        Daily Login/Visit Streak Payout
                                    </label>
                                    <div className="flex items-center space-x-2">
                                        <input
                                            type="number"
                                            value={streakPoints}
                                            onChange={(e) => setStreakPoints(Number(e.target.value))}
                                            required
                                            min={0}
                                            className="w-24 px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                        />
                                        <span className="text-xs font-semibold text-slate-500">Points per day</span>
                                    </div>
                                    <p className="text-[10px] text-slate-400 mt-1">Given to guards when they visit the portal keeping their streak active.</p>
                                </div>
                            </div>

                            {/* Rewards Cost configuration */}
                            <div className="bg-slate-50 p-5 rounded-2xl border border-slate-100 space-y-4">
                                <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider border-b pb-2 flex items-center gap-1.5">
                                    <Gift size={14} className="text-slate-500" /> Reward Store Costs
                                </h4>
                                <div className="space-y-3">
                                    {rulesRewards.map((reward) => (
                                        <div key={reward.id} className="space-y-1 bg-white p-3 border rounded-xl shadow-sm">
                                            <div className="flex justify-between items-center">
                                                <input
                                                    type="text"
                                                    value={reward.name}
                                                    onChange={(e) => updateRewardName(reward.id, e.target.value)}
                                                    className="text-xs font-bold text-slate-800 bg-transparent border-b border-transparent focus:border-slate-300 focus:outline-none py-0.5 w-full"
                                                />
                                                <span className="text-[10px] text-slate-400 font-bold uppercase whitespace-nowrap ml-2">{reward.id}</span>
                                            </div>
                                            <div className="flex items-center space-x-2 mt-1">
                                                <input
                                                    type="number"
                                                    value={reward.cost}
                                                    onChange={(e) => updateRewardCost(reward.id, Number(e.target.value))}
                                                    required
                                                    min={0}
                                                    className="w-20 px-2 py-1 text-xs border rounded-lg bg-slate-50 focus:bg-white focus:outline-none font-bold"
                                                />
                                                <span className="text-[10px] font-bold text-slate-500">points cost</span>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>
                    </form>
                </div>
            )}

            {activeTab === 'usage_billing' && isSuperAdmin && (
                <div className="bg-white rounded-3xl p-6 border border-slate-100 shadow-sm space-y-6">
                    <div className="flex justify-between items-center border-b pb-4">
                        <div>
                            <h2 className="text-base font-extrabold text-slate-800 flex items-center gap-2">
                                <Activity className="text-blue-600 animate-pulse" size={18} />
                                Usage & Billing Control Center
                            </h2>
                            <p className="text-[10px] text-slate-500 font-bold uppercase tracking-wider mt-0.5">
                                Real-Time GCP Stackdriver Metrics & Budget Limits
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={fetchMetrics}
                            disabled={loadingMetrics}
                            className="flex items-center gap-1.5 px-4 py-2 text-xs font-bold bg-slate-50 border rounded-xl hover:bg-slate-100 transition-colors shadow-sm"
                        >
                            <RefreshCw size={12} className={loadingMetrics ? "animate-spin" : ""} />
                            {loadingMetrics ? 'Refreshing...' : 'Refresh Metrics'}
                        </button>
                    </div>

                    {/* Alert Banners */}
                    {portalConfig?.manualEmergencyLock && (
                        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-2xl flex items-center gap-3 text-xs font-bold animate-pulse">
                            <span className="text-xl">🚨</span>
                            <div>
                                <p className="uppercase tracking-wider text-[10px]">Active Status: Locked</p>
                                <p className="font-semibold text-red-600">The database is manually LOCKED. All guest and employee requests are blocked.</p>
                            </div>
                        </div>
                    )}
                    {!portalConfig?.manualEmergencyLock && (portalConfig?.manualReadOnly || portalConfig?.blockWritesOnLimit) && (
                        <div className="bg-amber-50 border border-amber-200 text-amber-700 px-4 py-3 rounded-2xl flex items-center gap-3 text-xs font-bold">
                            <span className="text-xl">⚠️</span>
                            <div>
                                <p className="uppercase tracking-wider text-[10px]">Active Status: Read-Only</p>
                                <p className="font-semibold text-amber-600">The database is in READ-ONLY mode. Modifications are blocked.</p>
                            </div>
                        </div>
                    )}

                    {/* Metrics Grid */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        
                        {/* CARD 1: Firestore Operations */}
                        <div className="border rounded-2xl p-5 space-y-4 shadow-sm">
                            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5 border-b pb-2">
                                <Database size={14} className="text-blue-500" /> Firestore Operations
                            </h3>
                            <div className="space-y-3">
                                {/* Reads Progress */}
                                <div>
                                    <div className="flex justify-between text-xs font-bold text-slate-600 mb-1">
                                        <span>Reads (Daily)</span>
                                        <span>{metrics?.reads || 0} / {portalConfig?.dbReadCap || 45000}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2">
                                        <div 
                                            className={`h-2 rounded-full transition-all ${
                                                ((metrics?.reads || 0) / (portalConfig?.dbReadCap || 45000)) >= 1 ? 'bg-red-500' :
                                                ((metrics?.reads || 0) / (portalConfig?.dbReadCap || 45000)) >= 0.8 ? 'bg-amber-500' : 'bg-blue-500'
                                            }`}
                                            style={{ width: `${Math.min(100, (((metrics?.reads || 0) / (portalConfig?.dbReadCap || 45000)) * 100))}%` }}
                                        ></div>
                                    </div>
                                </div>
                                {/* Writes Progress */}
                                <div>
                                    <div className="flex justify-between text-xs font-bold text-slate-600 mb-1">
                                        <span>Writes (Daily)</span>
                                        <span>{metrics?.writes || 0} / {portalConfig?.dbWriteCap || 18000}</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2">
                                        <div 
                                            className={`h-2 rounded-full transition-all ${
                                                ((metrics?.writes || 0) / (portalConfig?.dbWriteCap || 18000)) >= 1 ? 'bg-red-500' :
                                                ((metrics?.writes || 0) / (portalConfig?.dbWriteCap || 18000)) >= 0.8 ? 'bg-amber-500' : 'bg-green-500'
                                            }`}
                                            style={{ width: `${Math.min(100, (((metrics?.writes || 0) / (portalConfig?.dbWriteCap || 18000)) * 100))}%` }}
                                        ></div>
                                    </div>
                                </div>
                                {/* Deletes */}
                                <div className="flex justify-between text-xs font-semibold text-slate-500 pt-1">
                                    <span>Deletes (Daily):</span>
                                    <span className="font-bold text-slate-700">{metrics?.deletes || 0}</span>
                                </div>
                            </div>
                        </div>

                        {/* CARD 2: Storage & Egress */}
                        <div className="border rounded-2xl p-5 space-y-4 shadow-sm">
                            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5 border-b pb-2">
                                <UploadCloud size={14} className="text-emerald-500" /> Cloud Storage
                            </h3>
                            <div className="space-y-3">
                                {/* Size Progress */}
                                <div>
                                    <div className="flex justify-between text-xs font-bold text-slate-600 mb-1">
                                        <span>Storage Space (Total)</span>
                                        <span>{((metrics?.storageBytes || 0) / (1024 * 1024)).toFixed(1)} MB / {portalConfig?.storageCap || 4800} MB</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2">
                                        <div 
                                            className="h-2 rounded-full bg-emerald-500 transition-all"
                                            style={{ width: `${Math.min(100, ((((metrics?.storageBytes || 0) / (1024 * 1024)) / (portalConfig?.storageCap || 4800)) * 100))}%` }}
                                        ></div>
                                    </div>
                                </div>
                                {/* Uploads & Downloads */}
                                <div className="grid grid-cols-2 gap-4 text-xs font-semibold text-slate-500 pt-1">
                                    <div>
                                        <span>Uploads (A):</span>
                                        <p className="font-extrabold text-slate-700 text-sm mt-0.5">{metrics?.storageUploads || 0}</p>
                                    </div>
                                    <div>
                                        <span>Downloads (B):</span>
                                        <p className="font-extrabold text-slate-700 text-sm mt-0.5">{metrics?.storageDownloads || 0}</p>
                                    </div>
                                </div>
                                <div className="flex justify-between text-xs font-semibold text-slate-500 border-t pt-2">
                                    <span>Egress (Bandwidth):</span>
                                    <span className="font-bold text-slate-700">{((metrics?.storageEgress || 0) / (1024 * 1024)).toFixed(1)} MB</span>
                                </div>
                            </div>
                        </div>

                        {/* CARD 3: Functions & Runs */}
                        <div className="border rounded-2xl p-5 space-y-4 shadow-sm">
                            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5 border-b pb-2">
                                <Activity size={14} className="text-purple-500" /> Cloud Run Functions
                            </h3>
                            <div className="space-y-3">
                                <div>
                                    <div className="flex justify-between text-xs font-bold text-slate-600 mb-1">
                                        <span>Invocations (Monthly)</span>
                                        <span>{metrics?.invocations || 0} / 2,000,000</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2">
                                        <div 
                                            className="h-2 rounded-full bg-purple-500 transition-all"
                                            style={{ width: `${Math.min(100, (((metrics?.invocations || 0) / 2000000) * 100))}%` }}
                                        ></div>
                                    </div>
                                </div>
                                <div className="flex justify-between text-xs font-semibold text-slate-500 pt-1">
                                    <span>Compute Time (Est):</span>
                                    <span className="font-bold text-slate-700">{Math.round((metrics?.invocations || 0) * 0.15)} vCPU-seconds</span>
                                </div>
                            </div>
                        </div>

                        {/* CARD 4: Deploy & Registry */}
                        <div className="border rounded-2xl p-5 space-y-4 shadow-sm">
                            <h3 className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5 border-b pb-2">
                                <Settings size={14} className="text-slate-500" /> Container Builds
                            </h3>
                            <div className="space-y-3">
                                <div className="flex justify-between text-xs font-semibold text-slate-500">
                                    <span>Container Registry Size:</span>
                                    <span className="font-extrabold text-slate-700">{((metrics?.containerStorage || 0) / (1024 * 1024)).toFixed(0)} MB / 500 MB</span>
                                </div>
                                <div className="flex justify-between text-xs font-semibold text-slate-500 pt-1 border-t">
                                    <span>Build minutes today:</span>
                                    <span className="font-bold text-slate-700">{metrics?.buildMinutes || 0} mins</span>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Limits Configuration Control Form */}
                    <div className="bg-slate-50 p-6 rounded-3xl border border-slate-100 space-y-6">
                        <h3 className="text-xs font-extrabold text-slate-700 uppercase tracking-wider flex items-center gap-2">
                            <Sliders size={16} className="text-blue-500" /> Circuit Breaker & Safeguard Settings
                        </h3>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                    Firestore Read Cap (Daily)
                                </label>
                                <input
                                    type="number"
                                    min={1}
                                    value={capDraft.dbReadCap}
                                    onChange={(e) => setCapDraft(prev => ({ ...prev, dbReadCap: e.target.value }))}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                    Firestore Write Cap (Daily)
                                </label>
                                <input
                                    type="number"
                                    min={1}
                                    value={capDraft.dbWriteCap}
                                    onChange={(e) => setCapDraft(prev => ({ ...prev, dbWriteCap: e.target.value }))}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                                    Storage Cap (MB Total)
                                </label>
                                <input
                                    type="number"
                                    min={1}
                                    value={capDraft.storageCap}
                                    onChange={(e) => setCapDraft(prev => ({ ...prev, storageCap: e.target.value }))}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                />
                            </div>
                            <div className="sm:col-span-3 flex justify-end">
                                <button
                                    type="button"
                                    disabled={savingCaps}
                                    onClick={handleSaveCaps}
                                    className="px-4 py-2 rounded-xl text-xs font-bold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white transition-colors"
                                >
                                    {savingCaps ? 'Saving Caps...' : 'Save Caps'}
                                </button>
                            </div>
                        </div>

                        {/* Action Checkboxes */}
                        <div className="space-y-3 pt-3 border-t">
                            <label className="flex items-center gap-2.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={portalConfig?.blockReadsOnLimit || false}
                                    onChange={(e) => updatePortalConfigField('blockReadsOnLimit', e.target.checked)}
                                    className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500"
                                />
                                <span className="text-xs font-bold text-slate-600">Block All Reads (Shuts down portal) when limit is exceeded</span>
                            </label>
                            <label className="flex items-center gap-2.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={portalConfig?.blockWritesOnLimit || false}
                                    onChange={(e) => updatePortalConfigField('blockWritesOnLimit', e.target.checked)}
                                    className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500"
                                />
                                <span className="text-xs font-bold text-slate-600">Block Database Writes (Make Read-Only) when limit is exceeded</span>
                            </label>
                            <label className="flex items-center gap-2.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={portalConfig?.blockUploadsOnLimit || false}
                                    onChange={(e) => updatePortalConfigField('blockUploadsOnLimit', e.target.checked)}
                                    className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500"
                                />
                                <span className="text-xs font-bold text-slate-600">Block File Uploads when storage limit is exceeded</span>
                            </label>
                            <label className="flex items-center gap-2.5 cursor-pointer">
                                <input
                                    type="checkbox"
                                    checked={portalConfig?.autoDeleteAbandonedSubmissions || false}
                                    onChange={(e) => updatePortalConfigField('autoDeleteAbandonedSubmissions', e.target.checked)}
                                    className="w-4 h-4 text-blue-600 border-slate-300 rounded focus:ring-blue-500"
                                />
                                <span className="text-xs font-bold text-slate-600">Nightly Cleanup: Automatically purge abandoned submissions older than 30 days</span>
                            </label>
                        </div>

                        {/* Manual Overrides */}
                        <div className="pt-4 border-t flex flex-wrap gap-4">
                            <button
                                type="button"
                                onClick={() => {
                                    const nextVal = !portalConfig?.manualEmergencyLock;
                                    const msg = nextVal
                                        ? 'LOCK the entire database? Staff and employees will be blocked from reading/writing until unlocked.'
                                        : 'UNLOCK the database and restore normal portal access?';
                                    if (window.confirm(msg)) {
                                        updatePortalConfigField('manualEmergencyLock', nextVal);
                                    }
                                }}
                                className={`px-5 py-2.5 rounded-xl text-xs font-bold transition-all shadow-sm flex items-center gap-2 ${
                                    portalConfig?.manualEmergencyLock 
                                    ? 'bg-green-600 hover:bg-green-700 text-white' 
                                    : 'bg-red-600 hover:bg-red-700 text-white'
                                }`}
                            >
                                <Lock size={12} />
                                {portalConfig?.manualEmergencyLock ? 'Emergency UNLOCK Database' : 'Emergency LOCK Database'}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    const nextVal = !portalConfig?.manualReadOnly;
                                    const msg = nextVal
                                        ? 'Enable Read-Only Mode? All non-Super Admin saves and submissions will be paused.'
                                        : 'Disable Read-Only Mode and allow normal saves again?';
                                    if (window.confirm(msg)) {
                                        updatePortalConfigField('manualReadOnly', nextVal);
                                    }
                                }}
                                className={`px-5 py-2.5 rounded-xl text-xs font-bold transition-all border flex items-center gap-2 ${
                                    portalConfig?.manualReadOnly 
                                    ? 'bg-amber-600 border-amber-600 hover:bg-amber-700 text-white' 
                                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                                }`}
                            >
                                <Sliders size={12} />
                                {portalConfig?.manualReadOnly ? 'Disable Read-Only Mode' : 'Enable Read-Only Mode'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Quiz Creation/Edition Modal */}
            {isQuizModalOpen && (
                <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-4 z-50 animate-in fade-in duration-200">
                    <div className="bg-white rounded-3xl p-6 max-w-lg w-full border border-slate-100 shadow-xl space-y-4 animate-in zoom-in-95 duration-200">
                        <div className="flex justify-between items-center border-b pb-3">
                            <h3 className="text-sm font-extrabold text-slate-800">
                                {editingQuiz ? 'Edit Quiz Question' : 'Create Quiz Question'}
                            </h3>
                            <button
                                type="button"
                                disabled={saving}
                                onClick={() => { if (!saving) setIsQuizModalOpen(false); }}
                                className="text-slate-400 hover:text-slate-600 transition-colors"
                            >
                                <X size={20} />
                            </button>
                        </div>

                        <form onSubmit={handleSaveQuiz} className="space-y-4">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Question Text</label>
                                <textarea
                                    value={quizQuestionText}
                                    onChange={(e) => setQuizQuestionText(e.target.value)}
                                    rows={2}
                                    required
                                    placeholder="Enter the safety question..."
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                />
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Option A</label>
                                    <input
                                        type="text"
                                        value={optionA}
                                        onChange={(e) => setOptionA(e.target.value)}
                                        required
                                        placeholder="Option A..."
                                        className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Option B</label>
                                    <input
                                        type="text"
                                        value={optionB}
                                        onChange={(e) => setOptionB(e.target.value)}
                                        required
                                        placeholder="Option B..."
                                        className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Option C</label>
                                    <input
                                        type="text"
                                        value={optionC}
                                        onChange={(e) => setOptionC(e.target.value)}
                                        required
                                        placeholder="Option C..."
                                        className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-semibold"
                                    />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Correct Answer</label>
                                    <select
                                        value={correctAnswer}
                                        onChange={(e) => setCorrectAnswer(e.target.value as 'A' | 'B' | 'C')}
                                        className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                                    >
                                        <option value="A">Option A</option>
                                        <option value="B">Option B</option>
                                        <option value="C">Option C</option>
                                    </select>
                                </div>
                            </div>

                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Explanation Note</label>
                                <textarea
                                    value={quizExplanation}
                                    onChange={(e) => setQuizExplanation(e.target.value)}
                                    rows={2}
                                    required
                                    placeholder="Explain why this option is correct..."
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-600"
                                />
                            </div>

                            <div className="flex justify-end gap-3 pt-3 border-t">
                                <button
                                    type="button"
                                    disabled={saving}
                                onClick={() => { if (!saving) setIsQuizModalOpen(false); }}
                                    className="px-5 py-2.5 rounded-xl border text-slate-600 text-xs font-bold hover:bg-slate-50"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={saving}
                                    className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 px-6 rounded-xl text-xs transition-all shadow-sm"
                                >
                                    {saving ? 'Saving...' : 'Save Quiz Question'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Modal for creating/editing blog posts */}
            {isBlogModalOpen && (
                <div className="fixed inset-0 bg-slate-950/60 flex items-center justify-center z-50 p-4 animate-in fade-in duration-200">
                    <form onSubmit={handleSaveBlog} className="bg-white rounded-3xl max-w-2xl w-full max-h-[90vh] overflow-y-auto shadow-2xl p-6 relative space-y-4">
                        <button
                            type="button"
                            disabled={saving}
                            onClick={() => { if (!saving) setIsBlogModalOpen(false); }}
                            className="absolute top-4 right-4 p-1.5 rounded-full hover:bg-slate-100 text-slate-400"
                        >
                            <X size={18} />
                        </button>

                        <h3 className="text-lg font-bold text-slate-800">
                            {editingPost ? 'Edit Blog Post' : 'Publish New Blog Post'}
                        </h3>
                        <p className="text-xs text-slate-400 font-semibold mb-4">Provide details for the public article.</p>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Category</label>
                                <select
                                    value={blogCategory}
                                    onChange={(e) => setBlogCategory(e.target.value)}
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                                >
                                    <option value="Guides">Guides</option>
                                    <option value="Safety & Security">Safety & Security</option>
                                    <option value="Company News">Company News</option>
                                    <option value="Industry Insights">Industry Insights</option>
                                    <option value="Career Development">Career Development</option>
                                    <option value="Technology">Technology</option>
                                    <option value="Compliance">Compliance</option>
                                    <option value="Corporate Safety">Corporate Safety</option>
                                    <option value="Training">Training</option>
                                </select>
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Display Date (e.g. Month Day, Year)</label>
                                <input
                                    type="text"
                                    value={blogDate}
                                    onChange={(e) => setBlogDate(e.target.value)}
                                    required
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                                />
                            </div>
                        </div>

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Read Time Label (e.g. 5 min read)</label>
                                <input
                                    type="text"
                                    value={blogReadTime}
                                    onChange={(e) => setBlogReadTime(e.target.value)}
                                    required
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                                />
                            </div>
                            <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Cover Image Path or URL (Optional)</label>
                                <input
                                    type="text"
                                    value={blogImageUrl}
                                    onChange={(e) => setBlogImageUrl(e.target.value)}
                                    placeholder="e.g. /blog-assets/uan_activation.png or https://..."
                                    className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                                />
                                {blogImageUrl && (
                                    <div className="flex items-center gap-2 mt-2 p-1.5 border border-slate-200 rounded-xl bg-slate-50">
                                        <div className="h-10 w-14 rounded-lg overflow-hidden border border-slate-200 bg-white flex-shrink-0">
                                            <img src={getFormattedImageUrl(blogImageUrl)} alt="Cover preview" className="w-full h-full object-cover" />
                                        </div>
                                        <span className="text-[10px] text-slate-500 font-semibold truncate flex-1">{blogImageUrl}</span>
                                        <button
                                            type="button"
                                            onClick={() => setBlogImageUrl('')}
                                            className="px-2 py-1 text-[10px] font-bold text-red-600 hover:text-red-800"
                                        >
                                            Clear
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>

                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Article Title</label>
                            <input
                                type="text"
                                value={blogTitle}
                                onChange={(e) => setBlogTitle(e.target.value)}
                                required
                                placeholder="Enter post heading..."
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-bold"
                            />
                        </div>

                        <div>
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Excerpt Summary (Shown on landing grid)</label>
                            <textarea
                                value={blogExcerpt}
                                onChange={(e) => setBlogExcerpt(e.target.value)}
                                required
                                rows={2}
                                placeholder="Short paragraph summarizing the content..."
                                className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 text-slate-600 font-semibold"
                            />
                        </div>

                        {/* Priority / Privacy Flags */}
                        <div className="flex flex-wrap items-center gap-6 py-2 px-1">
                            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-slate-700">
                                <input
                                    type="checkbox"
                                    checked={blogIsPinned}
                                    onChange={(e) => setBlogIsPinned(e.target.checked)}
                                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 h-4 w-4"
                                />
                                <span>Pin to Top (Priority)</span>
                            </label>
                            <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-slate-700">
                                <input
                                    type="checkbox"
                                    checked={blogIsPrivate}
                                    onChange={(e) => setBlogIsPrivate(e.target.checked)}
                                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 h-4 w-4"
                                />
                                <span>Employee-Only (Private Post)</span>
                            </label>
                        </div>

                        {/* Tabs Switcher for Write vs Preview */}
                        <div className="flex border-b border-slate-200 text-xs font-bold">
                            <button
                                type="button"
                                onClick={() => setBlogEditMode('write')}
                                className={`pb-2 px-4 border-b-2 transition-all ${
                                    blogEditMode === 'write' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                                }`}
                            >
                                Edit Content (HTML)
                            </button>
                            <button
                                type="button"
                                onClick={() => setBlogEditMode('preview')}
                                className={`pb-2 px-4 border-b-2 transition-all ${
                                    blogEditMode === 'preview' ? 'border-blue-600 text-blue-600' : 'border-transparent text-slate-500 hover:text-slate-700'
                                }`}
                            >
                                Live Preview
                            </button>
                        </div>

                        {blogEditMode === 'write' ? (
                            <div className="space-y-2">
                                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">Full Article HTML Content</label>
                                
                                {/* Quick HTML Insertion Toolbar */}
                                <div className="flex flex-wrap gap-1.5 bg-slate-100 p-2 rounded-t-xl border border-slate-200 border-b-0">
                                    <button 
                                        type="button" 
                                        onClick={() => wrapTextAtCursor('<p class="text-slate-600 mb-4">', '</p>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Wrap text in a paragraph paragraph tag"
                                    >
                                        Paragraph
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => wrapTextAtCursor('<h3 class="font-bold text-lg text-slate-900 mt-5 mb-2">', '</h3>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Wrap text in a heading tag"
                                    >
                                        Subheading
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => wrapTextAtCursor('<strong>', '</strong>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Make text bold"
                                    >
                                        Bold
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => wrapTextAtCursor('<em>', '</em>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Make text italic"
                                    >
                                        Italic
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => insertTextAtCursor('<ul class="list-disc pl-6 space-y-2 mb-4">\n  <li>Item 1</li>\n  <li>Item 2</li>\n</ul>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Insert bulleted list template"
                                    >
                                        Bullet List
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => insertTextAtCursor('<ol class="list-decimal pl-6 space-y-2 mb-4">\n  <li>First Item</li>\n  <li>Second Item</li>\n</ol>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Insert numbered list template"
                                    >
                                        Numbered List
                                    </button>
                                    <button 
                                        type="button" 
                                        onClick={() => insertTextAtCursor('<div class="relative w-full aspect-video my-5 rounded-2xl overflow-hidden shadow-md">\n  <iframe class="absolute inset-0 w-full h-full" src="https://www.youtube.com/embed/VIDEO_ID" title="YouTube video player" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>\n</div>')} 
                                        className="px-2 py-1 text-[9px] font-extrabold bg-white hover:bg-slate-50 border rounded-lg text-slate-700 shadow-sm"
                                        title="Insert responsive YouTube Video iframe template"
                                    >
                                        YouTube Video
                                    </button>
                                </div>

                                <textarea
                                    id="blog-content-textarea"
                                    value={blogContent}
                                    onChange={(e) => setBlogContent(e.target.value)}
                                    required
                                    rows={10}
                                    placeholder="Type article content. Select text and click the buttons above to format..."
                                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-b-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono text-slate-600"
                                />
                            </div>
                        ) : (
                            <div className="space-y-4 max-h-[400px] overflow-y-auto border border-slate-200 rounded-2xl p-6 bg-slate-50">
                                {blogImageUrl && (
                                    <div className="h-44 w-full rounded-xl overflow-hidden mb-4">
                                        <img src={getFormattedImageUrl(blogImageUrl)} alt="Preview cover" className="w-full h-full object-cover" />
                                    </div>
                                )}
                                <h1 className="text-xl font-bold text-slate-900 leading-tight">{blogTitle || 'Post Title'}</h1>
                                <div className="text-[10px] text-slate-400 font-semibold space-x-2">
                                    <span>{blogCategory}</span>
                                    <span>•</span>
                                    <span>{blogDate}</span>
                                    <span>•</span>
                                    <span>{blogReadTime}</span>
                                </div>
                                <hr />
                                <div 
                                    className="prose prose-slate prose-sm text-slate-600 max-w-none leading-relaxed"
                                    dangerouslySetInnerHTML={{ __html: sanitizeHtml(blogContent) || '<p class="text-slate-400 italic">No content typed yet...</p>' }}
                                />
                            </div>
                        )}

                        <div className="flex justify-end gap-3 pt-3 border-t">
                            <button
                                type="button"
                                disabled={saving}
                            onClick={() => { if (!saving) setIsBlogModalOpen(false); }}
                                className="px-5 py-2.5 rounded-xl border text-slate-600 text-xs font-bold hover:bg-slate-50"
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={saving}
                                className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 px-6 rounded-xl text-xs transition-all shadow-sm"
                            >
                                {saving ? 'Saving...' : 'Publish Post'}
                            </button>
                        </div>
                    </form>
                </div>
            )}
        </div>
    );
};

// Help helper icon component
const X: React.FC<{ size: number }> = ({ size }) => (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-x"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
);

export default AdminWebsiteManager;
