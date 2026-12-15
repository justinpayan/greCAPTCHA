import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull(),
    usernameNormalized: text("username_normalized").notNull(),
    passwordHash: text("password_hash").notNull(),
    passwordSalt: text("password_salt").notNull(),
    verifiedEmail: text("verified_email"),
    authVersion: integer("auth_version").notNull().default(0),
    mfaSecret: text("mfa_secret"),
    mfaLastStep: integer("mfa_last_step").notNull().default(-1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("users_username_normalized_unique").on(table.usernameNormalized),
    uniqueIndex("users_verified_email_unique").on(table.verifiedEmail),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    authVersion: integer("auth_version").notNull().default(0),
    mfaVerified: integer("mfa_verified", { mode: "boolean" }).notNull().default(false),
    trustedDeviceId: text("trusted_device_id"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (table) => [
    index("sessions_user_idx").on(table.userId),
    index("sessions_expiry_idx").on(table.expiresAt),
  ],
);

export const openRouterCredentials = sqliteTable(
  "openrouter_credentials",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** "openrouter" or an institution group's ID: a creator may store one key for each. */
    endpoint: text("endpoint").notNull().default("openrouter"),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    label: text("label"),
    /** Always set for OpenRouter keys; null for an institution key whose gateway reports none. */
    spendingLimit: real("spending_limit"),
    limitRemaining: real("limit_remaining"),
    expiresAt: text("expires_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.endpoint] }),
    index("openrouter_credentials_expiry_idx").on(table.expiresAt),
  ],
);

export const testFolders = sqliteTable("test_folders", {
  id: text("id").primaryKey(),
  ownerUserId: text("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  setupJson: text("setup_json").notNull(),
  rubricVersion: integer("rubric_version").notNull().default(0),
  createdAt: text("created_at").notNull(),
}, (table) => [index("test_folders_owner_idx").on(table.ownerUserId)]);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    status: text("status").notNull().default("queued"),
    payloadJson: text("payload_json").notNull(),
    resultJson: text("result_json"),
    error: text("error"),
    attemptId: text("attempt_id"),
    folderId: text("folder_id").references(() => testFolders.id, { onDelete: "cascade" }),
    inputKey: text("input_key"),
    progressCurrent: integer("progress_current").notNull().default(0),
    progressTotal: integer("progress_total").notNull().default(1),
    runCount: integer("run_count").notNull().default(0),
    leaseUntil: text("lease_until"),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("jobs_status_created_idx").on(table.status, table.createdAt),
    index("jobs_owner_created_idx").on(table.ownerUserId, table.createdAt),
    index("jobs_attempt_idx").on(table.attemptId),
    uniqueIndex("jobs_folder_input_unique").on(table.folderId, table.type, table.inputKey),
    uniqueIndex("jobs_one_active_generation")
      .on(table.ownerUserId)
      .where(sql`${table.type} = 'generation' AND ${table.status} IN ('queued', 'running')`),
    uniqueIndex("jobs_one_active_grading")
      .on(table.attemptId)
      .where(sql`${table.type} = 'grading' AND ${table.status} IN ('queued', 'running')`),
  ],
);

export const rateLimits = sqliteTable(
  "rate_limits",
  {
    key: text("key").primaryKey(),
    windowStartedAt: text("window_started_at").notNull(),
    count: integer("count").notNull().default(0),
  },
  (table) => [index("rate_limits_window_idx").on(table.windowStartedAt)],
);

/** Named, reusable generation configurations. Never holds a PDF or a contribution statement. */
export const studyTemplates = sqliteTable(
  "study_templates",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    apiKeyPayer: text("api_key_payer").notNull().default("creator"),
    materialUploader: text("material_uploader").notNull().default("creator"),
    invitationShareToken: text("conference_share_token"),
    materialFileName: text("material_file_name"),
    materialContributions: text("material_contributions"),
    configJson: text("config_json").notNull(),
    /** Normalized usernames that may take an invitation. Null or empty means anyone. */
    takerAllowlistJson: text("taker_allowlist_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("study_templates_owner_name_unique").on(table.ownerUserId, table.name),
    index("study_templates_owner_idx").on(table.ownerUserId),
    uniqueIndex("study_templates_conference_share_token_unique").on(
      table.invitationShareToken,
    ),
  ],
);

