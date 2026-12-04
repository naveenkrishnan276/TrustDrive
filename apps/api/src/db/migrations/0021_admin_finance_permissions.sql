-- The admin can also do the finance steps (record buyer payments, approve expenses, pay sellers, adjust
-- journals), so a company with a single back-office person can complete every step. Mirrors
-- ROLE_PERMISSIONS in packages/domain/src/permissions.ts.
insert into identity.role_permissions (role_id, permission_id)
select r.id, p.id from identity.roles r, identity.permissions p
where r.code = 'admin'
  and p.code in ('finance.expense.approve', 'finance.payout.manage', 'finance.journal.adjust', 'commerce.payment.record')
on conflict do nothing;
