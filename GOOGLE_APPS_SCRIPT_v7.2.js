/**
 * UNIQUE DELTA FORCE - HR PORTAL 
 * Google Drive & Form Integration Script (Version 7.2 - PRECISE SYNC & EMAIL COLLECTION)
 * Uses direct JWT parsing to bypass API key restrictions.
 */

var _scriptProps = PropertiesService.getScriptProperties();
var ROOT_FOLDER_ID = _scriptProps.getProperty('ROOT_FOLDER_ID') || '';
var FIREBASE_API_KEY = _scriptProps.getProperty('FIREBASE_API_KEY') || '';
var FORM_ID = _scriptProps.getProperty('FORM_ID') || '';
var PROJECT_ID = "hr-portal-unique-delta";

function constantTimeEqual(a, b) {
  var sa = String(a || '');
  var sb = String(b || '');
  if (sa.length !== sb.length) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

var FOLDERS = {
    PENDING: 'Pending Employees',
    ACTIVE: 'Active Employees',
    RELIEVED: 'Relieved Employees',
    RECYCLE_BIN: 'Recycle Bin',
    BLOCKED: 'Blocked Employees'
};

function getFirestoreDocRest(idToken, collection, docId) {
  try {
    var firestoreUrl = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID + "/databases/(default)/documents/" + collection + "/" + encodeURIComponent(docId);
    var response = UrlFetchApp.fetch(firestoreUrl, {
      method: "get",
      headers: { "Authorization": "Bearer " + idToken },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) return null;
    return JSON.parse(response.getContentText());
  } catch (e) {
    return null;
  }
}

function checkFirestoreAccess(idToken, collection, docId) {
  return getFirestoreDocRest(idToken, collection, docId) !== null;
}

function extractStringArrayField(fieldObj) {
  if (!fieldObj || !fieldObj.arrayValue || !Array.isArray(fieldObj.arrayValue.values)) return [];
  var out = [];
  for (var i = 0; i < fieldObj.arrayValue.values.length; i++) {
    var v = fieldObj.arrayValue.values[i];
    if (v && typeof v.stringValue === 'string') out.push(v.stringValue);
  }
  return out;
}

function extractDocumentDisplayName(doc) {
  if (!doc || !doc.fields) return "";
  var f = doc.fields;
  if (f.applicantName && f.applicantName.stringValue) return f.applicantName.stringValue;
  if (f.fullName && f.fullName.stringValue) return f.fullName.stringValue;
  if (f.name && f.name.stringValue) return f.name.stringValue;
  return "";
}

function isDescendantOfRoot(item, rootId, depth) {
  if (!item) return false;
  var d = depth || 0;
  if (item.getId && item.getId() === rootId) return true;
  if (d > 6) return false;
  try {
    var parents = item.getParents();
    while (parents.hasNext()) {
      var p = parents.next();
      if (p.getId() === rootId) return true;
      if (isDescendantOfRoot(p, rootId, d + 1)) return true;
    }
  } catch (e) {}
  return false;
}

function findFolderInsideRoot(folderName) {
  if (!folderName) return null;
  var folders = DriveApp.getFoldersByName(folderName);
  while (folders.hasNext()) {
    var f = folders.next();
    if (isDescendantOfRoot(f, ROOT_FOLDER_ID, 0)) return f;
  }
  return null;
}

function sanitizeDriveSegment(val) {
  return String(val || "").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 120);
}

/**
 * CORE AUTHENTICATION: Verifies the token via Google's server-side API.
 * Uses identitytoolkit API as the primary verification method to ensure
 * tokens are cryptographically validated by Google, not just decoded locally.
 */
function verifyFirebaseToken(idToken) {
  if (!idToken) {
    Logger.log("❌ No token provided.");
    return { isValid: false };
  }
  
  // Allow server-side Cloud Function calls (server-to-server secure channel)
  var scriptSecret = _scriptProps.getProperty('APPS_SCRIPT_SERVER_SECRET');
  if (scriptSecret && scriptSecret.length >= 32 && constantTimeEqual(idToken, scriptSecret)) {
    return { isValid: true, uid: "cloud_function_server", isSuperAdmin: true };
  }

  // Primary: Use Google's server-side API to verify the token
  return verifyViaApi(idToken);
}

/**
 * Fallback to Google API
 */
function verifyViaApi(idToken) {
  var url = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY;
  try {
    var response = UrlFetchApp.fetch(url, {
      method: "post",
      payload: JSON.stringify({ idToken: idToken }),
      contentType: "application/json",
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) return { isValid: false };
    
    var result = JSON.parse(response.getContentText());
    var uid = result.users && result.users[0] && result.users[0].localId;
    if (!uid) return { isValid: false };
    
    var isSuperAdmin = false;
    var isStaff = false;
    var sitesManagedList = [];
    var fromStaffAccounts = false;
    try {
      // Check staff_accounts collection first (UDF-AUD-13, UDF-AUD-197, #529)
      var firestoreUrl = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID + "/databases/(default)/documents/staff_accounts/" + uid;
      var firestoreResponse = UrlFetchApp.fetch(firestoreUrl, {
        method: "get",
        headers: { "Authorization": "Bearer " + idToken },
        muteHttpExceptions: true
      });
      if (firestoreResponse.getResponseCode() === 200) {
        fromStaffAccounts = true;
      } else {
        // Fallback to legacy users collection if not found in staff_accounts
        firestoreUrl = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID + "/databases/(default)/documents/users/" + uid;
        firestoreResponse = UrlFetchApp.fetch(firestoreUrl, {
          method: "get",
          headers: { "Authorization": "Bearer " + idToken },
          muteHttpExceptions: true
        });
      }
      if (firestoreResponse.getResponseCode() === 200) {
        var userDoc = JSON.parse(firestoreResponse.getContentText());
        var isDisabled = userDoc.fields && userDoc.fields.isDisabled && userDoc.fields.isDisabled.booleanValue === true;
        var isActive = userDoc.fields && userDoc.fields.isActive ? userDoc.fields.isActive.booleanValue !== false : true;
        var isDeleted = !!(userDoc.fields && userDoc.fields.deletedAt && (userDoc.fields.deletedAt.stringValue || userDoc.fields.deletedAt.timestampValue));
        if (isDisabled || !isActive || isDeleted) {
          return { isValid: false, error: "ACCOUNT_DISABLED" };
        }
        var roleId = userDoc.fields && userDoc.fields.roleId && userDoc.fields.roleId.stringValue;
        var userType = userDoc.fields && userDoc.fields.type && userDoc.fields.type.stringValue;
        var restrictedRoles = ['role-bgv-vendor', 'role-security-guard', 'role-viewer', 'guest'];
        isSuperAdmin = (!isDisabled && (roleId === 'role-super-admin' || roleId === 'super-admin' || userType === 'SuperAdmin'));
        if (!isSuperAdmin && roleId && restrictedRoles.indexOf(roleId) !== -1) {
          return { isValid: false, error: "ROLE_RESTRICTED" };
        }

        if (userDoc.fields && userDoc.fields.sitesManaged) {
          sitesManagedList = extractStringArrayField(userDoc.fields.sitesManaged);
        }

        var permsMap = {};
        if (roleId) {
          var roleDoc = getFirestoreDocRest(idToken, "roles", roleId);
          if (roleDoc && roleDoc.fields) {
            if (roleDoc.fields.isDisabled && roleDoc.fields.isDisabled.booleanValue === true && !isSuperAdmin) {
              return { isValid: false, error: "ROLE_DISABLED" };
            }
            var rolePerms = extractStringArrayField(roleDoc.fields.permissions);
            for (var rp = 0; rp < rolePerms.length; rp++) {
              permsMap[rolePerms[rp]] = true;
            }
          }
        }
        if (userDoc.fields && userDoc.fields.permissionOverrides && userDoc.fields.permissionOverrides.mapValue && userDoc.fields.permissionOverrides.mapValue.fields) {
          var ovFields = userDoc.fields.permissionOverrides.mapValue.fields;
          for (var ovKey in ovFields) {
            if (ovFields.hasOwnProperty(ovKey) && ovFields[ovKey] && typeof ovFields[ovKey].booleanValue === 'boolean') {
              permsMap[ovKey] = ovFields[ovKey].booleanValue;
            }
          }
        }

        // #529: Accept active staff_accounts docs even when legacy `type` field is absent
        isStaff = !isDisabled && isActive && !isDeleted && (isSuperAdmin || fromStaffAccounts || userType === 'Admin' || userType === 'Staff');
      }
    } catch (err) {}
    
    return { isValid: true, uid: uid, isSuperAdmin: isSuperAdmin, isStaff: isStaff, permissions: permsMap || {}, sitesManaged: sitesManagedList };
  } catch(e) { return { isValid: false }; }
}

function hasDrivePermission(authInfo, permList) {
  if (!authInfo || !authInfo.isValid) return false;
  if (authInfo.isSuperAdmin) return true;
  if (!authInfo.isStaff) return false;
  var perms = authInfo.permissions || {};
  for (var i = 0; i < permList.length; i++) {
    if (perms[permList[i]] === true) return true;
  }
  return false;
}

/**
 * MAIN ENTRY POINT
 */
function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    
    // 🛡️ SECURITY: Verify Auth FIRST
    var authInfo = verifyFirebaseToken(data.token);
    if (!authInfo.isValid) {
      return reply({ success: false, error: "Unauthorized: Invalid or missing Firebase Authentication Token" });
    }
    
    var actionPermissionsMap = {
      'permanent_delete_employee': [], // Strictly SuperAdmin only
      'delete_employee': ['DELETE_EMPLOYEE', 'DELETE_SUBMISSION'],
      'restore_employee': ['EMPLOYEES_ACTION_RESTORE', 'DELETE_EMPLOYEE'],
      'relieve_employee': ['EMPLOYEES_ACTION_RELIEVE', 'RESIGNATIONS_APPROVE'],
      'rejoin_employee': ['EMPLOYEES_ACTION_REJOIN'],
      'block_employee': ['EMPLOYEES_EDIT_PROFILE', 'SUBMISSIONS_REJECT'],
      'unblock_employee': ['EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_ACTION_RESTORE'],
      'approve_employee': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE'],
      'rename_employee_folder': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_CORRECT_ID'],
      'copy_folder_contents': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_ACTION_REJOIN'],
      'copy_specific_subfolders': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE', 'EMPLOYEES_ACTION_REJOIN'],
      'create_employee_folder': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE'],
      'sync_folder': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE'],
      'submit_to_form': ['SUBMISSIONS_APPROVE', 'EMPLOYEES_EDIT_PROFILE']
    };

    if (actionPermissionsMap.hasOwnProperty(data.action)) {
      if (data.action === 'permanent_delete_employee') {
        if (!authInfo.isSuperAdmin) {
          return reply({ success: false, error: "Forbidden: Permanent Drive folder deletion requires SuperAdmin privileges" });
        }
      } else if (!hasDrivePermission(authInfo, actionPermissionsMap[data.action])) {
        return reply({ success: false, error: "Forbidden: Insufficient Drive permission for action '" + data.action + "'" });
      }
      // #528 & GAS-01: Enforce sitesManaged verification for non-global staff on site-linked Drive actions (incl. folder copy)
      if (!authInfo.isSuperAdmin && data.action !== 'submit_to_form') {
        var pMap = authInfo.permissions || {};
        var hasGlobalDriveScope = pMap['EMPLOYEES_VIEW_SCOPE_ALL'] === true || pMap['SUBMISSIONS_VIEW_SCOPE_ALL'] === true || pMap['MANAGE_ALL_SITES'] === true;
        if (!hasGlobalDriveScope) {
          var managed = authInfo.sitesManaged || [];
          var idsToVerify = [];
          if (data.action === 'copy_folder_contents' || data.action === 'copy_specific_subfolders') {
            var srcId = data.sourceFolderName ? String(data.sourceFolderName).split(' - ')[0].trim() : '';
            var dstId = data.targetFolderName ? String(data.targetFolderName).split(' - ')[0].trim() : '';
            if (!srcId || !dstId) {
              return reply({ success: false, error: "Forbidden: Missing source or target ID for site-scope verification." });
            }
            idsToVerify.push(srcId, dstId);
          } else {
            var targetIdForScope = data.uniqueId || (data.oldFolderName ? String(data.oldFolderName).split(' - ')[0].trim() : '');
            if (!targetIdForScope) {
              return reply({ success: false, error: "Forbidden: Missing target ID for site-scope verification." });
            }
            idsToVerify.push(targetIdForScope);
          }
          for (var vi = 0; vi < idsToVerify.length; vi++) {
            var verifyId = idsToVerify[vi];
            var sEmp = getFirestoreDocRest(data.token, "employees", verifyId);
            var sSub = sEmp ? null : getFirestoreDocRest(data.token, "onboarding_submissions", verifyId);
            var sDoc = sEmp || sSub;
            var sFields = (sDoc && sDoc.fields) ? sDoc.fields : {};
            var docSiteId = (sFields.currentSiteId && sFields.currentSiteId.stringValue) || (sFields.siteId && sFields.siteId.stringValue) || '';
            if (!sDoc || !docSiteId || managed.indexOf(docSiteId) === -1) {
              return reply({ success: false, error: "Forbidden: Target record is outside your assigned sites." });
            }
          }
        }
      }
    }

    // 📁 ACTIONS
    if (data.action === 'submit_to_form') {
      return submitToForm(data.fields, data.email);
    }
    if (data.action === 'copy_folder_contents') return handleCopyFolder(data.sourceFolderName, data.targetFolderName);
    if (data.action === 'copy_specific_subfolders') return handleCopySpecificSubfolders(data.sourceFolderName, data.targetFolderName, data.foldersToCopy);
    if (data.action === 'create_employee_folder') return handleCreateEmployeeFolder(data.employeeName, data.uniqueId);
    if (data.action === 'sync_folder') return handleSyncFolder(data.employeeName, data.uniqueId, data.folderName);
    if (data.action === 'rename_employee_folder') return renameFolder(data.oldFolderName, data.newFolderName);
    if (data.action === 'approve_employee') return approveEmployee(data.oldFolderName, data.newFolderName);
    
    // --- DELETION & BLOCK ACTIONS ---
    if (data.action === 'delete_employee') return moveFolderAction(data.employeeName, data.uniqueId, FOLDERS.RECYCLE_BIN, data.folderName);
    if (data.action === 'restore_employee') {
      var isAlreadyActive = data.targetFolder === FOLDERS.ACTIVE || (data.uniqueId && (/^HY\d+/i.test(data.uniqueId) || data.uniqueId.indexOf('ACTIVE') !== -1));
      var restoreTarget = isAlreadyActive ? FOLDERS.ACTIVE : FOLDERS.PENDING;
      return moveFolderAction(data.employeeName, data.uniqueId, restoreTarget, data.folderName);
    }
    if (data.action === 'permanent_delete_employee') return permanentDeleteAction(data.employeeName, data.uniqueId, data.folderName);
    if (data.action === 'block_employee') return moveFolderAction(data.employeeName, data.uniqueId, FOLDERS.BLOCKED, data.folderName);
    if (data.action === 'relieve_employee') return moveFolderAction(data.employeeName, data.uniqueId, FOLDERS.RELIEVED, data.folderName);
    if (data.action === 'rejoin_employee') return moveFolderAction(data.employeeName, data.uniqueId, FOLDERS.ACTIVE, data.folderName);
    if (data.action === 'unblock_employee') return moveFolderAction(data.employeeName, data.uniqueId, FOLDERS.ACTIVE, data.folderName);
    
    if (data.base64) {
      // 🛡️ SECURITY: Verify folder ownership & resolve authoritative employeeName from Firestore
      var resolvedName = "";
      var hasUploadAccess = authInfo.isSuperAdmin || false;
      if (data.uniqueId) {
        var empDoc = getFirestoreDocRest(data.token, "employees", data.uniqueId);
        var subDoc = empDoc ? null : getFirestoreDocRest(data.token, "onboarding_submissions", data.uniqueId);
        var drfDoc = (empDoc || subDoc) ? null : getFirestoreDocRest(data.token, "draft_submissions", data.uniqueId);
        var matchedDoc = empDoc || subDoc || drfDoc;
        if (matchedDoc) {
          hasUploadAccess = true;
          resolvedName = extractDocumentDisplayName(matchedDoc);
        }
      }
      if (!hasUploadAccess) {
        return reply({ success: false, error: "Forbidden: You do not have ownership access to this employee folder" });
      }
      if (resolvedName) {
        data.employeeName = resolvedName;
      } else if (!authInfo.isSuperAdmin) {
        data.employeeName = "Employee";
      }
      return handleUpload(data);
    }
    
    return reply({ success: false, error: "Invalid action or missing parameters" });
    
  } catch (error) {
    // #530: Log internal details server-side and return a generic error message to clients
    Logger.log("Critical Error: " + error.toString());
    return reply({ success: false, error: "An internal error occurred while processing the Drive request." });
  }
}