/** Small key/value store. Holds the autosaved working config under `template_draft`. */
export const appState = sqliteTable(
  "app_state",
  {
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerUserId, table.key] }),
    index("app_state_owner_idx").on(table.ownerUserId),
  ],
);

export const questionSets = sqliteTable(
  "question_sets",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceTemplateId: text("source_template_id").references(() => studyTemplates.id, {
      onDelete: "set null",
    }),
    folderId: text("folder_id").references(() => testFolders.id, { onDelete: "restrict" }),
    apiKeyPayer: text("api_key_payer").notNull().default("creator"),
    materialUploader: text("material_uploader").notNull().default("creator"),
    /** "pdf" for a manuscript, "code" for a codebase; decides how the stored material is read. */
    materialKind: text("material_kind").notNull().default("pdf"),
    /** "openrouter" or the institution group the set was generated through, and is graded through. */
    endpoint: text("endpoint").notNull().default("openrouter"),
    schemaVersion: integer("schema_version").notNull().default(1),
    /** Human-chosen label for the set. Falls back to the PDF filename when left blank. */
    name: text("name"),
    paperName: text("paper_name").notNull(),
    /** The title the PDF declares in its metadata, when it has a usable one. */
    paperTitle: text("paper_title"),
    contributions: text("contributions").notNull(),
    modelId: text("model_id").notNull(),
    pdfEngine: text("pdf_engine").notNull(),
    /** Budget for the whole set, in seconds, or null for no overall limit. */
    overallTimeLimitSeconds: integer("overall_time_limit_seconds"),
    /** Defaults copied onto each attempt created from this reusable question set. */
    randomize: integer("randomize", { mode: "boolean" }).notNull().default(false),
    configJson: text("config_json").notNull(),
    questionsJson: text("questions_json").notNull(),
    questionRevision: integer("question_revision").notNull().default(0),
    /**
     * Every taker reaching the set through its share link is proctored in Safe Exam Browser:
     * their attempt gets a conference submission row, which carries the SEB session.
     */
    requireSeb: integer("require_seb", { mode: "boolean" }).notNull().default(false),
    /** Unguessable capability used by the reusable, login-required assessment URL. */
    shareToken: text("share_token"),
    /** Normalized usernames that may take this set. Null or empty means anyone. */
    takerAllowlistJson: text("taker_allowlist_json"),
    /** The creator's free-text instructions for grading every free response. Null for none. */
    gradingInstructions: text("grading_instructions"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("question_sets_owner_idx").on(table.ownerUserId),
    index("question_sets_source_template_idx").on(table.sourceTemplateId),
    index("question_sets_folder_idx").on(table.folderId),
    uniqueIndex("question_sets_share_token_unique").on(table.shareToken),
  ],
);

export const folderQuestionRubrics = sqliteTable("folder_question_rubrics", {
  questionSetId: text("question_set_id").notNull().references(() => questionSets.id, { onDelete: "cascade" }),
  questionId: text("question_id").notNull(),
  revision: integer("revision").notNull(),
  rubricVersion: integer("rubric_version").notNull(),
  rubricJson: text("rubric_json").notNull(),
}, (table) => [primaryKey({ columns: [table.questionSetId, table.questionId, table.revision, table.rubricVersion] })]);

