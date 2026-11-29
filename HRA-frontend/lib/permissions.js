// lib/permissions.js
// Single source of truth for Role-Based Access Control (RBAC) across UI, API routes, and middleware.
// Edge-compatible (no Node.js built-ins or Prisma imports).

export const ROLES = {
  ADMIN: "ADMIN",
  HANDICAPPER: "HANDICAPPER",
  MANAGER: "MANAGER",
};

export const ALL_ROLES = [ROLES.ADMIN, ROLES.HANDICAPPER, ROLES.MANAGER];

export const ROLE_LABELS = {
  [ROLES.ADMIN]: "Admin",
  [ROLES.HANDICAPPER]: "Handicapper",
  [ROLES.MANAGER]: "Manager",
};

/**
 * Central permission table mapping each action/feature to the allowed roles.
 */
export const PERMISSIONS = {
  UPLOAD_FILES: [ROLES.ADMIN],
  OVERRIDE_RATING: [ROLES.HANDICAPPER],
  SUBMIT_RACE: [ROLES.HANDICAPPER],
  GENERATE_RATINGS: [ROLES.ADMIN, ROLES.HANDICAPPER],
  VIEW_DASHBOARD: ALL_ROLES,
  VIEW_RATING_ENGINE: ALL_ROLES,
  VIEW_MIS: ALL_ROLES,
  VIEW_AUDIT: ALL_ROLES,
  EXPORT_REPORTS: ALL_ROLES,
  MANAGE_USERS_SETTINGS: [ROLES.ADMIN],
};

/**
 * Central route permission table for API routes and protected pages.
 * Each entry maps an exact path (or prefix) to allowed roles and permission key.
 */
export const ROUTE_PERMISSIONS = [
  { path: "/api/upload", roles: PERMISSIONS.UPLOAD_FILES, permission: "UPLOAD_FILES" },
  { path: "/upload", roles: PERMISSIONS.UPLOAD_FILES, permission: "UPLOAD_FILES" },
  { path: "/api/rating-engine/override", roles: PERMISSIONS.OVERRIDE_RATING, permission: "OVERRIDE_RATING" },
  { path: "/api/rating-engine/submit", roles: PERMISSIONS.SUBMIT_RACE, permission: "SUBMIT_RACE" },
  { path: "/api/rating-engine/re-rate", roles: PERMISSIONS.GENERATE_RATINGS, permission: "GENERATE_RATINGS" },
  { path: "/api/rating-engine/export", roles: PERMISSIONS.EXPORT_REPORTS, permission: "EXPORT_REPORTS" },
  { path: "/api/rating-engine/races", roles: PERMISSIONS.VIEW_RATING_ENGINE, permission: "VIEW_RATING_ENGINE" },
  { path: "/api/mis/export", roles: PERMISSIONS.EXPORT_REPORTS, permission: "EXPORT_REPORTS" },
  { path: "/api/mis", roles: PERMISSIONS.VIEW_MIS, permission: "VIEW_MIS" },
  { path: "/api/audit/export", roles: PERMISSIONS.EXPORT_REPORTS, permission: "EXPORT_REPORTS" },
  { path: "/api/audit", roles: PERMISSIONS.VIEW_AUDIT, permission: "VIEW_AUDIT" },
  { path: "/api/dashboard/stats", roles: PERMISSIONS.VIEW_DASHBOARD, permission: "VIEW_DASHBOARD" },
  { path: "/api/model-info", roles: PERMISSIONS.VIEW_RATING_ENGINE, permission: "VIEW_RATING_ENGINE" },
  { path: "/api/auth/logout", roles: ALL_ROLES, permission: "AUTHENTICATED" },
  { path: "/api/auth/me", roles: ALL_ROLES, permission: "AUTHENTICATED" },
  { path: "/dashboard", roles: PERMISSIONS.VIEW_DASHBOARD, permission: "VIEW_DASHBOARD" },
  { path: "/rating-engine", roles: PERMISSIONS.VIEW_RATING_ENGINE, permission: "VIEW_RATING_ENGINE" },
  { path: "/mis", roles: PERMISSIONS.VIEW_MIS, permission: "VIEW_MIS" },
  { path: "/audit", roles: PERMISSIONS.VIEW_AUDIT, permission: "VIEW_AUDIT" },
];

/**
 * Checks whether a role has the given permission key.
 */
export function canPerform(role, permissionKey) {
  if (!role || !permissionKey) return false;
  const allowed = PERMISSIONS[permissionKey];
  return Array.isArray(allowed) ? allowed.includes(role) : false;
}

/**
 * Finds the matching ROUTE_PERMISSIONS rule (exact or longest prefix match).
 */
export function getRoutePermission(pathname) {
  if (!pathname) return null;
  const clean = pathname.endsWith("/") && pathname.length > 1 ? pathname.slice(0, -1) : pathname;
  let best = null;
  for (const rule of ROUTE_PERMISSIONS) {
    if (clean === rule.path || clean.startsWith(`${rule.path}/`)) {
      if (!best || rule.path.length > best.path.length) {
        best = rule;
      }
    }
  }
  return best;
}

/**
 * Checks whether a role is allowed for the given pathname.
 */
export function isRoleAllowedForRoute(role, pathname) {
  const rule = getRoutePermission(pathname);
  if (!rule) return Boolean(role);
  return Boolean(role && rule.roles.includes(role));
}

/**
 * Formats an internal role constant ("MANAGER") as display text ("Manager").
 */
export function formatRoleLabel(role) {
  if (!role) return "User";
  return ROLE_LABELS[role] || role;
}
