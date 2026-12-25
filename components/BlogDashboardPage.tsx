import React, { useEffect, useState, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../src/context/AuthContext';
import { 
    Flame, 
    HelpCircle, 
    Clock, 
    MessageSquareCode, 
    ClipboardCheck, 
    AlertCircle, 
    Sparkles, 
    Smile, 
    Award,
    Trophy,
    ShoppingBag,
    Gift,
    CheckCircle2
} from 'lucide-react';
import PublicHeader from './common/PublicHeader';
import PublicFooter from './common/PublicFooter';
import AttendanceCalendar from './employee/AttendanceCalendar';
import { getUserStreak, updateOrCreateStreak, submitComplaint, createRewardRedemption, UserStreak, getLocalDateString } from '../src/services/engagementService';
import { db, functions } from '../src/firebase/config';
import { doc, setDoc, getDoc, collection, getDocs, query, orderBy } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';

const BlogDashboardPage: React.FC = () => {
    const navigate = useNavigate();
    const { user, loading } = useAuth();
    const userId = user?.portalId || user?.id || '';
    const rawUserName = user?.name || 'Employee';
    const userName = rawUserName === 'N/A' ? (user?.employeeId || 'Employee') : rawUserName;

    // Streak & Points state
    const [streak, setStreak] = useState<UserStreak & { points?: number } | null>(null);
    const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
    const isMountedRef = useRef(true);
    const scheduleTimer = (fn: () => void, ms: number) => {
        const t = setTimeout(() => {
            timersRef.current.delete(t);
            fn();
        }, ms);
        timersRef.current.add(t);
    };
    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            timersRef.current.forEach(clearTimeout);
            timersRef.current.clear();
        };
    }, []);
    const [points, setPoints] = useState(0);
    const [loadingStreak, setLoadingStreak] = useState(false);

    // Quiz state
    const [quizAnswer, setQuizAnswer] = useState<string | null>(null);
    const [quizSubmitted, setQuizSubmitted] = useState(false);
    const [quizAwarded, setQuizAwarded] = useState(false);

    // Complaint state
    const [complaintText, setComplaintText] = useState('');
    const [submittingComplaint, setSubmittingComplaint] = useState(false);
    const [complaintStatus, setComplaintStatus] = useState<'idle' | 'success' | 'error'>('idle');

    // Reward redemption state
    const [redemptionSuccess, setRedemptionSuccess] = useState<string | null>(null);
    const [rewardError, setRewardError] = useState<string | null>(null);
    const [isClaimingReward, setIsClaimingReward] = useState(false);
    const [leaderboardRows, setLeaderboardRows] = useState<Array<{ name: string; site: string; points: number; isCurrentUser?: boolean }>>([]);

    // Dynamic point rules state
    const [gamificationRules, setGamificationRules] = useState({
        attendancePoints: 5,
        quizPoints: 10,
        rewards: [
            { id: 'cap', name: 'UDF Branded Security Cap', cost: 300 },
            { id: 'bottle', name: 'Stainless Steel Water Bottle', cost: 500 },
            { id: 'jacket', name: 'Premium Warm Winter Jacket', cost: 1200 }
        ]
    });

    // Dynamic Quiz Question state (correctAnswer is verified server-side only after submission)
    const [quizResult, setQuizResult] = useState<{ isCorrect: boolean; correctAnswer?: string } | null>(null);
    const [quizQuestion, setQuizQuestion] = useState({
        id: 'default',
        question: "When patrolling a site at night, what is the first action to take if a security seal is found broken on a server room door?",
        options: [
            { id: 'A', text: 'Enter immediately to inspect the room alone.' },
            { id: 'B', text: 'Do not enter, secure the perimeter, and notify the Supervisor immediately.' },
            { id: 'C', text: 'Leave it as is and check it on the next patrol round.' }
        ],
        explanation: 'Always secure the door perimeter and contact the Supervisor immediately. Never enter a potentially breached server room alone for your own safety.'
    });

    useEffect(() => {
        document.title = "Employee Engagement Dashboard - Unique Delta Force";
        const metaDesc = document.querySelector('meta[name="description"]');
        if (metaDesc) {
            metaDesc.setAttribute('content', 'Daily employee engagement portal. Check streaks, mark attendance, answer safety quizzes, and redeem reward points.');
        }
        window.scrollTo(0, 0);

        if (userId) {
            loadStreakAndPoints();
            loadGamificationData();
        }
    }, [userId]);

    const loadGamificationData = async () => {
        try {
            // 1. Fetch rules
            const rulesRef = doc(db, 'settings', 'gamification_rules');
            const rulesSnap = await getDoc(rulesRef);
            if (rulesSnap.exists() && isMountedRef.current) {
                const data = rulesSnap.data() as any;
                setGamificationRules({
                    attendancePoints: data.attendancePoints ?? 5,
                    quizPoints: data.quizPoints ?? 10,
                    rewards: data.rewards ?? gamificationRules.rewards
                });
            }

            // 2. Fetch custom quizzes (synchronized with Employee Engagement Hub via deterministic epoch day index - UDF-AUD-113)
            const quizzesSnap = await getDocs(query(collection(db, 'safety_quizzes'), orderBy('createdAt', 'desc')));
            if (!quizzesSnap.empty && isMountedRef.current) {
                const list = quizzesSnap.docs.map(doc => ({ id: doc.id, ...doc.data() as any }));
                // Pick a daily question based on epoch days matching Employee Engagement Hub
                const dayIndex = Math.floor(Date.now() / (1000 * 60 * 60 * 24)) % list.length;
                const activeQuiz = list[dayIndex];
                setQuizQuestion({
                    id: activeQuiz.id,
                    question: activeQuiz.question,
                    options: [
                        { id: 'A', text: activeQuiz.optionA },
                        { id: 'B', text: activeQuiz.optionB },
                        { id: 'C', text: activeQuiz.optionC }
                    ],
                    explanation: activeQuiz.explanation || 'Please prioritize site security and check supervisor commands.'
                });
            }
            const res = await httpsCallable<void, { leaderboard?: Array<{ name: string; site: string; points: number; isCurrentUser?: boolean }> }>(functions, 'getEngagementLeaderboardServer')().catch(() => null);
            if (isMountedRef.current && res?.data?.leaderboard && Array.isArray(res.data.leaderboard) && res.data.leaderboard.length > 0) {
                setLeaderboardRows(res.data.leaderboard);
            }
        } catch (err) {
            console.error("Failed to load gamification and quiz settings:", err);
        }
    };

    const loadStreakAndPoints = async () => {
        setLoadingStreak(true);
        try {
            const userStreak = await updateOrCreateStreak(userId, userName) as any;
            if (userStreak && isMountedRef.current) {
                setStreak(userStreak);
                setPoints(userStreak.points || 0);
                const today = getLocalDateString();
                if (userStreak.lastQuizDate === today) {
                    setQuizSubmitted(true);
                    setQuizAwarded(true);
                    if (userStreak.lastQuizOption) {
                        setQuizAnswer(userStreak.lastQuizOption);
                    }
                }
            }
        } catch (err) {
            console.error("Failed to load/update streak and points:", err);
        } finally {
            if (isMountedRef.current) setLoadingStreak(false);
        }
    };

    // Calculate payday countdown (UDF-AUD-155)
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

    // Handle safety quiz submission (graded strictly server-side via completeTrainingQuizServer)
    const handleQuizSubmit = async () => {
        if (quizSubmitted || !quizAnswer) return;

        if (!userId) {
            setQuizSubmitted(true);
            return;
        }
        try {
            const completeQuizFn = httpsCallable<any, any>(functions, 'completeTrainingQuizServer');
            const res = await completeQuizFn({
                questionId: (quizQuestion as any).id || undefined,
                selectedAnswer: quizAnswer,
                targetUserId: userId,
                quizDate: getLocalDateString()
            });
            const isCorrect = Boolean(res.data?.isCorrect);
            setQuizResult({ isCorrect, correctAnswer: res.data?.correctAnswer });
            setQuizSubmitted(true);
            if (isCorrect) {
                const earned = res.data.pointsEarned ?? gamificationRules.quizPoints;
                setPoints(prev => prev + earned);
                setQuizAwarded(true);
            }
        } catch (err: any) {
            console.warn("[completeTrainingQuizServer] Notice:", err);
            if (err.code === 'functions/already-exists') {
                setQuizAwarded(true);
                setQuizSubmitted(true);
            } else {
                alert(err?.message || 'Could not submit quiz answer. Please try again.');
            }
        }
    };

    // Handle complaint submission
    const handleComplaintSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!complaintText.trim()) return;

        setSubmittingComplaint(true);
        setComplaintStatus('idle');
        try {
            const userSiteId = (user as any)?.currentSiteId || (user as any)?.siteId || '';
            const userSiteName = (user as any)?.siteName || '';
            const success = await submitComplaint(userId, userName, complaintText, 'normal', userSiteId, userSiteName);
            if (success) {
                setComplaintStatus('success');
                setComplaintText('');
                scheduleTimer(() => setComplaintStatus('idle'), 4000);
            } else {
                setComplaintStatus('error');
            }
        } catch (err) {
            console.error("Failed to submit grievance:", err);
            setComplaintStatus('error');
        } finally {
            setSubmittingComplaint(false);
        }
    };

    // Handle reward claiming (H-45: busy lock prevents double-redemption)
    const claimReward = async (item: string, cost: number) => {
        if (isClaimingReward) return;
        setRewardError(null);
        if (points < cost) {
            setRewardError("Insufficient points for this reward.");
            return;
        }

        if (!userId) {
            setRewardError("Please log in to claim rewards.");
            return;
        }

        setIsClaimingReward(true);
        try {
            const success = await createRewardRedemption(userId, userName, item, cost);
            if (success) {
                setPoints(prev => Math.max(0, prev - cost));
                setRedemptionSuccess(item);
                scheduleTimer(() => setRedemptionSuccess(null), 5000);
            } else {
                setRewardError("Reward redemption failed or insufficient points balance.");
            }
        } catch (err) {
            console.error("Failed to update points after redemption:", err);
            setRewardError("An error occurred while claiming reward. Please try again.");
        } finally {
            setIsClaimingReward(false);
        }
    };

    const leaderboard = leaderboardRows.length > 0
        ? leaderboardRows
        : [{ name: userName || 'You', site: "Active Station", points: points, isCurrentUser: true }];

    const rewardsList = useMemo(() => {
        const icons = [
            <Gift className="h-5 w-5 text-orange-500" />,
            <ShoppingBag className="h-5 w-5 text-blue-500" />,
            <Sparkles className="h-5 w-5 text-yellow-500" />
        ];
        return gamificationRules.rewards.map((r, idx) => ({
            name: r.name,
            cost: r.cost,
            icon: icons[idx % icons.length]
        }));
    }, [gamificationRules]);

    if (loading) {
        return (
            <div className="min-h-screen-safe flex items-center justify-center bg-slate-50">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
            </div>
        );
    }

    return (
        <div className="min-h-screen-safe bg-slate-50 flex flex-col font-sans">
            <PublicHeader />

            {/* Main Content Hub */}
            <div className="flex-1 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full">

                {!user || user.type !== 'Employee' ? (
                    /* Unauthorized view - Call to log in */
                    <div className="max-w-xl mx-auto bg-white border border-slate-200 rounded-3xl p-8 text-center shadow-sm">
                        <div className="bg-blue-50 p-4 rounded-full w-16 h-16 flex items-center justify-center mx-auto mb-6 text-blue-600">
                            <Trophy size={32} />
                        </div>
                        <h2 className="text-2xl font-black text-slate-900 mb-3">Employee Engagement Hub</h2>
                        <p className="text-slate-500 text-sm leading-relaxed mb-6 font-medium">
                            Welcome to the Unique Delta Force rewards and engagement portal. Log in as an employee to track your daily attendance, earn safety quiz points, check streaks, and redeem UDF gear rewards!
                        </p>
                        <button
                            onClick={() => navigate('/login?redirect=/dashboard')}
                            className="bg-blue-600 hover:bg-blue-700 text-white font-bold py-3.5 px-8 rounded-xl text-sm transition-all shadow-md hover:shadow-blue-500/20"
                        >
                            Log In as Employee
                        </button>
                    </div>
                ) : (
                    /* Authorized view */
                    <div className="space-y-8">
                        {/* Welcome greetings banner */}
                        <div className="bg-gradient-to-r from-blue-600 to-indigo-950 text-white rounded-3xl p-6 sm:p-8 shadow-sm relative overflow-hidden">
                            <div className="absolute right-0 top-0 transform translate-x-12 -translate-y-6 opacity-10">
                                <Sparkles size={250} />
                            </div>
                            <div className="relative z-10 max-w-xl">
                                <h2 className="text-2xl sm:text-3xl font-black mb-2 flex items-center gap-2">
                                    Welcome Back, {userName}! <Smile className="text-yellow-300" />
                                </h2>
                                <p className="text-blue-100 text-xs sm:text-sm leading-relaxed font-semibold">
                                    Earn compliance badges and points by checking in daily, marking your shifts, and maintaining top safety scores.
                                </p>
                            </div>
                        </div>

                        {/* Top stats block */}
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
                            {/* Streak */}
                            <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm flex items-center space-x-4">
                                <div className="bg-orange-50 border border-orange-100 p-3 rounded-2xl text-orange-500">
                                    <Flame size={24} className="animate-pulse" />
                                </div>
                                <div>
                                    <span className="text-[10px] text-slate-400 font-extrabold uppercase tracking-widest block">Daily Visit Streak</span>
                                    <span className="text-2xl font-black text-slate-900">{streak?.streakCount || 1} Days Active</span>
                                </div>
                            </div>

                            {/* Accumulated Points */}
                            <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm flex items-center space-x-4">
                                <div className="bg-yellow-50 border border-yellow-100 p-3 rounded-2xl text-yellow-600">
                                    <Trophy size={24} />
                                </div>
                                <div>
                                    <span className="text-[10px] text-slate-400 font-extrabold uppercase tracking-widest block">Available Points</span>
                                    <span className="text-2xl font-black text-slate-900">{points} Points</span>
                                </div>
                            </div>

                            {/* Payday Countdown */}
                            <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm flex items-center space-x-4">
                                <div className="bg-blue-50 border border-blue-100 p-3 rounded-2xl text-blue-600">
                                    <Clock size={24} />
                                </div>
                                <div>
                                    <span className="text-[10px] text-slate-400 font-extrabold uppercase tracking-widest block">Salary Release Countdown</span>
                                    <span className="text-2xl font-black text-slate-900">{daysUntilPayday} Days Left</span>
                                </div>
                            </div>
                        </div>

                        {/* Main Grid split */}
                        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                            
                            {/* Left Side: Game elements */}
                            <div className="lg:col-span-7 space-y-8">
                                
                                {/* Safety Quiz */}
                                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm">
                                    <div className="flex items-center space-x-3 mb-6">
                                        <div className="bg-blue-50 p-2.5 rounded-xl text-blue-600 border border-blue-100">
                                            <HelpCircle className="h-6 w-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-sm font-bold text-slate-800">Daily Safety Quiz</h3>
                                            <p className="text-[10px] text-slate-400 font-medium">Test your knowledge to win +10 points daily.</p>
                                        </div>
                                    </div>

                                    <p className="text-xs font-bold text-slate-700 mb-4 bg-slate-50 p-3.5 rounded-xl border border-slate-100 leading-relaxed">
                                        Q: {quizQuestion.question}
                                    </p>

                                    <div className="space-y-2">
                                        {quizQuestion.options.map(opt => {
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
                                                    className={`w-full text-left p-3.5 text-xs rounded-xl border transition-all duration-150 flex items-start ${btnStyle}`}
                                                >
                                                    <span className="font-extrabold mr-1.5">{opt.id}.</span>
                                                    <span>{opt.text}</span>
                                                </button>
                                            );
                                        })}
                                    </div>

                                    <div className="mt-4">
                                        {quizSubmitted ? (
                                            <div className="text-[10px] font-bold p-3.5 rounded-xl bg-slate-50 text-slate-700 leading-relaxed border border-slate-100">
                                                {quizResult?.isCorrect ? (
                                                    <span className="text-emerald-700">✓ Correct! (+{gamificationRules.quizPoints} Points Added)</span>
                                                ) : quizResult ? (
                                                    <span className="text-red-700">✗ Incorrect.</span>
                                                ) : (
                                                    <span className="text-blue-700">Submitted.</span>
                                                )}{' '}
                                                {quizQuestion.explanation}
                                            </div>
                                        ) : (
                                            <button
                                                type="button"
                                                disabled={!quizAnswer}
                                                onClick={handleQuizSubmit}
                                                className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold py-2.5 rounded-xl text-xs transition-all shadow-sm"
                                            >
                                                Submit Answer
                                            </button>
                                        )}
                                    </div>
                                </div>

                                {/* Leaderboard & Points list */}
                                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm">
                                    <div className="flex items-center space-x-3 mb-6">
                                        <div className="bg-yellow-50 p-2.5 rounded-xl text-yellow-600 border border-yellow-100">
                                            <Award className="h-6 w-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-sm font-bold text-slate-800">UDF India Leaderboard</h3>
                                            <p className="text-[10px] text-slate-400 font-medium">Rankings based on attendance, streaks, and quiz safety records.</p>
                                        </div>
                                    </div>

                                    <div className="space-y-2.5">
                                        {leaderboard.map((player, idx) => (
                                            <div 
                                                key={idx} 
                                                className={`flex items-center justify-between p-3.5 rounded-2xl border transition-all
                                                    ${player.isCurrentUser 
                                                        ? 'bg-blue-50/50 border-blue-200 text-blue-900 font-extrabold shadow-sm' 
                                                        : 'bg-slate-50/50 border-slate-100 text-slate-700'
                                                    }`}
                                            >
                                                <div className="flex items-center space-x-3">
                                                    <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-black
                                                        ${idx === 0 ? 'bg-yellow-400 text-slate-900' : ''}
                                                        ${idx === 1 ? 'bg-slate-300 text-slate-900' : ''}
                                                        ${idx === 2 ? 'bg-orange-300 text-slate-900' : ''}
                                                        ${idx > 2 ? 'bg-slate-100 text-slate-500' : ''}
                                                    `}>
                                                        {idx + 1}
                                                    </span>
                                                    <div>
                                                        <span className="text-xs font-bold block">{player.name} {player.isCurrentUser && "(You)"}</span>
                                                        <span className="text-[9px] text-slate-400 uppercase font-semibold">{player.site}</span>
                                                    </div>
                                                </div>
                                                <span className="text-xs font-black">{player.points} pts</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                {/* Reward Store */}
                                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm">
                                    <div className="flex items-center space-x-3 mb-6">
                                        <div className="bg-green-50 p-2.5 rounded-xl text-green-600 border border-green-100">
                                            <ShoppingBag className="h-6 w-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-sm font-bold text-slate-800">UDF Gear Store</h3>
                                            <p className="text-[10px] text-slate-400 font-medium">Redeem your hard-earned points for company merchandise.</p>
                                        </div>
                                    </div>

                                    {rewardError && (
                                        <div className="mb-4 bg-red-50 border border-red-200 text-red-700 p-3 rounded-xl text-[10px] font-bold flex items-center justify-between gap-2">
                                            <span>{rewardError}</span>
                                            <button type="button" onClick={() => setRewardError(null)} className="font-bold opacity-70 hover:opacity-100">✕</button>
                                        </div>
                                    )}
                                    {redemptionSuccess && (
                                        <div className="mb-4 bg-emerald-50 border border-emerald-200 text-emerald-800 p-3 rounded-xl text-[10px] font-bold flex items-center gap-2">
                                            <CheckCircle2 size={14} />
                                            <span>Redemption requested for "{redemptionSuccess}"! Confirm with your site manager.</span>
                                        </div>
                                    )}

                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                                        {rewardsList.map((item, idx) => {
                                            const canClaim = points >= item.cost;
                                            return (
                                                <div key={idx} className="bg-slate-50 border border-slate-200 p-4 rounded-2xl flex flex-col justify-between items-center text-center">
                                                    <div className="bg-white p-3 rounded-full border border-slate-100 mb-3 shadow-sm">
                                                        {item.icon}
                                                    </div>
                                                    <h4 className="text-xs font-bold text-slate-900 leading-tight mb-1">{item.name}</h4>
                                                    <span className="text-[10px] font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-100 mb-4">{item.cost} pts</span>
                                                    <button
                                                        onClick={() => claimReward(item.name, item.cost)}
                                                        disabled={!canClaim || isClaimingReward}
                                                        className="w-full bg-slate-900 hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-slate-900 text-white font-bold py-2 rounded-xl text-[10px] transition-all"
                                                    >
                                                        {isClaimingReward ? 'Claiming...' : 'Redeem'}
                                                    </button>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* Complaint box */}
                                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm">
                                    <div className="flex items-center space-x-3 mb-6">
                                        <div className="bg-red-50 p-2.5 rounded-xl text-red-500 border border-red-100">
                                            <MessageSquareCode className="h-6 w-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-sm font-bold text-slate-800">Confidential Grievance Desk</h3>
                                            <p className="text-[10px] text-slate-400 font-medium">Direct secure submission channel to HR management.</p>
                                        </div>
                                    </div>

                                    <form onSubmit={handleComplaintSubmit} className="space-y-4">
                                        <div>
                                            <label className="block text-[9px] font-bold text-slate-500 uppercase tracking-wider mb-1.5">
                                                Grievance Details
                                            </label>
                                            <textarea
                                                required
                                                value={complaintText}
                                                onChange={(e) => setComplaintText(e.target.value)}
                                                rows={4}
                                                placeholder="Provide detailed description of the issue. Submissions are kept strictly confidential for HR investigation..."
                                                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-xl bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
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
                                            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-2.5 rounded-xl text-xs transition-all disabled:opacity-50 shadow-sm"
                                        >
                                            {submittingComplaint ? 'Submitting...' : 'Register Grievance Ticket'}
                                        </button>
                                    </form>
                                </div>

                            </div>

                            {/* Right Side: Shift Calendar marker */}
                            <div className="lg:col-span-5">
                                <div className="bg-white border border-slate-200 rounded-3xl p-6 shadow-sm sticky top-24">
                                    <h3 className="text-sm font-bold text-slate-800 mb-4 border-b pb-3 flex items-center gap-1.5">
                                        <Trophy size={16} className="text-blue-600" />
                                        Shift Check-in Calendar
                                    </h3>
                                    <AttendanceCalendar userId={userId} userName={userName} />
                                </div>
                            </div>

                        </div>
                    </div>
                )}
            </div>

            <PublicFooter />
        </div>
    );
};

export default BlogDashboardPage;
