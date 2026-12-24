import log from "@/src/utils/logger";
/**
 * ONE-TIME MIGRATION: Apply validation rules to all Form Builder fields in Firestore.
 * 
 * This script reads the current sections, applies smart validation rules based on
 * field labels and types, then saves everything back in one write.
 * 
 * Run from the browser console (admin must be logged in):
 *   import('./src/utils/applyValidationRules').then(m => m.runMigration())
 * 
 * Or call from a component/button.
 */

import { doc, runTransaction } from 'firebase/firestore';
import { db } from '../firebase/config';
import { logSystemAction } from '../services/auditService';

const SETTINGS_COLLECTION = 'settings';
const FORM_SECTIONS_DOC_ID = 'form_sections';

// --- Validation Rule Definitions ---
// Maps field labels (lowercase) to their validation properties.

interface ValidationRule {
    allowedPattern?: 'alphabets' | 'numbers' | 'alphanumeric' | 'alphanumeric_special' | 'any';
    minLength?: number;
    maxLength?: number;
    minAge?: number;
    maxFileSizeMB?: number;
}

// Exact label matches (case-insensitive)
// Note: Name and bank fields use 'alphanumeric_special' to permit spaces, initials, hyphens, and apostrophes (UDF-AUD-110)
const EXACT_RULES: Record<string, ValidationRule> = {
    'full name': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    'phone number': { allowedPattern: 'numbers', minLength: 10, maxLength: 10 },
    'date of birth': { minAge: 18 },
    'height': { allowedPattern: 'alphanumeric', minLength: 1, maxLength: 10 },
    'identity marks': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 200 },
    'spouse name': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },

    // Reference Section
    'reference name': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    'reference relationship': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 50 },
    'reference address': { allowedPattern: 'alphanumeric_special', minLength: 5, maxLength: 300 },
    'reference contact no': { allowedPattern: 'numbers', minLength: 10, maxLength: 10 },

    // Family Details
    "father's name": { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    "father name": { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    "mother's name": { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    "mother name": { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    "father's mobile number": { allowedPattern: 'numbers', minLength: 10, maxLength: 10 },
    "mother's mobile number": { allowedPattern: 'numbers', minLength: 10, maxLength: 10 },

    // Government IDs
    'aadhar card no': { allowedPattern: 'numbers', minLength: 12, maxLength: 12 },
    'pan card no': { allowedPattern: 'alphanumeric', minLength: 10, maxLength: 10 },
    'uan no or epfo': { allowedPattern: 'alphanumeric', minLength: 5, maxLength: 25 },
    'esic no': { allowedPattern: 'alphanumeric', minLength: 5, maxLength: 20 },
    'esi no': { allowedPattern: 'alphanumeric', minLength: 5, maxLength: 20 },
    'pvc number (if yes)': { allowedPattern: 'alphanumeric', minLength: 3, maxLength: 30 },

    // Bank Details
    'bank name': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },
    'account no': { allowedPattern: 'numbers', minLength: 8, maxLength: 18 },
    'ifsc code': { allowedPattern: 'alphanumeric', minLength: 11, maxLength: 11 },
    'branch name': { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 },

    // Address
    'present address': { allowedPattern: 'alphanumeric_special', minLength: 10, maxLength: 500 },
    'permanent address': { allowedPattern: 'alphanumeric_special', minLength: 10, maxLength: 500 },

    // Job Details (text fields only)
    'previous company & experience': { allowedPattern: 'alphanumeric_special', minLength: 3, maxLength: 300 },
};

// Keyword-based fallback rules (if exact match not found)
function getKeywordRule(label: string): ValidationRule | null {
    const l = label.toLowerCase();

    // Phone/Mobile fields
    if (l.includes('phone') || l.includes('mobile') || l.includes('whatsapp') || l.includes('contact no')) {
        return { allowedPattern: 'numbers', minLength: 10, maxLength: 10 };
    }
    // Name fields
    if ((l.includes('name') && !l.includes('company')) || l.includes("father's") || l.includes("mother's")) {
        return { allowedPattern: 'alphanumeric_special', minLength: 2, maxLength: 100 };
    }
    // Address fields
    if (l.includes('address')) {
        return { allowedPattern: 'alphanumeric_special', minLength: 5, maxLength: 500 };
    }
    return null;
}


export async function runMigration() {
    log.log('🚀 Starting validation rules migration...');

    try {
        const docRef = doc(db, SETTINGS_COLLECTION, FORM_SECTIONS_DOC_ID);
        let updatedCount = 0;
        let skippedCount = 0;
        let missingDoc = false;

        await runTransaction(db, async (tx) => {
            const snap = await tx.get(docRef);
            if (!snap.exists()) {
                missingDoc = true;
                return;
            }
            const sections = snap.data().sections || [];
            updatedCount = 0;
            skippedCount = 0;

            const updatedSections = sections.map((section: any) => {
                const updatedFields = (section.fields || []).map((field: any) => {
                    // Skip Section Headers, Checkboxes, Information Text, or fields without a type
                    if (!field.type || ['Section Header', 'Checkbox (multiple choices)', 'Information Text', 'Radio Buttons'].includes(field.type)) {
                        skippedCount++;
                        return field;
                    }

                    const getValidationRules = (fLabel: string) => {
                        const lbl = (fLabel || '').toLowerCase().trim();
                        let rule: any = EXACT_RULES[lbl];
                        if (!rule && ['Text Input', 'Text Area'].includes(field.type)) {
                            rule = getKeywordRule(lbl) || undefined;
                        }
                        return rule || {};
                    };

                    const rule = getValidationRules(field.label);
                    const originalField = { ...field };

                    if (rule.allowedPattern && (!field.allowedPattern || field.allowedPattern === 'any')) {
                        field.allowedPattern = rule.allowedPattern;
                    }
                    if (['Text Input', 'Text Area'].includes(field.type)) {
                        if (rule.minLength !== undefined && field.minLength === undefined) {
                            field.minLength = rule.minLength;
                        }
                        if (rule.maxLength !== undefined && field.maxLength === undefined) {
                            field.maxLength = rule.maxLength;
                        }
                    }
                    if (field.type === 'Date Picker' && rule.minAge !== undefined && field.minAge === undefined) {
                        field.minAge = rule.minAge;
                    }
                    if (field.type === 'File Upload' && field.maxFileSizeMB === undefined) {
                        field.maxFileSizeMB = 5;
                    }

                    const hasChanged = JSON.stringify(originalField) !== JSON.stringify(field);
                    if (hasChanged) {
                        updatedCount++;
                        log.log(`  ✅ ${field.label} (${field.type}): Updated rules`);
                    } else {
                        skippedCount++;
                    }
                    return field;
                });
                return { ...section, fields: updatedFields };
            });

            // Save atomically inside transaction to prevent overwriting concurrent Form Builder edits (#595)
            tx.set(docRef, { sections: updatedSections }, { merge: true });
        });

        if (missingDoc) {
            console.error('❌ No form_sections document found in Firestore!');
            return { success: false, error: 'No form sections found' };
        }

        await logSystemAction('UPDATE', 'SETTINGS', `Applied validation rules migration (${updatedCount} updated, ${skippedCount} skipped)`).catch(() => {});

        log.log(`\n🎉 Migration complete!`);
        log.log(`   Updated: ${updatedCount} fields`);
        log.log(`   Skipped: ${skippedCount} fields (dropdowns, radios, or already configured)`);

        return { success: true, updated: updatedCount, skipped: skippedCount };
    } catch (err: any) {
        console.error('❌ Migration failed:', err);
        return { success: false, error: err.message };
    }
};