// --- FILE UPLOAD LOGIC ---

function handleUpload(data) {
  // #530: Allowlist safe document and image file extensions
  var safeFilename = sanitizeDriveSegment(data.filename || "document") || "document";
  var dotIdx = safeFilename.lastIndexOf('.');
  var ext = dotIdx !== -1 ? safeFilename.slice(dotIdx + 1).toLowerCase() : '';
  var allowedExts = ['pdf', 'jpg', 'jpeg', 'png', 'webp'];
  if (!ext || allowedExts.indexOf(ext) === -1) {
    return reply({ success: false, error: "File type not permitted. Allowed extensions: pdf, jpg, jpeg, png, webp." });
  }

  var root = DriveApp.getFolderById(ROOT_FOLDER_ID);
  var safeUniqueId = sanitizeDriveSegment(data.uniqueId);
  var safeEmpName = sanitizeDriveSegment(data.employeeName) || "Employee";
  var isPending = safeUniqueId && (safeUniqueId.indexOf('SUB-') === 0 || safeUniqueId.indexOf('UDF-') === 0);
  var targetParent = getOrCreateFolder(root, isPending ? FOLDERS.PENDING : FOLDERS.ACTIVE);
  
  var folderName = safeUniqueId ? (safeUniqueId + " - " + safeEmpName) : safeEmpName;
  var employeeFolder = getOrCreateFolder(targetParent, folderName);
  
  var subFolderName = "Joining Documents";
  if (data.operationName) {
     if (data.operationName.indexOf("Leave") !== -1) subFolderName = "Leave Requests";
  }
  
  var targetFolder = getOrCreateFolder(employeeFolder, subFolderName);
  var base64Data = data.base64.split(',')[1] || data.base64;
  if (base64Data.length > 14 * 1024 * 1024) {
    return reply({ success: false, error: "File exceeds 10MB limit" });
  }
  var decoded = Utilities.base64Decode(base64Data);
  var blob = Utilities.newBlob(decoded, "application/octet-stream", safeFilename);
  
  var file = targetFolder.createFile(blob);
  
  return reply({ success: true, url: file.getUrl(), fileId: file.getId() });
}

