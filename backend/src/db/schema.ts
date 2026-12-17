import { pgTable, text, boolean, integer, serial, timestamp, numeric, jsonb, primaryKey, uniqueIndex, index, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const qty = (name: string) => numeric(name, { precision: 14, scale: 3, mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['admin', 'purchase', 'store', 'site'] }).notNull(),
  locationId: text('location_id'),
  active: boolean('active').notNull().default(true),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const materials = pgTable('materials', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  category: text('category').notNull().default('Other'),
  unit: text('unit').notNull(),
  description: text('description'),
  active: boolean('active').notNull().default(true),
});

export const locations = pgTable('locations', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  type: text('type', { enum: ['store', 'site'] }).notNull(),
  person: text('person'), contact: text('contact'), address: text('address'),
  active: boolean('active').notNull().default(true),
});

export const requests = pgTable('requests', {
  id: text('id').primaryKey(),
  siteId: text('site_id').notNull().references(() => locations.id),
  requestedBy: text('requested_by').notNull(),
  txnDate: text('txn_date').notNull(),
  remarks: text('remarks'),
  status: text('status', { enum: ['PENDING', 'APPROVED', 'REJECTED'] }).notNull().default('PENDING'),
  createdAt: ts('created_at').notNull().defaultNow(),
  reviewedBy: text('reviewed_by'), reviewedAt: ts('reviewed_at'), reviewNote: text('review_note'),
  transferId: text('transfer_id'), fromReceipt: text('from_receipt'), fromTransfer: text('from_transfer'),
}, t => [index('requests_status_idx').on(t.status)]);

export const requestItems = pgTable('request_items', {
  requestId: text('request_id').notNull().references(() => requests.id, { onDelete: 'cascade' }),
  code: text('code').notNull().references(() => materials.code),
  qty: qty('qty').notNull(),
  approvedQty: qty('approved_qty'),
}, t => [primaryKey({ columns: [t.requestId, t.code] }), check('req_qty_pos', sql`${t.qty} > 0`)]);

export const transfers = pgTable('transfers', {
  id: text('id').primaryKey(),
  docType: text('doc_type', { enum: ['DC', 'MTN'] }).notNull(),
  docNo: text('doc_no').notNull(),
  txnDate: text('txn_date').notNull(),
  fromLoc: text('from_loc').notNull().references(() => locations.id),
  toLoc: text('to_loc').notNull().references(() => locations.id),
  remarks: text('remarks'),
  status: text('status', { enum: ['DRAFT', 'PENDING', 'PARTIAL', 'RECEIVED', 'CLOSED', 'CANCELLED'] }).notNull().default('DRAFT'),
  createdBy: text('created_by').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  dispatchedBy: text('dispatched_by'), dispatchedAt: ts('dispatched_at'),
}, t => [uniqueIndex('transfers_doc_uq').on(t.docType, t.docNo), check('tr_diff_loc', sql`${t.fromLoc} <> ${t.toLoc}`)]);

export const transferItems = pgTable('transfer_items', {
  transferId: text('transfer_id').notNull().references(() => transfers.id, { onDelete: 'cascade' }),
  code: text('code').notNull().references(() => materials.code),
  qty: qty('qty').notNull(),
  remarks: text('remarks'),
}, t => [primaryKey({ columns: [t.transferId, t.code] }), check('ti_qty_pos', sql`${t.qty} > 0`)]);

export const receipts = pgTable('receipts', {
  id: text('id').primaryKey(),
  transferId: text('transfer_id').notNull().references(() => transfers.id),
  receiptNo: text('receipt_no').notNull(),
  receivedBy: text('received_by').notNull(),
  txnDate: text('txn_date').notNull(),
  confirmedAt: ts('confirmed_at').notNull().defaultNow(),
  remarks: text('remarks'),
}, t => [index('receipts_transfer_idx').on(t.transferId)]);

export const receiptItems = pgTable('receipt_items', {
  receiptId: text('receipt_id').notNull().references(() => receipts.id, { onDelete: 'cascade' }),
  code: text('code').notNull().references(() => materials.code),
  accepted: qty('accepted').notNull().default(0),
  damaged: qty('damaged').notNull().default(0),
  short: qty('short').notNull().default(0),
  remarks: text('remarks'),
}, t => [primaryKey({ columns: [t.receiptId, t.code] }),
  check('ri_nonneg', sql`${t.accepted} >= 0 AND ${t.damaged} >= 0 AND ${t.short} >= 0`)]);

export const shortResolutions = pgTable('short_resolutions', {
  id: serial('id').primaryKey(),
  transferId: text('transfer_id').notNull().references(() => transfers.id),
  code: text('code').notNull().references(() => materials.code),
  qty: qty('qty').notNull(),
  action: text('action', { enum: ['WRITEOFF', 'RETURN'] }).notNull(),
  note: text('note'), resolvedBy: text('resolved_by').notNull(),
  at: ts('at').notNull().defaultNow(),
}, t => [check('sr_qty_pos', sql`${t.qty} > 0`)]);

/** Immutable stock ledger. from/to are location ids or virtual accounts OPENING/TRANSIT/DAMAGED/LOSS. */
export const movements = pgTable('movements', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().references(() => materials.code),
  qty: qty('qty').notNull(),
  fromLoc: text('from_loc').notNull(),
  toLoc: text('to_loc').notNull(),
  type: text('type', { enum: ['OPEN', 'DISPATCH', 'RECEIPT', 'DAMAGE', 'SHORT', 'ADJUST', 'PURCHASE', 'RETURN'] }).notNull(),
  ref: text('ref').notNull(),
  person: text('person').notNull(),
  txnDate: text('txn_date').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
}, t => [
  index('mv_to_idx').on(t.toLoc, t.code), index('mv_from_idx').on(t.fromLoc, t.code), index('mv_ref_idx').on(t.ref),
  check('mv_qty_pos', sql`${t.qty} > 0`), check('mv_diff', sql`${t.fromLoc} <> ${t.toLoc}`),
]);

export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').primaryKey(),
  scope: text('scope').notNull(),
  requestHash: text('request_hash').notNull(),
  response: jsonb('response'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  entity: text('entity').notNull(),
  entityId: text('entity_id'),
  detail: jsonb('detail'),
  at: ts('at').notNull().defaultNow(),
});

/** Legacy whole-state blob the current frontend syncs to (versioned, optimistic concurrency). */
export const stores = pgTable('stores', {
  key: text('key').primaryKey(),
  version: integer('version').notNull(),
  data: jsonb('data').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const counters = pgTable('counters', { name: text('name').primaryKey(), value: integer('value').notNull() });
