export type NotifuseTrackingConsent = 'granted' | 'denied';

export interface NotifuseContactInput {
  email: string;
  external_id?: string;
  timezone?: string;
  language?: string;
  first_name?: string;
  last_name?: string;
  full_name?: string;
  phone?: string;
  address_line_1?: string;
  address_line_2?: string;
  country?: string;
  postcode?: string;
  state?: string;
  job_title?: string;
  tracking_opens_consent?: NotifuseTrackingConsent;
  tracking_clicks_consent?: NotifuseTrackingConsent;
  custom_string_1?: string;
  custom_string_2?: string;
  custom_string_3?: string;
  custom_string_4?: string;
  custom_string_5?: string;
  custom_number_1?: number;
  custom_number_2?: number;
  custom_number_3?: number;
  custom_number_4?: number;
  custom_number_5?: number;
  custom_datetime_1?: string;
  custom_datetime_2?: string;
  custom_datetime_3?: string;
  custom_datetime_4?: string;
  custom_datetime_5?: string;
  custom_json_1?: Record<string, unknown>;
  custom_json_2?: Record<string, unknown>;
  custom_json_3?: Record<string, unknown>;
  custom_json_4?: Record<string, unknown>;
  custom_json_5?: Record<string, unknown>;
  /** Links added or updated, never removed. Notifuse 46.0 or later. */
  companies?: NotifuseContactCompanyInput[];
}

export interface NotifuseContactCompanyInput {
  external_id: string;
  role?: string;
  set_primary?: boolean;
}

export interface NotifuseCompanyInput {
  id?: string;
  external_id?: string;
  name?: string;
  employee_count?: number;
  annual_revenue?: number;
  address_line_1?: string;
  address_line_2?: string;
  postcode?: string;
  city?: string;
  state?: string;
  country?: string;
  /** Replaces the company's whole list. */
  domains?: string[];
}

export interface NotifuseCompany {
  id: string;
  external_id?: string | null;
  name: string;
  domains?: string[] | null;
}

export type NotifuseCompaniesSupport = 'ok' | 'unsupported' | 'forbidden';

export type NotifuseContactListStatus =
  | 'active'
  | 'pending'
  | 'unsubscribed'
  | 'bounced'
  | 'complained';

export interface NotifuseContactListMembership {
  email: string;
  list_id: string;
  list_name?: string;
  status: NotifuseContactListStatus;
  created_at?: string;
  updated_at?: string;
}

export interface NotifuseContactSegmentMembership {
  segment_id: string;
  segment_name?: string;
}

export interface NotifuseContact {
  email: string;
  external_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  full_name?: string | null;
  job_title?: string | null;
  phone?: string | null;
  language?: string | null;
  timezone?: string | null;
  address_line_1?: string | null;
  address_line_2?: string | null;
  postcode?: string | null;
  state?: string | null;
  country?: string | null;
  created_at?: string;
  updated_at?: string;
  contact_lists?: NotifuseContactListMembership[] | null;
  contact_segments?: NotifuseContactSegmentMembership[] | null;
}

export interface NotifuseImportOperation {
  /** Given by Notifuse 46.0 for a contact it stored. */
  contact_id?: string;
  email: string;
  action: 'create' | 'update' | 'error';
  error?: string;
}

export interface NotifuseBatchImportSummary {
  created: number;
  updated: number;
  failed: number;
  operations: NotifuseImportOperation[];
}

export interface NotifuseList {
  id: string;
  name: string;
  is_double_optin: boolean;
  is_public: boolean;
  description?: string;
  active_count?: number;
  created_at?: string;
  updated_at?: string;
}

export type NotifuseMessageOrigin =
  | 'broadcast'
  | 'automation'
  | 'transactional'
  | 'other';

export type NotifuseMessageDisplayStatus =
  | 'sent'
  | 'delivered'
  | 'opened'
  | 'clicked'
  | 'bounced'
  | 'complained'
  | 'unsubscribed'
  | 'failed'
  | NotifuseUnsentStatus;

