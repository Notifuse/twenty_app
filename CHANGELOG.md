# Changelog

All notable changes to this application are documented in this file.

## 1.2.1 (2027-01-02)

- Added support for Notifuse 47, which renames the broadcast statuses. Update the app before you upgrade Notifuse: with earlier versions of the app, the Notifuse page no longer loads. Notifuse 46 still works.
- With Notifuse 47, an email that is pending, expired, skipped, or cancelled shows that status instead of `Sent`, and the Contact Timeline logs an email as sent only once it has left.
- After you send an email from Twenty, the confirmation says it is queued when Notifuse 47 has not sent it yet.

## 1.2.0 (2026-12-27)

- Added company sync (`COMPANY_SYNC_ENABLED`, off by default, requires Notifuse 46.0 or later). Twenty Companies are created and updated in Notifuse, and each contact is linked to its company with the job title as its role. When a Person changes company, the link to the previous one is removed; links added in Notifuse stay.
- Settings now list the People and Companies that Notifuse refused, with the reason. Notifuse 46.0 refuses a contact whose email and `external_id` belong to two different contacts.
- Fixed currency fields mapped with their `Amount` option, which sent the amount in micros (1,000,000 times too high).

## 1.1.4 (2026-12-06)

- Hardened `NOTIFUSE_API_URL` and `NOTIFUSE_CONSOLE_URL` validation against private RFC 1918, CGNAT, ULA, IPv4-mapped IPv6, internal domain suffixes, and self-targeted Twenty origins, and added post-DNS resolution checks against DNS rebinding in `NotifuseClient`.
- Enforced `Person` update permissions (`assertPersonUpdatePermission`) on mutation routes (`/s/notifuse/send-email`, `/s/notifuse/unsubscribe`, `/s/notifuse/list-membership`), added a 32 KB payload bound and strict `notificationId` validation on `/s/notifuse/send-email`, and masked internal 500 error details in `toErrorResponse`.
- Hardened the email preview CSS/HTML sanitizer (`sanitizeCssText` / `sanitizeImageUrl`) against leading-zero and multiline CSS-escaped `@import` rules, escaped legacy CSS functions/properties, and cleartext `http://` images.
- Blocked `__proto__`, `constructor`, and `prototype` segments in contact field mappings and validated IDs/timestamps interpolated into Twenty REST filter queries.
- Pinned all GitHub Actions to commit SHAs, added a protected `production` environment check (`TWENTY_DEPLOY_API_URL`) to `cd.yml`, added Dependabot updates for GitHub Actions, and added `.npmignore` to exclude CI/test files from npm tarballs.

## 1.1.3 (2026-12-06)

- Tightened `README.md` prose across Features, Setup, Privacy and security, Pricing, and Support.

## 1.1.2 (2026-12-06)

- Added Privacy, Pricing, and Support details to `README.md` to match the Twenty Marketplace review checklist, and documented broadcast and transactional template previews.

## 1.1.1 (2026-12-06)

- Refreshed all 5 Marketplace gallery screenshots on Twenty `2.68.1` with clean English demo data, including the Notifuse overview page with live broadcast statistics, transactional preview actions, and the Side Panel template preview (A/B variations and language switcher).

## 1.1.0 (2026-12-06)

- Added a `Preview` button on each email row in the **Recent broadcasts** and **Transactional notifications** tables on the Notifuse overview page, opening the rendered template directly in Twenty's native Side Panel (`notifuse-email-preview`).
- Extended `POST /s/notifuse/email-preview` with workspace-scoped `broadcastId` and `notificationId` template preview modes that resolve authoritative templates server-side via Notifuse `broadcasts.get` and `transactional.get`, compile them with `template.test_data` and tracking disabled (`tracking_opens_url` blanked, `enable_tracking: false`), and apply the same HTML/CSS sanitization, link neutralization, and `script-src 'none'` CSP as sent-email previews.
- Added in-panel A/B variation switching for multi-variation broadcasts (defaulting to the winning variation when selected) and language switching for multilingual templates, plus direct deep links to the broadcast or transactional notification in the Notifuse console.
- Updated all 6 locale catalogs (`en`, `fr-FR`, `de-DE`, `es-ES`, `it-IT`, `pt-BR`) and expanded unit test coverage (20 suites / 153 tests).

## 1.0.2 (2026-12-06)

- Imported `twenty-ui/style.css` in all 8 front components so `twenty-ui` CSS Module classes (`Select`, `Switch`, `Tag`, `Checkbox`, `Input`, buttons) always render consistently across newer Twenty server versions (such as `2.68+`) in both light and dark themes.
- Capped `Select.Popup` max height (`280px`) with scrolling so long field mapping lists stay compact inside Settings and Side Panels.

## 1.0.1 (2026-12-05)

- Shorter README with cover image, CI/Codecov badges, and direct link to the Twenty integration documentation.
- Removed contact email address from package metadata and README.
- Aligned Codecov LCOV coverage configuration (`>= 80%`) and expanded unit tests (19 suites / 145 tests).

