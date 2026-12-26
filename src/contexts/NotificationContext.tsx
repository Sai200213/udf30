import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import { Notification, UserType } from '../../types';
import type { AppView } from '../../App';
import { db, functions, auth } from '../firebase/config';
import { httpsCallable } from 'firebase/functions';
import { collection, doc, query, where, orderBy, limit, onSnapshot, setDoc, updateDoc, writeBatch, serverTimestamp, arrayUnion } from 'firebase/firestore';
import { useAuth } from '../context/AuthContext';

interface NotificationContextType {
    notifications: Notification[];
    setNotifications: React.Dispatch<React.SetStateAction<Notification[]>>;
    sendNotification: (targetUserId: string, message: string, type?: 'success' | 'error' | 'info' | 'warning', link?: AppView) => Promise<void>;
    markNotificationAsRead: (id: string) => Promise<void>;
    markAllNotificationsAsRead: (userId: string) => Promise<void>;
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined);

// P10B2-B1: Normalize AppView enum values to relative URL paths accepted by sendNotificationServer
// Use plain string keys to avoid a top-level circular runtime import with App.tsx (AppView enum is TDZ at boot).
const APP_VIEW_TO_LINK: Record<string, string> = {
    ADMIN_PORTAL_SUBMISSION_REVIEW: '/admin/submissions',
    ADMIN_PORTAL_LEAVE_MANAGEMENT: '/admin/leaves',
    ADMIN_PORTAL_RESIGNATION_MANAGEMENT: '/admin/resignations',
    ADMIN_PORTAL_ACCOUNT_UPDATE_MANAGEMENT: '/admin/updates',
    EMPLOYEE_DISCIPLINARY: '/employee/disciplinary',
    EMPLOYEE_DASHBOARD: '/employee/dashboard',
};