// --- APPROVE EMPLOYEE: Rename + Move from Pending to Active ---

function approveEmployee(oldFolderName, newFolderName) {
  try {
    var root = DriveApp.getFolderById(ROOT_FOLDER_ID);
    var pendingFolder = getOrCreateFolder(root, FOLDERS.PENDING);
    var activeFolder = getOrCreateFolder(root, FOLDERS.ACTIVE);
    
    // Search inside Pending Employees first
    var folders = pendingFolder.getFoldersByName(oldFolderName);
    if (folders.hasNext()) {
      var folder = folders.next();
      folder.setName(sanitizeDriveSegment(newFolderName) || newFolderName);
      folder.moveTo(activeFolder);
      Logger.log("✅ Approved: Renamed '" + oldFolderName + "' → '" + newFolderName + "' and moved to Active.");
      return reply({ success: true, message: "Folder renamed and moved to Active Employees" });
    }
    
    // Fallback scoped strictly inside ROOT_FOLDER_ID
    var scopedFolder = findFolderInsideRoot(oldFolderName);
    if (scopedFolder) {
      scopedFolder.setName(sanitizeDriveSegment(newFolderName) || newFolderName);
      scopedFolder.moveTo(activeFolder);
      Logger.log("⚠️ Approved (fallback inside root): Renamed and moved to Active.");
      return reply({ success: true, message: "Folder found in Root, renamed and moved to Active" });
    }
    
    Logger.log("❌ Approve failed: Folder not found: " + oldFolderName);
    return reply({ success: false, error: "Folder not found: " + oldFolderName });
  } catch (e) {
    Logger.log("❌ approveEmployee error: " + e.toString());
    return reply({ success: false, error: "Failed to approve Drive folder." });
  }
}

