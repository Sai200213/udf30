// Quick Admin Setup Script
// Run this file ONCE to create your first admin user
// Usage: node src/utils/createAdmin.js
//
// SECURITY: Email and password MUST be provided as command-line arguments.
// Never hardcode credentials in source files.

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import { initializeApp } from 'firebase/app';
import { getAuth, createUserWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, doc, setDoc } from 'firebase/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function loadEnvVars() {
    for (const fileName of ['.env.local', '.env']) {
        const envPath = path.join(PROJECT_ROOT, fileName);
        if (!fs.existsSync(envPath)) continue;
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
            const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
            if (!match || process.env[match[1]] !== undefined) continue;
            let val = match[2].trim();
            if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
                val = val.slice(1, -1);
            }
            process.env[match[1]] = val;
        }
    }
}

function promptHidden(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        process.stdout.write(question);
        let value = '';
        const onData = (char) => {
            const str = char.toString('utf8');
            if (str === '\n' || str === '\r' || str === '\u0004') {
                process.stdin.removeListener('data', onData);
                process.stdout.write('\n');
                rl.close();
                resolve(value);
            } else if (str === '\u0003') {
                process.exit(1);
            } else if (str === '\u007f' || str === '\b') {
                value = value.slice(0, -1);
            } else {
                value += str;
            }
        };
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
            process.stdin.on('data', onData);
        } else {
            rl.question('', (ans) => { rl.close(); resolve(ans); });
        }
    });
}

// P4-SEC-02: Never accept plaintext passwords via CLI argv (exposed in shell history / process list)
const email = String(process.env.ADMIN_EMAIL || process.argv[2] || '').trim();
if (process.argv[3]) {
    console.error('❌ Do not pass passwords as command-line arguments. Use ADMIN_PASSWORD env var or interactive prompt.');
    process.exit(1);
}
if (!email) {
    console.error('❌ Usage: ADMIN_EMAIL=admin@yourcompany.com node src/utils/createAdmin.js');
    process.exit(1);
}

const password = process.env.ADMIN_PASSWORD || await promptHidden('Enter SuperAdmin password: ');

if (!password || password.length < 8 || !/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9\W_]/.test(password)) {
    console.error('❌ Password must be at least 8 characters and include uppercase, lowercase, and a number or symbol.');
    process.exit(1);
}

loadEnvVars();

const firebaseConfig = {
    apiKey: process.env.VITE_FIREBASE_API_KEY?.trim(),
    authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() || 'udfonline.in',
    projectId: process.env.VITE_FIREBASE_PROJECT_ID?.trim(),
    storageBucket: process.env.VITE_FIREBASE_STORAGE_BUCKET?.trim(),
    messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim(),
    appId: process.env.VITE_FIREBASE_APP_ID?.trim()
};

if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
    console.error('❌ Missing VITE_FIREBASE_API_KEY or VITE_FIREBASE_PROJECT_ID in environment or .env.local.');
    process.exit(1);
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

async function createAdminUser() {
    try {
        // Create authentication user
        const userCredential = await createUserWithEmailAndPassword(
            auth,
            email,
            password
        );

        const user = userCredential.user;
        console.log('✅ Firebase Auth user created:', user.uid);

        const username = email.split('@')[0];
        const staffPayload = {
            username,
            usernameLower: username.toLowerCase(),
            email: email.toLowerCase().trim(),
            name: 'Admin User',
            roleId: 'role-super-admin',
            isDisabled: false,
            createdAt: new Date().toISOString()
        };

        await setDoc(doc(db, 'staff_accounts', user.uid), staffPayload);

        console.log('✅ Admin user added to Firestore staff_accounts collection');
        console.log('\n🎉 Setup complete! You can now login with:');
        console.log(`   Email: ${email}`);
        console.log('   Password: (the password you provided)');

        process.exit(0);
    } catch (error) {
        console.error('❌ Error creating admin:', error.message);
        process.exit(1);
    }
}

createAdminUser();
