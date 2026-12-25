import React, { useEffect, useState, useMemo, useRef } from 'react';
import { User, SubmittedFormData, PortalConfig } from '../../types';
import { Flame, HelpCircle, Clock, MessageSquareCode, ClipboardCheck, AlertCircle, Sparkles, Smile, ShieldAlert } from 'lucide-react';
import { getUserStreak, updateOrCreateStreak, submitComplaint, UserStreak, getLocalDateString } from '../../src/services/engagementService';
import { db, functions } from '../../src/firebase/config';
import { httpsCallable } from 'firebase/functions';
import { collection, getDocs, query, orderBy, doc, getDoc } from 'firebase/firestore';
import AttendanceCalendar from './AttendanceCalendar';

interface EmployeeEngagementHubProps {
    authUser: User | null;
    employeeData: SubmittedFormData | null;
    portalConfig?: PortalConfig;
}

const EmployeeEngagementHub: React.FC<EmployeeEngagementHubProps> = ({ authUser, employeeData, portalConfig }) => {
    const userId = authUser?.portalId || authUser?.id || '';
    const userName = authUser?.name || employeeData?.applicantName || 'Employee';
    const isAttendanceEnabled = portalConfig?.enableAttendance === true;
    const isSafetyQuizEnabled = portalConfig?.enableSafetyQuiz === true;

    // Streak state
    const [streak, setStreak] = useState<UserStreak | null>(null);
    
    // Quiz state
    const [quizAnswer, setQuizAnswer] = useState<string | null>(null);
    const [quizSubmitted, setQuizSubmitted] = useState(false);
    const [quizSubmitting, setQuizSubmitting] = useState(false);
    const [quizError, setQuizError] = useState<string | null>(null);
    const [quizResult, setQuizResult] = useState<{ isCorrect: boolean; correctAnswer?: string } | null>(null);
    const submittingComplaintRef = useRef(false);
    const complaintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        return () => {
            if (complaintTimerRef.current) clearTimeout(complaintTimerRef.current);
        };
    }, []);
    const [quizzes, setQuizzes] = useState<any[]>([]);
    const [activeQuiz, setActiveQuiz] = useState<any | null>(null);
    
    // Complaint state
    const [complaintText, setComplaintText] = useState('');
    const [submittingComplaint, setSubmittingComplaint] = useState(false);
    const [complaintStatus, setComplaintStatus] = useState<'idle' | 'success' | 'error'>('idle');

    useEffect(() => {
        if (isSafetyQuizEnabled) {
            let cancelled = false;
            const loadQuizzes = async () => {
                try {
                    const snap = await getDocs(query(collection(db, 'safety_quizzes'), orderBy('createdAt', 'desc')));
                    if (cancelled) return;
                    const list = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    setQuizzes(list);
                    if (list.length > 0) {
                        const dayIndex = Math.floor(Date.now() / (1000 * 60 * 60 * 24)) % list.length;
                        setActiveQuiz(list[dayIndex]);
                    }
                } catch (err) {
                    if (!cancelled) console.error("Failed to load safety quizzes:", err);
                }
            };
            loadQuizzes();
            return () => { cancelled = true; };
        }
    }, [isSafetyQuizEnabled]);

    useEffect(() => {
        if (userId) {
            let cancelled = false;
            const loadStreak = async () => {
                try {
                    const userStreak = await getUserStreak(userId);
                    if (cancelled) return;
                    if (userStreak) {
                        setStreak(userStreak);
                    } else {
                        const newStreak = await updateOrCreateStreak(userId, userName);
                        if (!cancelled) setStreak(newStreak);
                    }
                } catch (err) {
                    if (!cancelled) console.error("Failed to load user streak:", err);
                }
            };
            loadStreak();
            return () => { cancelled = true; };
        }
    }, [userId]);

    useEffect(() => {
        if (streak) {
            const today = getLocalDateString();
            if ((streak as any).lastQuizDate === today) {
                setQuizSubmitted(true);
                if ((streak as any).lastQuizOption) {
                    setQuizAnswer((streak as any).lastQuizOption);
                }
            }
        }
    }, [streak]);

    const handleQuizSubmit = async (currentQuizObj: any) => {
        if (!quizAnswer || quizSubmitted || quizSubmitting || !userId) return;
        setQuizSubmitting(true);
        setQuizError(null);
        const today = getLocalDateString();

        try {
            // SEC-17 / UDF-F13 / UDF-F14 & Phase 7 (#4): Lock quiz only after server confirms success
            const completeQuizFn = httpsCallable<{ selectedAnswer: string; questionId?: string; targetUserId?: string }, { success: boolean; pointsEarned?: number; isCorrect?: boolean; correctAnswer?: string }>(functions, 'completeTrainingQuizServer');
            const res = await completeQuizFn({ selectedAnswer: quizAnswer, questionId: currentQuizObj?.id, targetUserId: userId });
            const isCorrect = Boolean(res.data?.isCorrect);
            const awarded = res.data?.pointsEarned ?? 0;
            setQuizSubmitted(true);
            setQuizResult({ isCorrect, correctAnswer: res.data?.correctAnswer });
            setStreak(prev => ({ ...(prev || {}), lastQuizDate: today, lastQuizOption: quizAnswer, lastQuizCorrect: isCorrect, points: ((prev as any)?.points || 0) + awarded } as any));
        } catch (err: any) {
            console.error("Failed to complete quiz via server:", err);
            if (err?.code === 'functions/already-exists') {
                setQuizSubmitted(true);
            } else {
                setQuizError('Could not submit your answer. Please check your connection and try again.');
            }
        } finally {
            setQuizSubmitting(false);
        }
    };

    // Payday Countdown Calculator (UDF-AUD-155)
    const daysUntilPayday = useMemo(() => {
        const now = new Date();
        const todayDate = now.getDate();
        if (todayDate === 7) return 0; // Today is Payday!

        const year = now.getFullYear();
        const month = now.getMonth();
        let targetPayday = new Date(year, month, 7, 23, 59, 59);
        if (todayDate > 7) {
            targetPayday = new Date(year, month + 1, 7, 23, 59, 59);
        }
        const todayMidnight = new Date(year, month, todayDate);
        const targetMidnight = new Date(targetPayday.getFullYear(), targetPayday.getMonth(), 7);
        const diffTime = targetMidnight.getTime() - todayMidnight.getTime();
        return Math.max(0, Math.round(diffTime / (1000 * 60 * 60 * 24)));
    }, []);

    // Handle complaint submission
    const handleComplaintSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (submittingComplaintRef.current || submittingComplaint || !complaintText.trim()) return;

        submittingComplaintRef.current = true;
        setSubmittingComplaint(true);
        setComplaintStatus('idle');
        try {
            const empSiteId = employeeData?.currentSiteId
                || (employeeData as any)?.siteId
                || (employeeData as any)?.profileData?.siteId
                || (employeeData as any)?.profileData?.['52ae217b-2602-4337-a1cd-a1f9bd36a4b0']
                || (employeeData as any)?.formData?.['52ae217b-2602-4337-a1cd-a1f9bd36a4b0']
                || (employeeData as any)?.data?.['52ae217b-2602-4337-a1cd-a1f9bd36a4b0']
                || '';
            const empSiteName = (employeeData as any)?.siteName
                || (employeeData as any)?.profileData?.siteName
                || (employeeData as any)?.profileData?.['Unit or Facility']
                || '';
            const success = await submitComplaint(userId, userName, complaintText, 'normal', empSiteId, empSiteName);
            if (success) {
                setComplaintStatus('success');
                setComplaintText('');
                if (complaintTimerRef.current) clearTimeout(complaintTimerRef.current);
                complaintTimerRef.current = setTimeout(() => setComplaintStatus('idle'), 4000);
            } else {
                setComplaintStatus('error');
            }
        } catch (err) {
            console.error("Failed to submit grievance:", err);
            setComplaintStatus('error');
        } finally {
            submittingComplaintRef.current = false;
            setSubmittingComplaint(false);
        }
    };

    const renderComplaintBox = (extraClass = '') => (
        <div className={`bg-white border border-slate-200 rounded-2xl p-6 shadow-sm ${extraClass}`}>
            <div className="flex items-center space-x-3 mb-4">
                <div className="bg-red-50 p-2.5 rounded-xl text-red-500 border border-red-100">
                    <MessageSquareCode className="h-6 w-6" />
                </div>
                <div>
                    <h3 className="text-sm font-bold text-slate-800">Confidential Complaint Box</h3>
                    <p className="text-[10px] text-slate-400 font-medium">Direct secure submission channel to HR management.</p>
                </div>
            </div>

            <form onSubmit={handleComplaintSubmit} className="space-y-4">
                <div>
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1.5">
                        Grievance Details
                    </label>
                    <textarea
                        required
                        value={complaintText}
                        onChange={(e) => setComplaintText(e.target.value)}
                        rows={4}
                        placeholder="Provide detailed description of the issue. Submissions are kept strictly confidential for HR investigation..."
                        className="w-full px-3 py-2 text-xs border rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                </div>

                {complaintStatus === 'success' && (
                    <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl p-3 text-[10px] font-bold flex items-center space-x-2">
                        <ClipboardCheck className="h-4 w-4 text-emerald-600" />
                        <span>Grievance ticket registered. HR Management will audit this.</span>
                    </div>
                )}

                {complaintStatus === 'error' && (
                    <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-[10px] font-bold flex items-center space-x-2">
                        <AlertCircle className="h-4 w-4" />
                        <span>Grievance registry failed. Please retry.</span>
                    </div>
                )}

                <button
                    type="submit"
                    disabled={submittingComplaint || !complaintText.trim()}
                    className="w-full bg-slate-900 hover:bg-slate-800 text-white font-bold py-2.5 rounded-xl text-xs transition-all disabled:opacity-50 shadow-sm"
                >
                    {submittingComplaint ? 'Submitting...' : 'Register Grievance Ticket'}
                </button>
            </form>
        </div>
    );

    return (
        <div className="space-y-6 font-sans">
            {/* Header Greetings Card */}
            <div className="bg-gradient-to-r from-blue-600 to-indigo-950 text-white rounded-3xl p-6 sm:p-8 shadow-md relative overflow-hidden">
                <div className="absolute right-0 top-0 transform translate-x-12 -translate-y-6 opacity-10">
                    <Sparkles size={250} />
                </div>
                <div className="relative z-10 max-w-xl">
                    <h2 className="text-2xl sm:text-3xl font-black mb-2 flex items-center gap-2">
                        Welcome Back, {userName}! <Smile className="text-yellow-300" />
                    </h2>
                    <p className="text-blue-100 text-xs sm:text-sm leading-relaxed font-semibold">
                        This is your central Engagement Dashboard. Track your visit streak, check salary release countdowns, or submit confidential feedback directly to HR management.
                    </p>
                </div>
            </div>

            {/* Split layout: left column widgets, right column calendar */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                
                {/* Left Columns: Engagement Widgets */}
                <div className="lg:col-span-6 space-y-6">
                    
                    {/* Row 1: Streak and Payday Countdowns */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                        
                        {/* Streak Widget */}
                        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm flex flex-col justify-between">
                            <div className="flex items-center space-x-3 mb-4">
                                <div className="bg-orange-100 p-2.5 rounded-xl text-orange-600">
                                    <Flame className="h-6 w-6 animate-pulse" />
                                </div>
                                <div>
                                    <h3 className="text-sm font-bold text-slate-800">Visit Streak</h3>
                                    <p className="text-[10px] text-slate-400 font-medium">Daily portal engagement.</p>
                                </div>
                            </div>
                            
                            <div className="flex items-baseline space-x-1 bg-slate-50 border border-slate-100 rounded-xl p-3.5 shadow-inner">
                                <span className="text-3xl font-black text-orange-600">
                                    {streak ? streak.streakCount : 1}
                                </span>
                                <span className="text-[10px] font-bold text-slate-500">days active</span>
                            </div>
                        </div>

                        {/* Payday Countdowns */}
                        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm flex flex-col justify-between">
                            <div className="flex items-center space-x-3 mb-4">
                                <div className="bg-blue-100 p-2.5 rounded-xl text-blue-600">
                                    <Clock className="h-6 w-6" />
                                </div>
                                <div>
                                    <h3 className="text-sm font-bold text-slate-800">Salary Countdown</h3>
                                    <p className="text-[10px] text-slate-400 font-medium">Salary credit (7th monthly).</p>
                                </div>
                            </div>
                            
                            <div className="flex items-baseline space-x-1 bg-slate-50 border border-slate-100 rounded-xl p-3.5 shadow-inner">
                                <span className="text-3xl font-black text-blue-600">
                                    {daysUntilPayday}
                                </span>
                                <span className="text-[10px] font-bold text-slate-500">days remaining</span>
                            </div>
                        </div>

                    </div>

                    {/* Quiz Widget (disabled by default to eliminate per-login safety_quizzes reads) */}
                    {isSafetyQuizEnabled && (() => {
                        const currentQuiz = activeQuiz || {
                            question: 'When patrolling a site at night, what is the first action to take if a security seal is found broken on a server room door?',
                            optionA: 'Enter immediately to inspect the room alone.',
                            optionB: 'Do not enter, secure the perimeter, and notify the Supervisor immediately.',
                            optionC: 'Leave it as is and check it on the next patrol round.',
                            correctAnswer: 'B',
                            explanation: 'Always secure the door perimeter and contact the Supervisor immediately. Never enter a potentially breached server room alone for your own safety.'
                        };

                        const quizOptions = [
                            { id: 'A', text: currentQuiz.optionA },
                            { id: 'B', text: currentQuiz.optionB },
                            { id: 'C', text: currentQuiz.optionC },
                        ];

                        return (
                            <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
                                <div className="flex items-center space-x-3 mb-4">
                                    <div className="bg-blue-100 p-2.5 rounded-xl text-blue-600">
                                        <HelpCircle className="h-6 w-6" />
                                    </div>
                                    <div>
                                        <h3 className="text-sm font-bold text-slate-800">Daily Safety Quiz</h3>
                                        <p className="text-[10px] text-slate-400 font-medium">Verify your incident management knowledge.</p>
                                    </div>
                                </div>
                                
                                <p className="text-xs font-bold text-slate-700 mb-4 bg-slate-50 p-3.5 rounded-xl border border-slate-100 leading-relaxed">
                                    Q: {currentQuiz.question}
                                </p>
                                
                                <div className="space-y-2">
                                    {quizOptions.map(opt => {
                                        const isSelected = quizAnswer === opt.id;
                                        const isCorrect = quizResult?.correctAnswer ? opt.id === quizResult.correctAnswer : (quizResult?.isCorrect === true && isSelected);
                                        let btnStyle = "bg-white border-slate-200 hover:bg-slate-50 text-slate-700";
                                        if (quizSubmitted) {
                                            if (isCorrect) {
                                                btnStyle = "bg-emerald-50 border-emerald-400 text-emerald-800 font-bold";
                                            } else if (isSelected) {
                                                btnStyle = "bg-red-50 border-red-400 text-red-800";
                                            } else {
                                                btnStyle = "bg-white border-slate-100 text-slate-300 opacity-60";
                                            }
                                        } else if (isSelected) {
                                            btnStyle = "bg-blue-50 border-blue-400 text-blue-800 font-bold";
                                        }
                                        
                                        return (
                                            <button
                                                key={opt.id}
                                                type="button"
                                                disabled={quizSubmitted}
                                                onClick={() => setQuizAnswer(opt.id)}
                                                className={`w-full text-left p-3 text-xs rounded-xl border transition-all duration-150 flex items-start ${btnStyle}`}
                                            >
                                                <span className="font-extrabold mr-1.5">{opt.id}.</span>
                                                <span>{opt.text}</span>
                                            </button>
                                        );
                                    })}
                                </div>
                                
                                <div className="mt-4">
                                    {quizSubmitted ? (
                                        <div className="text-[10px] font-bold p-3 rounded-xl bg-slate-50 text-slate-700 leading-relaxed border border-slate-100">
                                            {quizResult?.isCorrect ? (
                                                <span className="text-emerald-700">✓ Correct!</span>
                                            ) : quizResult ? (
                                                <span className="text-red-700">✗ Incorrect.</span>
                                            ) : (
                                                <span className="text-blue-700">Submitted.</span>
                                            )}{' '}
                                            {currentQuiz.explanation || 'Always follow standard operating procedures and contact your site supervisor immediately.'}
                                        </div>
                                    ) : (
                                        <>
                                            {quizError && (
                                                <p className="text-[11px] font-semibold text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-2">
                                                    {quizError}
                                                </p>
                                            )}
                                            <button
                                                type="button"
                                                disabled={!quizAnswer || quizSubmitting}
                                                onClick={() => handleQuizSubmit(currentQuiz)}
                                                className="w-full bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-bold py-2.5 rounded-xl text-xs transition-all shadow-sm"
                                            >
                                                {quizSubmitting ? 'Submitting...' : 'Submit Answer'}
                                            </button>
                                        </>
                                    )}
                                </div>
                            </div>
                        );
                    })()}

                    {/* Complaint Box stays on left only when Attendance Calendar occupies right column */}
                    {isAttendanceEnabled && renderComplaintBox()}

                </div>

                {/* Right Column: Attendance Calendar when enabled, otherwise balanced Complaint Box */}
                <div className="lg:col-span-6">
                    {isAttendanceEnabled ? (
                        <AttendanceCalendar userId={userId} userName={userName} />
                    ) : (
                        renderComplaintBox('h-full')
                    )}
                </div>

            </div>
        </div>
    );
};

export default EmployeeEngagementHub;
