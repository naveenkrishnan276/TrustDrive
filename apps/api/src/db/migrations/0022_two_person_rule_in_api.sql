-- The two-person rule (a different person approves what someone created or uploaded) is enforced by the
-- API (AuthzService.requireSecondPerson), because SINGLE_OPERATOR_MODE lets the admin of a one-person
-- company approve their own work. These constraints enforced it unconditionally, so they go; the audit
-- log still records who did each step.
alter table finance.expenses drop constraint expenses_check;
alter table finance.payouts drop constraint payouts_check;
alter table finance.bank_accounts drop constraint bank_accounts_check;
alter table vehicle.rto_transfer_documents drop constraint rto_transfer_documents_check;