export const questionSetRevisions = sqliteTable("question_set_revisions", {
  questionSetId: text("question_set_id").notNull()
    .references(() => questionSets.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  questionsJson: text("questions_json").notNull(),
}, (table) => [primaryKey({ columns: [table.questionSetId, table.revision] })]);

export const attempts = sqliteTable(
  "attempts",
  {
    id: text("id").primaryKey(),
    questionSetId: text("question_set_id")
      .notNull()
      .references(() => questionSets.id, { onDelete: "cascade" }),
    randomize: integer("randomize", { mode: "boolean" }).notNull().default(false),
    // Gates participant access to the link. Links are handed out ahead of a session, so a
    // new attempt is created closed and armed when the session starts; see
    // `requireOpenAttempt`. Defaults to true at the column level so attempts that predate
    // the flag stay reachable — the closed default belongs to `createAttempt`, not here.
    linkEnabled: integer("link_enabled", { mode: "boolean" }).notNull().default(true),
    // Set only for public share links. Null keeps owner-created and legacy attempts unchanged.
    // The signed-in account taking this response.
    takerUserId: text("taker_user_id").references(() => users.id),
    takerUsername: text("taker_username"),
    imported: integer("imported", { mode: "boolean" }).notNull().default(false),
    /**
     * Snapshotted from the question set so editing a set cannot change an attempt under way.
     */
    overallTimeLimitSeconds: integer("overall_time_limit_seconds"),
    questionOrderJson: text("question_order_json").notNull(),
    // Unstarted attempts follow the current test. Starting fixes their question version.
    questionRevision: integer("question_revision"),
    currentIndex: integer("current_index").notNull().default(0),
    // Start of the current question's active visit. Moving to another question rolls this
    // interval into that answer's duration before replacing the timestamp.
    activeQuestionStartedAt: text("active_question_started_at"),
    status: text("status").notNull().default("active"),
    score: real("score"),
    gradingJson: text("grading_json"),
    createdAt: text("created_at").notNull(),
    completedAt: text("completed_at"),
  },
  (table) => [
    index("attempts_question_set_idx").on(table.questionSetId),
    index("attempts_taker_idx").on(table.takerUserId),
  ],
);

export const conferenceSubmissions = sqliteTable(
  "conference_submissions",
  {
    id: text("id").primaryKey(),
    // Null for a proctored take of a pre-generated question set, which has no invitation.
    templateId: text("template_id")
      .references(() => studyTemplates.id, { onDelete: "restrict" }),
    // Stored under its original column name; renaming the column would need a migration.
    administratorUserId: text("assessor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    takerUserId: text("taker_user_id")
      .references(() => users.id, { onDelete: "set null" }),
    generationJobId: text("generation_job_id").references(() => jobs.id, {
      onDelete: "set null",
    }),
    questionSetId: text("question_set_id").references(() => questionSets.id, {
      onDelete: "set null",
    }),
    attemptId: text("attempt_id").references(() => attempts.id, {
      onDelete: "set null",
    }),
    paperName: text("paper_name").notNull(),
    contributions: text("contributions").notNull(),
    requireSeb: integer("require_seb", { mode: "boolean" }).notNull().default(false),
    apiKeyPayer: text("api_key_payer"),
    launchHash: text("launch_hash"),
    launchExpiresAt: integer("launch_expires_at"),
    sebSessionHash: text("seb_session_hash"),
    sebSessionExpiresAt: integer("seb_session_expires_at"),
    sebFinishedAt: integer("seb_finished_at"),
    setupEndsAt: integer("setup_ends_at"),
    examStartedAt: integer("exam_started_at"),
    lastCheckInAt: integer("last_check_in_at"),
    recoveredOutages: integer("recovered_outages").notNull().default(0),
    disqualification: text("disqualification"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("conference_submissions_template_idx").on(table.templateId),
    index("conference_submissions_assessor_idx").on(table.administratorUserId),
    index("conference_submissions_taker_idx").on(table.takerUserId),
    uniqueIndex("conference_submissions_job_unique").on(table.generationJobId),
    uniqueIndex("conference_submissions_attempt_unique").on(table.attemptId),
    uniqueIndex("conference_submissions_launch_unique").on(table.launchHash),
  ],
);

export const conferenceCredentials = sqliteTable("conference_credentials", {
  submissionId: text("submission_id")
    .primaryKey()
    .references(() => conferenceSubmissions.id, { onDelete: "cascade" }),
  ciphertext: text("ciphertext").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  expiresAt: text("expires_at").notNull(),
});

export const attemptFeedback = sqliteTable(
  "attempt_feedback",
  {
    attemptId: text("attempt_id")
      .primaryKey()
      .references(() => attempts.id, { onDelete: "cascade" }),
    submitterUserId: text("submitter_user_id")
      .references(() => users.id, { onDelete: "set null" }),
    submittedAt: text("submitted_at").notNull(),
    generalComment: text("general_comment"),
  },
  (table) => [index("attempt_feedback_submitter_idx").on(table.submitterUserId)],
);

export const attemptQuestionFeedback = sqliteTable(
  "attempt_question_feedback",
  {
    attemptId: text("attempt_id")
      .notNull()
      .references(() => attempts.id, { onDelete: "cascade" }),
    questionId: text("question_id").notNull(),
    comment: text("comment").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.attemptId, table.questionId] }),
  ],
);

