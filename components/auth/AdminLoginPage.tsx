import React, { useState, useEffect } from 'react';
import Button from '../common/Button';
import Input from '../common/Input';
import { ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { isNativeApp } from '../../src/utils/capacitor-utils';

interface AdminLoginPageProps {
    onLoginSubmit: (e: React.FormEvent) => void;
    onGoogleLogin: () => void;
    adminUsername: string;
    setAdminUsername: (v: string) => void;
    adminPassword: string;
    setAdminPassword: (v: string) => void;
    loginError: string;
    isLoading: boolean;
}

const AdminLoginPage: React.FC<AdminLoginPageProps> = (props) => {
    const navigate = useNavigate();
    const [showResetModal, setShowResetModal] = useState(false);
    const [resetEmail, setResetEmail] = useState('');
    const [resetStatus, setResetStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');

    const handlePasswordReset = async (e: React.FormEvent) => {
        e.preventDefault();
        if (resetStatus === 'loading') return;
        setResetStatus('loading');
        try {
            const { sendPasswordReset } = await import('../../src/services/authService');
            await sendPasswordReset(resetEmail);
            setResetStatus('success');
        } catch (err) {
            setResetStatus('error');
        }
    };

    useEffect(() => {
        if (!showResetModal) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && resetStatus !== 'loading') {
                setShowResetModal(false);
                setResetStatus('idle');
                setResetEmail('');
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [showResetModal, resetStatus]);


    const native = isNativeApp();

    return (
        <div className={`min-h-screen-safe flex items-center justify-center bg-gray-50 py-12 px-4 sm:px-6 lg:px-8 ${native ? 'native-login-page' : ''}`}>
            <div className={`max-w-md w-full space-y-8 bg-white p-10 relative ${native ? 'native-login-card' : 'rounded-xl shadow-lg'}`}>
                {!native && (
                    <Button onClick={() => navigate('/')} variant="ghost" size="sm" className="absolute top-4 left-4 text-gray-600 hover:text-gray-800">
                        <ArrowLeft size={20} className="mr-1" /> Back to Home
                    </Button>
                )}
                <div className="text-center">
                    <img src="/logo.png" alt="Logo" className="mx-auto h-16 w-auto mb-4" />
                    <h2 className="text-3xl font-extrabold text-gray-900">Portal Login</h2>
                </div>
                <form className="mt-8 space-y-6" onSubmit={props.onLoginSubmit}>
                    <div className="rounded-md shadow-sm -space-y-px">
                        <Input type="text" value={props.adminUsername} onChange={(e) => props.setAdminUsername(e.target.value)} placeholder="Username or Email" autoComplete="username" required className="rounded-t-md" />
                        <Input type="password" value={props.adminPassword} onChange={(e) => props.setAdminPassword(e.target.value)} placeholder="Password" autoComplete="current-password" required className="rounded-b-md" />
                    </div>
                    {props.loginError && <div className="text-red-500 text-sm text-center p-2 bg-red-50 rounded-md">{props.loginError}</div>}
                    <Button type="submit" variant="primary" className="w-full bg-blue-600 hover:bg-blue-700 text-white" size="lg" disabled={props.isLoading}>
                        {props.isLoading ? 'Signing in...' : 'Sign in'}
                    </Button>
                </form>

                <div className="flex items-center justify-between mt-4">
                    <div className="text-sm">
                        <button type="button" onClick={() => { setResetStatus('idle'); setResetEmail(''); setShowResetModal(true); }} className="font-medium text-blue-600 hover:text-blue-500">
                            Forgot your password?
                        </button>
                    </div>
                </div>

                <div className="relative my-6">
                    <div className="absolute inset-0 flex items-center">
                        <div className="w-full border-t border-gray-300"></div>
                    </div>
                    <div className="relative flex justify-center text-sm">
                        <span className="px-2 bg-white text-gray-500 uppercase tracking-wider text-xs">Or continue with</span>
                    </div>
                </div>

                <Button
                    onClick={props.onGoogleLogin}
                    variant="outline"
                    className="w-full flex items-center justify-center gap-2 border-gray-300 text-gray-700 hover:bg-gray-50"
                    size="lg"
                    disabled={props.isLoading}
                >
                    <svg className="w-5 h-5" viewBox="0 0 24 24">
                        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
                        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
                        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
                        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
                    </svg>
                    Sign in with Google
                </Button>

                {/* Forgot Password Modal */}
                {showResetModal && (
                    <div
                        className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
                        role="dialog"
                        aria-modal="true"
                        aria-label="Reset Password"
                    >
                        <div className="bg-white p-6 rounded-lg shadow-xl w-full max-w-sm">
                            <h3 className="text-lg font-bold mb-4">Reset Password</h3>
                            {resetStatus === 'success' ? (
                                <div className="text-center">
                                    <p className="text-green-600 mb-4">Password reset email sent! Check your inbox.</p>
                                    <Button onClick={() => { setShowResetModal(false); setResetStatus('idle'); setResetEmail(''); }} variant="primary" size="sm">Close</Button>
                                </div>
                            ) : (
                                <form onSubmit={handlePasswordReset} className="space-y-4">
                                    <p className="text-sm text-gray-600">Enter your email address to receive a password reset link.</p>
                                    <Input
                                        type="email"
                                        required
                                        placeholder="Enter your email"
                                        value={resetEmail}
                                        onChange={e => setResetEmail(e.target.value)}
                                    />
                                    {resetStatus === 'error' && <p className="text-red-500 text-sm">Failed to send email. Check if the address is correct.</p>}
                                    <div className="flex justify-end space-x-2">
                                        <Button type="button" onClick={() => { setShowResetModal(false); setResetStatus('idle'); setResetEmail(''); }} variant="secondary" size="sm">Cancel</Button>
                                        <Button type="submit" disabled={resetStatus === 'loading'} variant="primary" size="sm">
                                            {resetStatus === 'loading' ? 'Sending...' : 'Send Link'}
                                        </Button>
                                    </div>
                                </form>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default AdminLoginPage;