// --- RENAME FOLDER (Scoped strictly inside ROOT_FOLDER_ID) ---

function renameFolder(oldName, newName) {
  try {
    var folder = findFolderInsideRoot(oldName);
    if (folder) {
      folder.setName(sanitizeDriveSegment(newName) || newName);
      Logger.log("✅ Renamed: '" + oldName + "' → '" + newName + "'");
      return reply({ success: true, message: "Folder renamed successfully" });
    }
    Logger.log("⚠️ Rename: Folder not found inside root: " + oldName);
    return reply({ success: false, error: "Folder not found: " + oldName });
  } catch (e) {
    Logger.log("❌ renameFolder error: " + e.toString());
    return reply({ success: false, error: "Failed to rename Drive folder." });
  }
}

// --- MISC HANDLERS & HELPERS ---

// 👉 Updated to accept email parameter and call setRespondentEmail
function submitToForm(fields, email) {
  var form = FormApp.openById(FORM_ID);
  var response = form.createResponse();
  
  if (email) {
    try {
      response.setRespondentEmail(email);
    } catch (emailErr) {
      Logger.log("⚠️ Failed to set respondent email (check Form Settings): " + emailErr.toString());
    }
  }
  
  var items = form.getItems();
  
  function normalizeTitle(title) {
    if (!title) return "";
    return title.toString()
                .toLowerCase()
                .replace(/[\s\-_&()]+/g, '') // Remove spaces, dashes, underscores, ampersands, parentheses, etc.
                .replace(/and/g, '');        // Remove the word 'and' for 'and' vs '&' mismatch
  }

  // Pre-index items in a single pass to avoid O(fields * items) FormApp getTitle() RPC calls
  var exactItemMap = Object.create(null);
  var normItemMap = Object.create(null);
  for (var idx = 0; idx < items.length; idx++) {
    var formItem = items[idx];
    var rawTitle = formItem.getTitle();
    var exactKey = String(rawTitle || '').trim().toLowerCase();
    if (exactKey && !exactItemMap[exactKey]) {
      exactItemMap[exactKey] = formItem;
    }
    var normKey = normalizeTitle(rawTitle);
    if (normKey && !normItemMap[normKey]) {
      normItemMap[normKey] = formItem;
    }
  }
  
  fields.forEach(function(field) {
    if (field.value === undefined || field.value === null || String(field.value).trim() === "") {
      return;
    }
    
    var fieldExactKey = String(field.title || '').trim().toLowerCase();
    var item = exactItemMap[fieldExactKey] || normItemMap[normalizeTitle(field.title)];
    
    if (!item) {
      Logger.log("⚠️ Could not match field: " + field.title);
      return;
    }
    
    var type = item.getType();
    try {
      if (type === FormApp.ItemType.TEXT) {
        response.withItemResponse(item.asTextItem().createResponse(field.value));
      } else if (type === FormApp.ItemType.PARAGRAPH_TEXT) {
        response.withItemResponse(item.asParagraphTextItem().createResponse(field.value));
      } else if (type === FormApp.ItemType.MULTIPLE_CHOICE) {
        var val = String(field.value).trim();
        var choices = item.asMultipleChoiceItem().getChoices().map(function(c) { return c.getValue(); });
        var matchedChoice = choices.find(function(c) { return c.toLowerCase() === val.toLowerCase(); }) || val;
        response.withItemResponse(item.asMultipleChoiceItem().createResponse(matchedChoice));
      } else if (type === FormApp.ItemType.LIST) {
        var val = String(field.value).trim();
        var choices = item.asListItem().getChoices().map(function(c) { return c.getValue(); });
        var matchedChoice = choices.find(function(c) { return c.toLowerCase() === val.toLowerCase(); }) || val;
        response.withItemResponse(item.asListItem().createResponse(matchedChoice));
      } else if (type === FormApp.ItemType.CHECKBOX) {
        var chkVal = Array.isArray(field.value) ? field.value : [field.value];
        response.withItemResponse(item.asCheckboxItem().createResponse(chkVal));
      } else if (type === FormApp.ItemType.DATE) {
        response.withItemResponse(item.asDateItem().createResponse(new Date(field.value)));
      }
    } catch (err) {
      Logger.log("Error syncing field '" + field.title + "': " + err.toString());
    }
  });
  
  response.submit();
  return reply({ success: true, message: "Form synced" });
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateFolder(parent, name) {
  var folders = parent.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : parent.createFolder(name);
}

// --- DELETION HELPERS ---

var PROTECTED_BUCKET_NAMES = [FOLDERS.PENDING, FOLDERS.ACTIVE, FOLDERS.RELIEVED, FOLDERS.RECYCLE_BIN, FOLDERS.BLOCKED];
function isProtectedBucket(name) {
  var n = String(name || '').trim().toLowerCase();
  return PROTECTED_BUCKET_NAMES.some(function(b) { return String(b || '').toLowerCase() === n; });
}

function moveFolderAction(name, id, targetParentName, specificFolderName) {
  try {
    var root = DriveApp.getFolderById(ROOT_FOLDER_ID);
    var searchName = specificFolderName || (id + " - " + name);
    if (isProtectedBucket(searchName)) {
      return reply({ success: false, error: "Forbidden: Cannot move protected root bucket" });
    }
    var folder = findFolderInsideRoot(searchName);
    if (folder) {
      var targetParent = getOrCreateFolder(root, targetParentName);
      folder.moveTo(targetParent);
      return reply({ success: true, message: "Folder moved to " + targetParentName });
    }
    return reply({ success: true, message: "Folder not found" });
  } catch (e) { Logger.log("❌ moveFolderAction error: " + e.toString()); return reply({ success: false, error: "Failed to move Drive folder." }); }
}

function permanentDeleteAction(name, id, specificFolderName) {
  try {
    var searchName = specificFolderName || (id + " - " + name);
    if (isProtectedBucket(searchName)) {
      return reply({ success: false, error: "Forbidden: Cannot delete protected root bucket" });
    }
    var folder = findFolderInsideRoot(searchName);
    if (folder) {
      var folderId = folder.getId();
      Drive.Files.remove(folderId);
      return reply({ success: true, message: "Folder permanently wiped" });
    }
    return reply({ success: true, message: "No folder found" });
  } catch (e) { Logger.log("❌ permanentDeleteAction error: " + e.toString()); return reply({ success: false, error: "Failed to delete Drive folder." }); }
}

function handleCreateEmployeeFolder(employeeName, uniqueId) {
  try {
    var root = DriveApp.getFolderById(ROOT_FOLDER_ID);
    var isPending = uniqueId && (uniqueId.indexOf('SUB-') === 0 || uniqueId.indexOf('UDF-') === 0);
    var targetParent = getOrCreateFolder(root, isPending ? FOLDERS.PENDING : FOLDERS.ACTIVE);
    var safeEmpName = sanitizeDriveSegment(employeeName) || "Employee";
    var folderName = uniqueId ? (sanitizeDriveSegment(uniqueId) + " - " + safeEmpName) : safeEmpName;
    var employeeFolder = getOrCreateFolder(targetParent, folderName);
    return reply({ success: true, folderName: folderName, folderUrl: employeeFolder.getUrl(), folderId: employeeFolder.getId() });
  } catch (e) {
    Logger.log("❌ handleCreateEmployeeFolder error: " + e.toString());
    return reply({ success: false, error: "Failed to create Drive folder." });
  }
}

function handleSyncFolder(employeeName, uniqueId, currentFolder) {
  try {
    var safeEmpName = sanitizeDriveSegment(employeeName) || "Employee";
    var targetName = currentFolder || (uniqueId ? (sanitizeDriveSegment(uniqueId) + " - " + safeEmpName) : safeEmpName);
    var folder = findFolderInsideRoot(targetName);
    if (folder) {
      return reply({ success: true, folderName: folder.getName(), folderUrl: folder.getUrl(), folderId: folder.getId() });
    }
    return handleCreateEmployeeFolder(employeeName, uniqueId);
  } catch (e) {
    Logger.log("❌ handleSyncFolder error: " + e.toString());
    return reply({ success: false, error: "Failed to sync Drive folder." });
  }
}

function handleCopyFolder(sourceFolderName, targetFolderName) {
  try {
    var srcFolder = findFolderInsideRoot(sourceFolderName);
    if (!srcFolder) return reply({ success: false, error: "Source folder not found inside root: " + sourceFolderName });

    var dstFolder = findFolderInsideRoot(targetFolderName);
    if (!dstFolder) {
      var root = DriveApp.getFolderById(ROOT_FOLDER_ID);
      dstFolder = root.createFolder(sanitizeDriveSegment(targetFolderName) || targetFolderName);
    }

    copyAllContents(srcFolder, dstFolder);
    return reply({ success: true, message: "Folder contents copied successfully", targetUrl: dstFolder.getUrl() });
  } catch (e) {
    Logger.log("❌ handleCopyFolder error: " + e.toString());
    return reply({ success: false, error: "Failed to copy Drive folder contents." });
  }
}

function handleCopySpecificSubfolders(sourceFolderName, targetFolderName, foldersToCopy) {
  try {
    var srcFolder = findFolderInsideRoot(sourceFolderName);
    if (!srcFolder) return reply({ success: false, error: "Source folder not found inside root: " + sourceFolderName });

    var dstFolder = findFolderInsideRoot(targetFolderName);
    if (!dstFolder) return reply({ success: false, error: "Target folder not found inside root: " + targetFolderName });

    var subList = Array.isArray(foldersToCopy) ? foldersToCopy : [];
    for (var i = 0; i < subList.length; i++) {
      var subName = subList[i];
      var matchingSubs = srcFolder.getFoldersByName(subName);
      if (matchingSubs.hasNext()) {
        var subSrc = matchingSubs.next();
        var subDst = getOrCreateFolder(dstFolder, subName);
        copyAllContents(subSrc, subDst);
      }
    }
    return reply({ success: true, message: "Specific subfolders copied successfully" });
  } catch (e) {
    Logger.log("❌ handleCopySpecificSubfolders error: " + e.toString());
    return reply({ success: false, error: "Failed to copy Drive subfolders." });
  }
}

function copyAllContents(source, target) {
  var files = source.getFiles();
  while (files.hasNext()) {
    var file = files.next();
    file.makeCopy(file.getName(), target);
  }
  var subfolders = source.getFolders();
  while (subfolders.hasNext()) {
    var subfolder = subfolders.next();
    var targetSubfolder = getOrCreateFolder(target, subfolder.getName());
    copyAllContents(subfolder, targetSubfolder);
  }
}