/** What Notifuse 47 says of an email no provider took. Before 47, an email was sent or failed. */
export type NotifuseUnsentStatus = 'pending' | 'expired' | 'skipped' | 'cancelled';

export type NotifuseMessageTitleSource =
  | 'message_subject'
  | 'template_subject'
  | 'template_name'
  | 'template_id';

export interface NotifuseMessageSummary {
  id: string;
  subject: string;
  templateId?: string | null;
  templateName?: string | null;
  titleSource?: NotifuseMessageTitleSource;
  origin: NotifuseMessageOrigin;
  status: NotifuseMessageDisplayStatus;
  sentAt: string;
}

export interface NotifuseRawMessageHistory {
  id: string;
  contact_email?: string;
  channel?: string;
  template_id?: string;
  template_version?: number;
  list_id?: string | null;
  broadcast_id?: string | null;
  automation_id?: string | null;
  transactional_notification_id?: string | null;
  /** Given by Notifuse 47, except on the emails of the versions before. */
  status?: 'sent' | 'failed' | NotifuseUnsentStatus;
  status_info?: string | null;
  channel_options?: {
    subject?: string | null;
    subject_preview?: string | null;
    from_name?: string | null;
    /** Notifuse 47: the addresses left out of an email that went to the others, its copies. */
    removed_recipients?: Array<{ address?: string }> | null;
  } | null;
  message_data?: {
    data?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
  } | null;
  /** Absent in Notifuse 47 while no provider took the email. */
  sent_at?: string;
  created_at?: string;
  updated_at?: string;
  delivered_at?: string | null;
  failed_at?: string | null;
  opened_at?: string | null;
  clicked_at?: string | null;
  bounced_at?: string | null;
  complained_at?: string | null;
  unsubscribed_at?: string | null;
}

export interface NotifuseEmailTemplate {
  editor_mode?: string;
  mjml_source?: string | null;
  visual_editor_tree?: unknown;
  subject?: string;
  subject_preview?: string | null;
  text?: string | null;
  sender_id?: string;
  reply_to?: string;
}

export interface NotifuseTemplateTranslation {
  email?: NotifuseEmailTemplate | null;
}

export interface NotifuseTemplate {
  id: string;
  name: string;
  channel?: string;
  category?: string;
  version?: number;
  deleted_at?: string | null;
  email?: NotifuseEmailTemplate | null;
  test_data?: Record<string, unknown> | null;
  translations?: Record<string, NotifuseTemplateTranslation> | null;
}

export interface NotifuseCompileTemplateRequest {
  workspace_id: string;
  message_id: string;
  mjml_source?: string;
  visual_editor_tree?: Record<string, unknown>;
  subject?: string;
  subject_preview?: string;
  subject_preview_override?: string;
  text?: string;
  test_data?: Record<string, unknown>;
  tracking_settings: {
    enable_tracking: boolean;
    workspace_id: string;
    message_id: string;
  };
}

export interface NotifuseCompileTemplateResponse {
  success?: boolean;
  html?: string | null;
  text?: string | null;
  subject?: string | null;
  subject_preview?: string | null;
  error?: {
    message?: string;
  } | null;
}

export interface NotifuseMessagesListQuery {
  id?: string;
  channel?: 'email' | 'sms' | 'push';
  origin?: NotifuseMessageOrigin;
  cursor?: string;
  limit?: number;
  isSent?: boolean;
  isDelivered?: boolean;
  isFailed?: boolean;
  isOpened?: boolean;
  isClicked?: boolean;
  isBounced?: boolean;
  isComplained?: boolean;
  isUnsubscribed?: boolean;
  updatedAfter?: string;
  updatedBefore?: string;
  createdAfter?: string;
  createdBefore?: string;
}

