-- Welcome Onboard email (2026-12-04): the CS workspace, its welcome emails, and editable email templates.
INSERT INTO "workspaces" ("id", "slug", "name", "is_active", "created_at", "updated_at")
VALUES (gen_random_uuid()::text, 'cs', 'CS', true, now(), now())
ON CONFLICT ("slug") DO NOTHING;

CREATE TABLE "welcome_emails" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "client_name" TEXT NOT NULL,
    "project_name" TEXT,
    "clickup_task_id" TEXT,
    "to" JSONB NOT NULL DEFAULT '[]',
    "cc" JSONB NOT NULL DEFAULT '[]',
    "scope_summary" TEXT,
    "timeline" TEXT,
    "project_manager" TEXT,
    "kickoff_slots" JSONB NOT NULL DEFAULT '[]',
    "sow_file_name" TEXT,
    "subject" TEXT,
    "body" TEXT,
    "draft_edited_by" TEXT,
    "status" TEXT NOT NULL DEFAULT 'INCOMPLETE',
    "pending_at" TIMESTAMP(3),
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "approved_via" TEXT,
    "sending_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "sent_to" JSONB,
    "sent_cc" JSONB,
    "sent_subject" TEXT,
    "sent_body" TEXT,
    "send_error" TEXT,
    "send_error_at" TIMESTAMP(3),
    "client_replied_at" TIMESTAMP(3),
    "client_reply_text" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "welcome_emails_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "welcome_emails_workspace_id_created_at_idx" ON "welcome_emails"("workspace_id", "created_at");
CREATE INDEX "welcome_emails_updated_at_idx" ON "welcome_emails"("updated_at");
ALTER TABLE "welcome_emails" ADD CONSTRAINT "welcome_emails_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "email_templates" (
    "key" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "email_templates_pkey" PRIMARY KEY ("key")
);