## 1.0.0 (2026-12-05)

First public release of the Notifuse app for Twenty (`twenty-sdk` 2.65.0).

- One-way Twenty to Notifuse contact sync (`CONTACT_SYNC_ENABLED` off by default), covering `Person`, `Company`, and `Opportunity` updates plus a nightly incremental sweep and a manual full sync.
- One-way Twenty mailing list (`messageList`) to Notifuse list mapping in Settings › Notifuse (`LIST_MAPPING_JSON`), working independently of global contact sync, with a 1-click `Create in Notifuse` action (private, single opt-in, strict alphanumeric ID with collision retry), per-rule `Add only` or `Managed by Twenty (add and remove)` sync mode, live double opt-in and 404 checks, opt-out preservation on removal, Person merge and email-change handling, a dedicated `list-sync-status` KV lock, and a manual plus nightly incremental catch-up worker.
- Configurable field mapping in Settings › Notifuse for native Notifuse fields, optional scalar custom fields (`custom_string_1..5`, `custom_number_1..5`, `custom_datetime_1..5`), a dedicated `custom_json_1..5` slot, and Opportunity aggregates (`active_customer`, `last_won_deal_at`, `won_deals_count`, `won_deals_total_amount`, `open_deal_stage`), automatically displaying Notifuse custom field labels from workspace settings when defined.
- Live Person Emailing tab showing list memberships with single-list and all-list unsubscribe confirmations, recent email history, and site visits when web analytics is enabled in Notifuse.
- Command menu actions (`Cmd+K`) to subscribe selected People to a Notifuse list (with an explicit unchecked `Skip double opt-in` confirmation for double opt-in lists), remove selected People from a list, and send transactional email templates with JSON variables.
- Incremental contact timeline sync (`TIMELINE_SYNC_JSON`, off by default) polling Notifuse every 10 minutes across independent index-backed streams (deliverability alerts, transactional and automation sends, optional broadcasts, optional opens and clicks) with bounded `pendingDrain` checkpoints, deterministic UUIDv5 activity IDs, 7 localized `defineTimelineActivityType` entries, a coalesced refresh after transactional sends from Twenty, and a lazy zero-PII detail card (`GET /s/notifuse/timeline-activity`) enforcing delegated Person RBAC, live email ownership verification, and GDPR erasure degradation.
- Native Twenty Side Panel email preview (`notifuse-email-preview` and `POST /s/notifuse/email-preview`), accessible from both expanded Timeline activity detail cards (`Preview email`) and every recent email row in the Person Emailing tab (`Preview`). Replays the exact template version and language (`metadata.rendered_language` and `subject_preview_override`) via Notifuse `POST /api/templates.compile` with zero tracking replay (`tracking_opens_url` blanked and `enable_tracking: false`), enforces strict anti-IDOR email ownership checks in both modes, sanitizes HTML/CSS with link navigation neutralization and a synthesized `script-src 'none'` CSP `<meta>`, and provides HTML/Plain text plus Fit/Desktop/Mobile viewport controls.
- Three native Twenty Workflow actions (`workflowActionTriggerSettings`) gated behind an explicit admin opt-in (`WORKFLOW_ACTIONS_ENABLED`, off by default in Settings › Notifuse): `Send Notifuse transactional email` (deterministic namespaced `external_id` + 3s-capped coalesced timeline refresh), `Track Notifuse custom event` (`POST /api/customEvents.upsert` with strict RFC3339 validation, blank-preserves vs `{}`-clears properties semantics, goal attribution, and stored event output), and `Subscribe contact to Notifuse list` (fail-closed on malformed `LIST_MAPPING_JSON` or `add_and_remove` mapped lists, non-failing `skipped: true` on double opt-in, opted-out, or pending contacts, and post-import verification).
- Versioned human template titles and Liquid-free subjects in the Person Emailing tab and expanded Timeline detail cards (`template-metadata-cache.ts` with credential-scoped caching, in-flight deduplication, 1.5s lookup budget, soft-deleted template recovery, and silent cached `403 templates:read` fallback).
- Notifuse sidebar overview showing recent broadcasts, lists with active subscriber counts and 1-click copyable IDs, a transactional notifications IDs table (name and ID only) with 1-click Copy buttons, workflow action and timeline sync status badges, and three-state sync status (`Sync active`, `Mapped lists only`, `Sync paused`).
- Read-only Twenty CRM object permissions (`Person`, `Company`, `Opportunity`, `messageList`, `messageListMember`) plus scoped read/create on the app's own `timelineActivity` types, session checks on all HTTP routes, admin-only settings routes, and secret-forwarding protection when changing the Notifuse API URL.
- Deletion safety: soft deletes leave Notifuse contacts untouched, and optional permanent deletion requires an `external_id` match.
- UI translations in 6 locales (`en`, `fr-FR`, `de-DE`, `es-ES`, `pt-BR`, `it-IT`).
