/**
 * Permission and role codes. The database (identity.roles / permissions / role_permissions) is seeded
 * from the same lists by migration 0002; keep them in sync.
 * See docs/architecture/06-security.md §1–2.
 */
export const PERMISSIONS = [
  // identity
  'identity.staff.manage',
  'identity.role.assign',
  'identity.role.assign_privileged',
  'identity.device.manage',
  // acquisition
  'acquisition.case.read',
  'acquisition.case.manage',
  'acquisition.route.decide',
  'acquisition.route.override',
  // ops
  'ops.task.read',
  'ops.task.manage',
  // catalog / config
  'catalog.manage',
  'settings.manage',
  // inspection
  'inspection.job.read',
  'inspection.job.manage',
  'inspection.perform',
  'inspection.qc.review',
  // vehicle, valuation, purchase, inventory
  'vehicle.manage',
  'vehicle.lookup',
  'valuation.manage',
  'acquisition.offer.manage',
  'acquisition.offer.approve',
  'acquisition.po.manage',
  'inventory.manage',
  // listings & commerce
  'listing.manage',
  'listing.price.manage',
  'addon.manage',
  'commerce.test_drive.manage',
  'commerce.sale.manage',
  'commerce.payment.record',
  'rto.transfer.manage',
  // dealers & auctions
  'dealer.manage',
  'auction.manage',
  'auction.bid.place',
  'trade.buy',
  // finance
  'finance.ledger.read',
  'finance.expense.create',
  'finance.expense.approve',
  'finance.payout.manage',
  'finance.journal.adjust',
  // reporting
  'reports.read',
  // media
  'media.restricted.read',
  // audit
  'audit.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = [
  'customer',
  'seller',
  'dealer_member',
  'inspector',
  'senior_inspector',
  'qc_reviewer',
  'qc_lead',
  'ops',
  'pricing_manager',
  'admin',
  'finance',
  'super_admin',
] as const;
export type Role = (typeof ROLES)[number];

/** Roles that count as staff (back-office / field) and therefore need staff-grade sessions. */
export const STAFF_ROLES: readonly Role[] = [
  'inspector',
  'senior_inspector',
  'qc_reviewer',
  'qc_lead',
  'ops',
  'pricing_manager',
  'admin',
  'finance',
  'super_admin',
];

/** Roles that must complete TOTP (authenticator app) in addition to phone OTP. */
export const MFA_REQUIRED_ROLES: readonly Role[] = ['admin', 'finance', 'super_admin', 'pricing_manager'];

/** Roles only a super_admin may grant (privilege escalation guard). */
export const PRIVILEGED_ROLES: readonly Role[] = ['admin', 'finance', 'super_admin'];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  customer: [],
  seller: [],
  dealer_member: ['auction.bid.place', 'trade.buy'],
  inspector: ['inspection.perform'],
  senior_inspector: ['inspection.perform'],
  qc_reviewer: ['acquisition.case.read', 'inspection.job.read', 'inspection.qc.review'],
  qc_lead: ['acquisition.case.read', 'identity.device.manage', 'inspection.job.read', 'inspection.qc.review', 'inspection.job.manage'],
  ops: [
    'acquisition.case.read',
    'acquisition.case.manage',
    'ops.task.read',
    'ops.task.manage',
    'media.restricted.read',
    'inspection.job.read',
    'inspection.job.manage',
    'vehicle.manage',
    'acquisition.offer.manage',
    'acquisition.po.manage',
    'inventory.manage',
    'finance.expense.create',
    'listing.manage',
    'commerce.test_drive.manage',
    'commerce.sale.manage',
    'dealer.manage',
    'auction.manage',
    'rto.transfer.manage',
    'vehicle.lookup',
  ],
  pricing_manager: [
    'acquisition.case.read',
    'ops.task.read',
    'inspection.job.read',
    'valuation.manage',
    'acquisition.offer.manage',
    'acquisition.offer.approve',
    'vehicle.manage',
    'listing.price.manage',
    'listing.manage',
    'reports.read',
    'vehicle.lookup',
    'addon.manage',
  ],
  admin: [
    'identity.staff.manage',
    'identity.role.assign',
    'identity.device.manage',
    'acquisition.case.read',
    'acquisition.case.manage',
    'acquisition.route.decide',
    'acquisition.route.override',
    'ops.task.read',
    'ops.task.manage',
    'catalog.manage',
    'settings.manage',
    'media.restricted.read',
    'audit.read',
    'inspection.job.read',
    'inspection.job.manage',
    'inspection.qc.review',
    'vehicle.manage',
    'valuation.manage',
    'acquisition.offer.manage',
    'acquisition.offer.approve',
    'acquisition.po.manage',
    'inventory.manage',
    'finance.ledger.read',
    'finance.expense.create',
    // Also the finance steps (migration 0021), so a company with one back-office person can run alone.
    'finance.expense.approve',
    'finance.payout.manage',
    'finance.journal.adjust',
    'commerce.payment.record',
    'listing.manage',
    'listing.price.manage',
    'commerce.test_drive.manage',
    'commerce.sale.manage',
    'dealer.manage',
    'auction.manage',
    'reports.read',
    'rto.transfer.manage',
    'vehicle.lookup',
    'addon.manage',
  ],
  finance: [
    'acquisition.case.read',
    'audit.read',
    'finance.ledger.read',
    'finance.expense.create',
    'finance.expense.approve',
    'finance.payout.manage',
    'finance.journal.adjust',
    'commerce.payment.record',
    'reports.read',
  ],
  super_admin: [
    'identity.staff.manage',
    'identity.role.assign',
    'identity.role.assign_privileged',
    'identity.device.manage',
    'acquisition.case.read',
    'ops.task.read',
    'catalog.manage',
    'settings.manage',
    'audit.read',
  ],
};

export type ScopeType = 'global' | 'city' | 'hub' | 'organisation';
