import { db } from '../firebase/config';
import { collection, addDoc, updateDoc, doc, query, where, onSnapshot, orderBy, limit, writeBatch, serverTimestamp, arrayUnion } from 'firebase/firestore';
import { Notification } from '../../types';

const NOTIF_COL = 'notifications';

export const sendFirestoreNotification = async (
    targetUserId: string,
    message: string,
    type: 'success' | 'error' | 'info' | 'warning' = 'info',
    link?: string
) => {
    try {
        const { httpsCallable } = await import('firebase/functions');
        const { functions } = await import('../firebase/config');
        const sendFn = httpsCallable<{ targetUserId: string; message: string; type: string; link?: string | null }, { success: boolean }>(functions, 'sendNotificationServer');
        await sendFn({ targetUserId, message, type, link: link || null });
    } catch (error) {
        // M-08: Removed dead client addDoc fallback (notifications create is denied by firestore.rules)
        console.error("Error sending notification via server function:", error);
    }
};

export const subscribeToNotifications = (
    userId: string,
    roleId: string | undefined,
    callback: (notifs: Notification[]) => void,
    portalId?: string
) => {
    // Query: Target User OR Role OR Portal ID
    // Firestore "OR" queries need "in" operator or separate listeners. 
    // For simplicity, we use "targetUserId" field to store either userId, Portal ID, OR "ROLE:{roleId}".
    // And query `where("targetUserId", "in", targets)`

    const targets = Array.from(new Set([userId, roleId ? `ROLE:${roleId}` : '', portalId || ''].filter(Boolean)));

    const unsubs: (() => void)[] = [];
    const targetMaps = new Map<string, Map<string, Notification>>();

    targets.forEach(target => {
        const q = query(
            collection(db, NOTIF_COL),
            where("targetUserId", "==", target),
            orderBy("createdAt", "desc"),
            limit(50)
        );

        const unsub = onSnapshot(q, (snap) => {
            const perTarget = new Map<string, Notification>();
            snap.forEach(docSnap => {
                const data = docSnap.data();
                let timeVal = data.timestamp;
                if (data.createdAt) {
                    if (typeof data.createdAt.toDate === 'function') {
                        timeVal = data.createdAt.toDate().toISOString();
                    } else if (typeof data.createdAt === 'string') {
                        timeVal = data.createdAt;
                    }
                }
                perTarget.set(docSnap.id, {
                    id: docSnap.id,
                    ...data,
                    timestamp: timeVal || new Date().toISOString()
                } as Notification);
            });

            // Rebuild strictly per-target map so removals/changes on one query never clobber another listener (UDF-AUD-409)
            targetMaps.set(target, perTarget);

            const merged = new Map<string, Notification>();
            targetMaps.forEach((subMap) => {
                subMap.forEach((val, key) => merged.set(key, val));
            });

            const notifs = Array.from(merged.values()).slice(0, 100);
            notifs.sort((a, b) => {
                const timeA = new Date(a.timestamp || 0).getTime();
                const timeB = new Date(b.timestamp || 0).getTime();
                return timeB - timeA;
            });

            callback(notifs);
        }, (error) => {
            console.error(`Notification subscription error for target ${target}:`, error);
        });

        unsubs.push(unsub);
    });

    return () => {
        unsubs.forEach(u => u());
    };
};

export const markNotificationRead = async (notificationId: string, uid?: string, isBroadcast?: boolean) => {
    const ref = doc(db, NOTIF_COL, notificationId);
    // P4-APP-02: Shared ROLE:*/broadcast docs require readBy: arrayUnion(uid) per firestore.rules
    if (isBroadcast && uid) {
        await updateDoc(ref, { readBy: arrayUnion(uid) });
        return;
    }
    await updateDoc(ref, { read: true, ...(uid ? { readBy: arrayUnion(uid) } : {}) });
};

export const markAllRead = async (userId: string, currentNotifs: Notification[], portalId?: string) => {
    const ownedTargets = new Set([userId, portalId].filter(Boolean));
    const unread = currentNotifs.filter(n => !n.read).slice(0, 450);

    if (unread.length === 0) return;

    const batch = writeBatch(db);
    let ops = 0;
    unread.forEach(n => {
        const ref = doc(db, NOTIF_COL, n.id);
        const isBroadcast = n.targetUserId === 'all_admins' || n.targetUserId === 'admin' || String(n.targetUserId || '').startsWith('ROLE:');
        if (isBroadcast) {
            if (userId) {
                batch.update(ref, { readBy: arrayUnion(userId) });
                ops++;
            }
        } else if (ownedTargets.has(n.targetUserId)) {
            batch.update(ref, { read: true, ...(userId ? { readBy: arrayUnion(userId) } : {}) });
            ops++;
        }
    });

    if (ops === 0) return;
    try {
        await batch.commit();
    } catch (error) {
        console.error("Error batch marking read:", error);
    }
};