export const NotificationProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [notifications, setNotifications] = useState<Notification[]>([]);
    const { user } = useAuth();

    // Listen for real-time notifications from Firestore for the logged-in user
    useEffect(() => {
        if (!user || !user.id || (user as any).roleId === 'guest' || (user as any).roleId === 'candidate') {
            setNotifications([]);
            return;
        }

        const isVendor = (user as any).isBgvVendor || (user as any).roleId === 'role-bgv-vendor' || (user as any).roleId === 'bgv-vendor';
        const isGlobalAdmin = !isVendor && (
            user.isSuperAdmin === true ||
            (user as any).roleId === 'role-super-admin' ||
            (user as any).roleId === 'super-admin'
        );
        // Primary targets verified directly via token claims in firestore.rules (combinable into 1 `in` listener)
        const targetSet = new Set<string>([user.id]);
        if (isGlobalAdmin) {
            targetSet.add('all_admins');
            targetSet.add('admin');
        }
        if (user.type === UserType.ADMIN && (user as any).roleId && (user as any).roleId !== 'guest' && (user as any).roleId !== 'candidate') {
            targetSet.add(`ROLE:${(user as any).roleId}`);
        }
        if (user.type === UserType.EMPLOYEE || (user as any).isEmployee) {
            targetSet.add('ROLE:employee');
        }
        if (user.employeeId) {
            targetSet.add(user.employeeId);
        }

        // Firestore `in` queries allow up to 10 values and cut 3-4 listeners down to 1 single stream
        const primaryTargets = Array.from(targetSet).slice(0, 10);
        const needsSeparatePortalListener = Boolean(
            user.portalId && !targetSet.has(user.portalId)
        );

        const unsubscribers: (() => void)[] = [];
        const perStreamMaps = new Map<string, Map<string, Notification>>();

        const buildNotificationsList = (snapshot: any): Map<string, Notification> => {
            const nextMap = new Map<string, Notification>();
            snapshot.forEach((docSnap: any) => {
                const data = docSnap.data();
                const readByList: string[] = Array.isArray(data.readBy) ? data.readBy : [];
                const isRead = Boolean(data.read) ||
                    (readByList.includes(user.id)) ||
                    Boolean(user.employeeId && readByList.includes(user.employeeId)) ||
                    Boolean(user.portalId && readByList.includes(user.portalId));

                nextMap.set(docSnap.id, {
                    id: docSnap.id,
                    targetUserId: data.targetUserId,
                    type: data.type || 'info',
                    message: data.message || '',
                    read: isRead,
                    readBy: readByList,
                    timestamp: data.timestamp || new Date().toISOString(),
                    link: data.link
                });
            });
            return nextMap;
        };

        const emitMergedNotifications = (streamKey: string, streamMap: Map<string, Notification>) => {
            perStreamMaps.set(streamKey, streamMap);
            const merged = new Map<string, Notification>();
            perStreamMaps.forEach((m) => {
                m.forEach((val, key) => merged.set(key, val));
            });
            const list = Array.from(merged.values());
            list.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
            setNotifications(list.slice(0, 25));
        };

        const subscribeStream = (streamKey: string, qPrimary: any, qFallback?: any) => {
            let active = true;
            let currentUnsub: (() => void) | null = null;

            const attach = (qToRun: any, allowFallback: boolean) => {
                currentUnsub = onSnapshot(qToRun, (snapshot: any) => {
                    if (!active) return;
                    emitMergedNotifications(streamKey, buildNotificationsList(snapshot));
                }, (err: any) => {
                    if (allowFallback && qFallback && (err?.code === 'failed-precondition' || String(err?.message || '').toLowerCase().includes('index'))) {
                        attach(qFallback, false);
                        return;
                    }
                    console.warn(`Notifications subscription listener warning (${streamKey}):`, err);
                });
            };

            attach(qPrimary, Boolean(qFallback));
            unsubscribers.push(() => {
                active = false;
                if (currentUnsub) {
                    try { currentUnsub(); } catch {}
                }
            });
        };

        const primaryQuery = primaryTargets.length === 1
            ? query(collection(db, 'notifications'), where('targetUserId', '==', primaryTargets[0]), orderBy('createdAt', 'desc'), limit(20))
            : query(collection(db, 'notifications'), where('targetUserId', 'in', primaryTargets), orderBy('createdAt', 'desc'), limit(20));

        const primaryFallbackQuery = primaryTargets.length === 1
            ? query(collection(db, 'notifications'), where('targetUserId', '==', primaryTargets[0]), limit(20))
            : query(collection(db, 'notifications'), where('targetUserId', 'in', primaryTargets), limit(20));

        subscribeStream('primary', primaryQuery, primaryFallbackQuery);

        if (needsSeparatePortalListener && user.portalId) {
            const portalQ = query(
                collection(db, 'notifications'),
                where('targetUserId', '==', user.portalId),
                orderBy('createdAt', 'desc'),
                limit(10)
            );
            const portalFallbackQ = query(
                collection(db, 'notifications'),
                where('targetUserId', '==', user.portalId),
                limit(10)
            );
            subscribeStream('portal', portalQ, portalFallbackQ);
        }

        return () => {
            unsubscribers.forEach(u => u());
        };
    }, [user?.id, user?.type, user?.isSuperAdmin, user?.employeeId, user?.portalId, (user as any)?.roleId]);

    const sendNotification = useCallback(async (
        targetUserId: string,
        message: string,
        type: 'success' | 'error' | 'info' | 'warning' = 'info',
        link?: AppView
    ) => {
        const notifId = uuidv4();
        const resolvedLink = link ? (APP_VIEW_TO_LINK[link] || link) : null;
        const newNotif: Notification = {
            id: notifId,
            targetUserId,
            type,
            message,
            read: false,
            timestamp: new Date().toISOString(),
            link: resolvedLink as any
        };

        // Instant local update (only if target matches the active user session)
        const isSelfOrBroadcast = targetUserId === user?.id || 
            targetUserId === user?.employeeId || 
            targetUserId === user?.portalId || 
            (targetUserId === 'all_admins' && (user?.type === UserType.ADMIN || user?.isSuperAdmin || (user?.type as string) === 'Staff')) ||
            (targetUserId === 'ROLE:employee' && (user?.type === UserType.EMPLOYEE || (user as any)?.isEmployee)) ||
            (targetUserId === `ROLE:${(user as any)?.roleId}`);

        if (isSelfOrBroadcast) {
            setNotifications(prev => [newNotif, ...prev.filter(n => n.id !== notifId)]);
        }

        // Persist strictly via secure Cloud Function (UDF-AUD-11, UDF-AUD-108)
        try {
            const sendFn = httpsCallable<{ id: string; targetUserId: string; message: string; type: string; link: any }, { success: boolean }>(functions, 'sendNotificationServer');
            await sendFn({
                id: notifId,
                targetUserId,
                message,
                type,
                link: resolvedLink as any
            });
        } catch (serverErr) {
            console.warn("Failed to persist notification via Cloud Function:", serverErr);
        }

    }, [user]);

    const markNotificationAsRead = useCallback(async (id: string) => {
        setNotifications(prev => prev.map(n => n.id === id ? { ...n, read: true } : n));
        try {
            const authUid = auth.currentUser?.uid || user?.id;
            const notif = notifications.find(n => n.id === id);
            const isBroadcast = notif && (notif.targetUserId === 'all_admins' || notif.targetUserId === 'admin' || notif.targetUserId.startsWith('ROLE:'));
            const alreadyInReadBy = Array.isArray((notif as any)?.readBy) && authUid && (notif as any).readBy.includes(authUid);
            if (isBroadcast) {
                // #566: Always write auth.currentUser.uid into readBy to satisfy firestore.rules
                if (authUid && !alreadyInReadBy) {
                    await updateDoc(doc(db, 'notifications', id), {
                        readBy: arrayUnion(authUid)
                    });
                }
            } else {
                await updateDoc(doc(db, 'notifications', id), {
                    read: true,
                    ...(authUid && !alreadyInReadBy ? { readBy: arrayUnion(authUid) } : {})
                });
            }
        } catch (err) {
            console.warn("Failed to mark notification read in Firestore:", err);
        }
    }, [notifications, user?.id]);

    const markAllNotificationsAsRead = useCallback(async (userId: string) => {
        const myTargets = new Set<string>([userId]);
        if (user?.id) myTargets.add(user.id);
        if (user?.employeeId) myTargets.add(user.employeeId);
        if (user?.portalId) myTargets.add(user.portalId);
        if ((user as any)?.roleId && (user as any).roleId !== 'guest' && (user as any).roleId !== 'candidate') {
            myTargets.add(`ROLE:${(user as any).roleId}`);
        }
        if (user?.type === UserType.EMPLOYEE || (user as any)?.isEmployee) {
            myTargets.add('ROLE:employee');
            myTargets.add('ROLE:role-security-guard');
        }
        const isVendor = (user as any)?.isBgvVendor || (user as any)?.roleId === 'role-bgv-vendor' || (user as any)?.roleId === 'bgv-vendor';
        const isGlobalAdmin = !isVendor && (
            user?.isSuperAdmin === true ||
            (user as any)?.roleId === 'role-super-admin' ||
            (user as any)?.roleId === 'super-admin'
        );
        if (isGlobalAdmin) {
            myTargets.add('all_admins');
            myTargets.add('admin');
        }

        setNotifications(prev => prev.map(n => {
            if (myTargets.has(n.targetUserId)) {
                return { ...n, read: true };
            }
            return n;
        }));

        try {
            const authUid = auth.currentUser?.uid || user?.id;
            const batch = writeBatch(db);
            const unread = notifications.filter(n => !n.read && myTargets.has(n.targetUserId));
            let opCount = 0;
            unread.slice(0, 50).forEach(n => {
                const isBroadcast = n.targetUserId === 'all_admins' || n.targetUserId === 'admin' || n.targetUserId.startsWith('ROLE:');
                const alreadyInReadBy = Array.isArray((n as any).readBy) && authUid && (n as any).readBy.includes(authUid);
                if (isBroadcast) {
                    // #566: Always write auth.currentUser.uid into readBy to satisfy firestore.rules
                    if (authUid && !alreadyInReadBy) {
                        batch.update(doc(db, 'notifications', n.id), {
                            readBy: arrayUnion(authUid)
                        });
                        opCount++;
                    }
                } else {
                    batch.update(doc(db, 'notifications', n.id), {
                        read: true,
                        ...(authUid && !alreadyInReadBy ? { readBy: arrayUnion(authUid) } : {})
                    });
                    opCount++;
                }
            });
            if (opCount > 0) {
                await batch.commit();
            }
        } catch (err) {
            console.warn("Failed to batch update notifications in Firestore:", err);
        }
    }, [notifications, user]);

    const value: NotificationContextType = {
        notifications,
        setNotifications,
        sendNotification,
        markNotificationAsRead,
        markAllNotificationsAsRead
    };

    return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
};

export const useNotifications = () => {
    const context = useContext(NotificationContext);
    if (context === undefined) {
        throw new Error('useNotifications must be used within a NotificationProvider');
    }
    return context;
};