export interface NotifuseMessagesListPage {
  messages: NotifuseRawMessageHistory[];
  nextCursor: string | null;
  hasMore: boolean;
  serverDate: string | null;
}

export interface NotifuseVisitSession {
  id: string;
  session_date: string;
  created_at: string;
  duration_ms: number;
  pageview_count: number;
  landing_path: string;
  exit_path: string;
  channel: string;
  channel_group: string;
  referrer_domain: string;
  goal_count: number;
  goal_value: number;
  first_goal_name: string | null;
}

export interface NotifuseVisitsSummary {
  sessions: number;
  goal_sessions: number;
  email_sessions: number;
  median_duration_ms: number;
  top_pages: Array<{ path: string; views: number }>;
  goals: Array<{ goal_name: string; count: number; value: number }>;
}

export interface NotifuseContactVisitsResponse {
  summary?: NotifuseVisitsSummary;
  sessions: NotifuseVisitSession[];
  next_cursor?: string;
}

export interface NotifuseTransactionalNotification {
  id: string;
  name: string;
  description?: string;
  channels?: Record<string, { template_id?: string }>;
}

export interface NotifuseSendTransactionalParams {
  notificationId: string;
  externalId: string;
  email: string;
  data?: Record<string, unknown>;
}

export interface NotifuseSendTransactionalResult {
  messageId: string;
  success: boolean;
  /** Notifuse 47 answers before the email leaves. Earlier versions answer once it is sent. */
  queued: boolean;
  /** Notifuse 47 had already taken this request, and did not send the email. */
  skipped: boolean;
}

export type NotifuseGoalType =
  | 'purchase'
  | 'subscription'
  | 'lead'
  | 'signup'
  | 'booking'
  | 'trial'
  | 'other';

export interface NotifuseCustomEventUpsertParams {
  email: string;
  eventName: string;
  externalId: string;
  occurredAt: string;
  properties?: Record<string, unknown>;
  goalName?: string;
  goalType?: NotifuseGoalType;
  goalValue?: number;
}

export interface NotifuseCustomEventRecord {
  external_id: string;
  email: string;
  event_name: string;
  occurred_at: string;
  properties?: Record<string, unknown> | null;
  goal_name?: string | null;
  goal_type?: string | null;
  goal_value?: number | null;
}

export type NotifuseBroadcastStatus =
  | 'draft'
  | 'scheduled'
  | 'processing'
  | 'paused'
  | 'processed'
  | 'cancelled'
  | 'failed'
  | 'testing'
  | 'test_completed'
  | 'winner_selected';

/** The statuses of Notifuse 47. `ab_phase` tells where the A/B test of a `sending` one is. */
export type NotifuseBroadcastStatusV47 =
  | 'draft'
  | 'scheduled'
  | 'sending'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type NotifuseBroadcastAbPhase =
  | 'none'
  | 'testing'
  | 'waiting_winner'
  | 'sending_winner';

export interface NotifuseBroadcastVariation {
  variation_name?: string;
  template_id?: string;
}

export interface NotifuseBroadcastTestSettings {
  enabled?: boolean;
  variations?: NotifuseBroadcastVariation[] | null;
}

export interface NotifuseBroadcast {
  id: string;
  name: string;
  channel_type?: string;
  status: NotifuseBroadcastStatus | NotifuseBroadcastStatusV47;
  ab_phase?: NotifuseBroadcastAbPhase;
  /** Before Notifuse 47. */
  enqueued_count?: number;
  /** Replaces `enqueued_count` in Notifuse 47. */
  audience_total?: number;
  winning_template?: string | null;
  test_settings?: NotifuseBroadcastTestSettings | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface NotifuseBroadcastStats {
  total_sent: number;
  total_delivered: number;
  total_bounced: number;
  total_complained: number;
  total_failed: number;
  total_opened: number;
  total_clicked: number;
  total_unsubscribed: number;
  total_opens_tracked: number;
  total_clicks_tracked: number;
}