export const attemptAnswers = sqliteTable(
  "attempt_answers",
  {
    id: text("id").primaryKey(),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => attempts.id, { onDelete: "cascade" }),
    questionId: text("question_id").notNull(),
    questionType: text("question_type").notNull(),
    // Researcher-facing card name, snapshotted so exports can group answers by family
    // without joining through questions_json.
    blockName: text("block_name"),
    answerJson: text("answer_json"),
    /**
     * The participant declined the question rather than answering it. Scored 0 and locked
     * like any other submission, but recorded separately: "declined" and "attempted and got
     * it wrong" are different behaviours, and only an explicit flag lets an analysis exclude
     * the former. `answer_json` is null on a skipped row.
     */
    skipped: integer("skipped", { mode: "boolean" }).notNull().default(false),
    /**
     * The overall budget ran out before this question was answered. Scored 0 like a skip, but
     * recorded apart from it: "ran out of time" and "declined to answer" are different
     * behaviours, and a per-family analysis that merged them would be misled.
     */
    timedOut: integer("timed_out", { mode: "boolean" }).notNull().default(false),
    startedAt: text("started_at").notNull(),
    firstInteractionAt: text("first_interaction_at"),
    firstInteractionMs: integer("first_interaction_ms"),
    submittedAt: text("submitted_at"),
    durationMs: integer("duration_ms"),
    score: real("score"),
    feedbackJson: text("feedback_json"),
  },
  (table) => [
    uniqueIndex("attempt_answers_attempt_question_unique").on(
      table.attemptId,
      table.questionId,
    ),
    index("attempt_answers_attempt_idx").on(table.attemptId),
  ],
);

export type UserRecord = typeof users.$inferSelect;
export type StudyTemplateRecord = typeof studyTemplates.$inferSelect;
export type QuestionSetRecord = typeof questionSets.$inferSelect;
export type AttemptRecord = typeof attempts.$inferSelect;
export type ConferenceSubmissionRecord = typeof conferenceSubmissions.$inferSelect;
export type AttemptFeedbackRecord = typeof attemptFeedback.$inferSelect;
export type AttemptQuestionFeedbackRecord = typeof attemptQuestionFeedback.$inferSelect;
export type AttemptAnswerRecord = typeof attemptAnswers.$inferSelect;

/** Short-lived, hashed bearer tokens, bound to an account authentication version. */
export const accountTokens = sqliteTable("account_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  purpose: text("purpose").notNull(),
  authVersion: integer("auth_version").notNull(),
  payload: text("payload"),
  attempts: integer("attempts").notNull().default(0),
  expiresAt: text("expires_at").notNull(),
}, (table) => [index("account_tokens_user_idx").on(table.userId)]);

export const backupCodes = sqliteTable("backup_codes", {
  codeHash: text("code_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
});

export const trustedDevices = sqliteTable("trusted_devices", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  authVersion: integer("auth_version").notNull(),
  label: text("label").notNull(),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at").notNull(),
  expiresAt: text("expires_at").notNull(),
});

/** Survives account deletion and retries disk cleanup after worker leases have expired. */
export const fileDeletions = sqliteTable("file_deletions", {
  path: text("path").primaryKey(),
  notBefore: text("not_before").notNull(),
});

export const passkeys = sqliteTable("passkeys", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
}, (table) => [index("passkeys_user_idx").on(table.userId)]);
