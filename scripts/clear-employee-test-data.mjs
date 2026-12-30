import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';

/**
 * SEC-21 / P4-SEC-01: Ultra-Hardened Database Maintenance Script
 * 
 * CRITICAL SAFETY RULES:
 * 1. Strictly blocks accidental or unauthorized execution against production.
 * 2. Requires a live Firebase CLI session matching AUTHORIZED_SUPERADMIN_EMAIL (no hardcoded passphrase).
 * 3. Invokes firebase-tools via node directly (shell: false) to avoid command injection.
 * 4. Requires interactive multi-step confirmation before executing any delete command.
 */

const collectionsToPurge = [
  'employees',
  'onboarding_submissions',
  'draft_submissions',
  'correction_requests',
  'referral_invites',
  'staff_referral_invites',
  'leave_requests',
  'leaves',
  'account_updates',
  'resignations',
  'disciplinary_actions',
  'complaints',
  'reward_redemptions',
  'attendance',
  'user_engagement',
  'bgv_records',
  'leave_balances',
  'legacy_employee_imports',
  '_auth_attempts',
  'notifications'
];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve firebase-tools CLI JS entrypoint so we can execute with shell: false cleanly on Windows/macOS/Linux
function resolveFirebaseCliJs() {
  const candidates = [
    path.resolve(__dirname, '../node_modules/firebase-tools/lib/bin/firebase.js'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm/node_modules/firebase-tools/lib/bin/firebase.js') : '',
    '/usr/local/lib/node_modules/firebase-tools/lib/bin/firebase.js',
    '/usr/lib/node_modules/firebase-tools/lib/bin/firebase.js'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const firebaseCliJs = resolveFirebaseCliJs();
if (!firebaseCliJs) {
  console.error('[SECURITY BLOCK] Unable to locate firebase-tools CLI JS entrypoint. Install firebase-tools locally or globally.');
  process.exit(1);
}

function runFirebase(args, options = {}) {
  return execFileSync(process.execPath, [firebaseCliJs, ...args], {
    shell: false,
    ...options
  });
}

// 1. Detect Active Firebase Project & resolve aliases fail-closed (UDF-AUD-188)
let activeProject = '';
try {
  activeProject = String(runFirebase(['use'], { encoding: 'utf8' })).trim();
} catch (err) {
  console.error('[SECURITY BLOCK] Unable to verify active Firebase project. Aborting.');
  process.exit(1);
}

let resolvedProjectId = activeProject;
try {
  const rcPath = path.resolve(__dirname, '../.firebaserc');
  if (fs.existsSync(rcPath)) {
    const rc = JSON.parse(fs.readFileSync(rcPath, 'utf8'));
    const projectsMap = rc?.projects || {};
    const firstToken = activeProject.split(/\s+/)[0]?.trim();
    if (firstToken && projectsMap[firstToken]) {
      resolvedProjectId = projectsMap[firstToken];
    } else if (projectsMap[activeProject]) {
      resolvedProjectId = projectsMap[activeProject];
    }
  }
} catch {}

// Fail closed: any default/production/unrecognized project or prod project ID triggers strict gate
const isProduction =
  resolvedProjectId === 'hr-portal-unique-delta' ||
  activeProject.includes('hr-portal-unique-delta') ||
  activeProject.includes('production') ||
  activeProject.includes('default') ||
  !resolvedProjectId;

// 2. SuperAdmin Live Identity Gate (P4-SEC-01: no hardcoded passphrase; verify active Firebase CLI login)
const authorizedSuperAdminEmail = String(process.env.AUTHORIZED_SUPERADMIN_EMAIL || '').trim().toLowerCase();

console.log('====================================================');
console.log('  UDF FIRESTORE DATABASE PURGE - AUTHORIZATION CHECK');
console.log('====================================================');
console.log(`Active Firebase Project: ${activeProject}`);

if (isProduction) {
  console.error('\n🚨 [DANGER: PRODUCTION ENVIRONMENT DETECTED]');
  console.error('Target Project:', activeProject);
  console.error('Automated or unauthenticated deletion of production data is strictly prohibited.');

  if (!authorizedSuperAdminEmail) {
    console.error('\n❌ [ACCESS DENIED] Missing AUTHORIZED_SUPERADMIN_EMAIL environment variable.');
    console.error('Only a verified SuperAdmin can initiate database maintenance.');
    process.exit(1);
  }

  let loggedInEmails = [];
  try {
    const loginOut = String(runFirebase(['login:list', '--json'], { encoding: 'utf8' }));
    const parsed = JSON.parse(loginOut);
    const results = Array.isArray(parsed?.result) ? parsed.result : [];
    loggedInEmails = results
      .map((entry) => String(entry?.user?.email || '').trim().toLowerCase())
      .filter(Boolean);
  } catch (err) {
    console.error('\n❌ [ACCESS DENIED] Unable to verify active Firebase CLI login session.');
    process.exit(1);
  }

  if (!loggedInEmails.includes(authorizedSuperAdminEmail)) {
    console.error('\n❌ [ACCESS DENIED] Active Firebase CLI session does not match AUTHORIZED_SUPERADMIN_EMAIL.');
    console.error('Execution blocked.');
    process.exit(1);
  }

  if (!process.stdin.isTTY) {
    console.error('\n❌ [ACCESS DENIED] Interactive TTY required for production purge confirmation.');
    process.exit(1);
  }
}

// 3. Interactive Multi-Step Confirmation Prompt
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

const askQuestion = (query) => new Promise((resolve) => rl.question(query, resolve));

async function runSafePurge() {
  console.log(`\nTarget Collections (${collectionsToPurge.length}):`);
  console.log(collectionsToPurge.join(', '));
  console.log('\n----------------------------------------------------');

  const confirmProject = await askQuestion(`Type the EXACT project name to confirm (${activeProject}): `);
  if (confirmProject.trim() !== activeProject.trim()) {
    console.log('Project name mismatch. Aborted safely.');
    rl.close();
    process.exit(0);
  }

  const confirmWord = await askQuestion('Type "I CONFIRM COMPLETE DATA DELETION" to proceed: ');
  if (confirmWord.trim() !== 'I CONFIRM COMPLETE DATA DELETION') {
    console.log('Confirmation phrase mismatch. Aborted safely.');
    rl.close();
    process.exit(0);
  }

  rl.close();

  console.log('\n=== Starting Verified SuperAdmin Purge ===');
  for (const col of collectionsToPurge) {
    if (!/^[A-Za-z0-9_-]+$/.test(col)) {
      console.error(`[SECURITY SKIP] Invalid collection name: ${col}`);
      continue;
    }
    console.log(`\n--> Purging collection: ${col}...`);
    try {
      runFirebase(['firestore:delete', '-r', '-f', col], { stdio: 'inherit' });
      console.log(`[SUCCESS] Purged ${col}`);
    } catch (err) {
      console.error(`[ERROR] Failed to purge ${col}:`, err.message);
    }
  }

  console.log('\n=== Purge Completed ===');
}

runSafePurge().catch((err) => {
  console.error('Fatal error during purge:', err);
  process.exit(1);
});
