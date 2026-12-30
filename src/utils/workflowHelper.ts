import { Site, StaffUser, WorkflowConfig, ApprovalLevel, Role, Permission } from '../../types';

const MODULE_SCOPE_PERMISSION_MAP: Record<WorkflowConfig['moduleId'], Permission> = {
  LEAVES: Permission.LEAVES_VIEW_SCOPE_ALL,
  ACCOUNT_UPDATES: Permission.ACCOUNT_UPDATES_VIEW_SCOPE_ALL,
  RESIGNATIONS: Permission.RESIGNATIONS_VIEW_SCOPE_ALL,
  SUBMISSIONS: Permission.SUBMISSIONS_VIEW_SCOPE_ALL,
};

/**
 * Checks if a specific role is assigned to supervise a site or has global approval authority
 * for the specified module scope permission (honoring individual staff permissionOverrides).
 * #583: Never leaks unrelated *_VIEW_SCOPE_ALL permissions across approval workflows.
 */
export function isRoleAssignedToSite(
  roleId: string,
  site: Site | undefined,
  staffUsers: StaffUser[],
  roles?: Role[],
  scopePermission?: Permission
): boolean {
  if (!site) return false;

  const isStaffActive = (u: StaffUser) =>
    !u.isDisabled && (u as any).status !== 'Inactive' && !(u as any).deletedAt;

  // P4-APP-06: Always skip disabled roles even when scopePermission is omitted
  const roleObj = roles?.find(r => r.id === roleId);
  if (roleObj && roleObj.isDisabled) {
    return false;
  }

  // 1. Check module-specific company-wide scope permission (honoring individual permissionOverrides)
  if (scopePermission) {
    const roleHasScope = Boolean(roleObj?.permissions?.includes(scopePermission));
    const hasScopedActiveStaff = staffUsers.some(u => {
      if (u.roleId !== roleId || !isStaffActive(u)) return false;
      const overrides = (u as any).permissionOverrides;
      if (overrides && overrides[scopePermission] !== undefined) {
        return Boolean(overrides[scopePermission]);
      }
      return roleHasScope;
    });
    if (hasScopedActiveStaff) {
      return true;
    }
  }

  // 2. Check if any active staff user with this role is explicitly assigned to this site
  return staffUsers.some(u => {
    if (u.roleId !== roleId || !isStaffActive(u)) return false;

    if (
      site.supervisorId === u.id ||
      (Array.isArray((site as any).supervisorIds) && (site as any).supervisorIds.includes(u.id)) ||
      (u.sitesManaged && u.sitesManaged.includes(site.id))
    ) {
      return true;
    }

    return false;
  });
}

/**
 * Calculates the effective approval level for a request.
 * If a lower workflow level has no role assigned to the site,
 * it checks the next level, and so on.
 */
export function getEffectiveApprovalLevel(
  currentLevel: number,
  site: Site | undefined,
  config: WorkflowConfig | undefined,
  staffUsers: StaffUser[],
  roles?: Role[],
  scopePermission?: Permission
): number {
  if (!config || !config.levels || config.levels.length === 0) {
    return currentLevel;
  }

  const resolvedScopePerm = scopePermission || MODULE_SCOPE_PERMISSION_MAP[config.moduleId];
  const sortedLevels = [...config.levels].sort((a, b) => a.level - b.level);
  const minLevel = sortedLevels[0].level;
  const maxLevel = sortedLevels[sortedLevels.length - 1].level;

  // P4-APP-06: Never escalate invalid/NaN levels straight to maxLevel
  let level = Number.isFinite(currentLevel) && currentLevel >= minLevel ? currentLevel : minLevel;

  if (level > maxLevel) {
    return level;
  }

  while (level < maxLevel) {
    const levelConfig = sortedLevels.find(l => l.level === level);
    if (!levelConfig) {
      level++;
      continue;
    }

    // Check if there is any staff user supervising the site with this level's role or module-specific global scope
    const isAssigned = isRoleAssignedToSite(levelConfig.roleId, site, staffUsers, roles, resolvedScopePerm);
    if (isAssigned) {
      return level;
    }

    // If not assigned, skip/escalate to the next level
    level++;
  }

  // Fallback to the final level if no intermediate levels are assigned
  return maxLevel;
}
