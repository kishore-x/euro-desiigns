CREATE TABLE "audit_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" text,
	"detail" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "counters" (
	"name" text PRIMARY KEY NOT NULL,
	"value" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"key" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "locations" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"person" text,
	"contact" text,
	"address" text,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "locations_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "materials" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"category" text DEFAULT 'Other' NOT NULL,
	"unit" text NOT NULL,
	"description" text,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "movements" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"from_loc" text NOT NULL,
	"to_loc" text NOT NULL,
	"type" text NOT NULL,
	"ref" text NOT NULL,
	"person" text NOT NULL,
	"txn_date" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mv_qty_pos" CHECK ("movements"."qty" > 0),
	CONSTRAINT "mv_diff" CHECK ("movements"."from_loc" <> "movements"."to_loc")
);
--> statement-breakpoint
CREATE TABLE "receipt_items" (
	"receipt_id" text NOT NULL,
	"code" text NOT NULL,
	"accepted" numeric(14, 3) DEFAULT 0 NOT NULL,
	"damaged" numeric(14, 3) DEFAULT 0 NOT NULL,
	"short" numeric(14, 3) DEFAULT 0 NOT NULL,
	"remarks" text,
	CONSTRAINT "receipt_items_receipt_id_code_pk" PRIMARY KEY("receipt_id","code"),
	CONSTRAINT "ri_nonneg" CHECK ("receipt_items"."accepted" >= 0 AND "receipt_items"."damaged" >= 0 AND "receipt_items"."short" >= 0)
);
--> statement-breakpoint
CREATE TABLE "receipts" (
	"id" text PRIMARY KEY NOT NULL,
	"transfer_id" text NOT NULL,
	"receipt_no" text NOT NULL,
	"received_by" text NOT NULL,
	"txn_date" text NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"remarks" text
);
--> statement-breakpoint
CREATE TABLE "request_items" (
	"request_id" text NOT NULL,
	"code" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"approved_qty" numeric(14, 3),
	CONSTRAINT "request_items_request_id_code_pk" PRIMARY KEY("request_id","code"),
	CONSTRAINT "req_qty_pos" CHECK ("request_items"."qty" > 0)
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"txn_date" text NOT NULL,
	"remarks" text,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"transfer_id" text,
	"from_receipt" text,
	"from_transfer" text
);
--> statement-breakpoint
CREATE TABLE "short_resolutions" (
	"id" serial PRIMARY KEY NOT NULL,
	"transfer_id" text NOT NULL,
	"code" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"action" text NOT NULL,
	"note" text,
	"resolved_by" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sr_qty_pos" CHECK ("short_resolutions"."qty" > 0)
);
--> statement-breakpoint
CREATE TABLE "stores" (
	"key" text PRIMARY KEY NOT NULL,
	"version" integer NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transfer_items" (
	"transfer_id" text NOT NULL,
	"code" text NOT NULL,
	"qty" numeric(14, 3) NOT NULL,
	"remarks" text,
	CONSTRAINT "transfer_items_transfer_id_code_pk" PRIMARY KEY("transfer_id","code"),
	CONSTRAINT "ti_qty_pos" CHECK ("transfer_items"."qty" > 0)
);
--> statement-breakpoint
CREATE TABLE "transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"doc_type" text NOT NULL,
	"doc_no" text NOT NULL,
	"txn_date" text NOT NULL,
	"from_loc" text NOT NULL,
	"to_loc" text NOT NULL,
	"remarks" text,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_by" text,
	"dispatched_at" timestamp with time zone,
	CONSTRAINT "tr_diff_loc" CHECK ("transfers"."from_loc" <> "transfers"."to_loc")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"location_id" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
ALTER TABLE "movements" ADD CONSTRAINT "movements_code_materials_code_fk" FOREIGN KEY ("code") REFERENCES "public"."materials"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_items" ADD CONSTRAINT "receipt_items_receipt_id_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipt_items" ADD CONSTRAINT "receipt_items_code_materials_code_fk" FOREIGN KEY ("code") REFERENCES "public"."materials"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_items" ADD CONSTRAINT "request_items_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_items" ADD CONSTRAINT "request_items_code_materials_code_fk" FOREIGN KEY ("code") REFERENCES "public"."materials"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_site_id_locations_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "short_resolutions" ADD CONSTRAINT "short_resolutions_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "short_resolutions" ADD CONSTRAINT "short_resolutions_code_materials_code_fk" FOREIGN KEY ("code") REFERENCES "public"."materials"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD CONSTRAINT "transfer_items_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD CONSTRAINT "transfer_items_code_materials_code_fk" FOREIGN KEY ("code") REFERENCES "public"."materials"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_from_loc_locations_id_fk" FOREIGN KEY ("from_loc") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_to_loc_locations_id_fk" FOREIGN KEY ("to_loc") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mv_to_idx" ON "movements" USING btree ("to_loc","code");--> statement-breakpoint
CREATE INDEX "mv_from_idx" ON "movements" USING btree ("from_loc","code");--> statement-breakpoint
CREATE INDEX "mv_ref_idx" ON "movements" USING btree ("ref");--> statement-breakpoint
CREATE INDEX "receipts_transfer_idx" ON "receipts" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "requests_status_idx" ON "requests" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "transfers_doc_uq" ON "transfers" USING btree ("doc_type","doc_no");