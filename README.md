![Notifuse for Twenty](.github/cover.png)

# Notifuse for Twenty

[![CI](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml/badge.svg)](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/Notifuse/twenty_app/graph/badge.svg)](https://codecov.io/gh/Notifuse/twenty_app)

Official [Notifuse](https://www.notifuse.com) app for [Twenty CRM](https://twenty.com) (`twenty-sdk@2.65.0`).

## Features

- **Contact sync (Twenty to Notifuse)**: one-way sync of `Person`, `Company`, and `Opportunity` fields (native fields, scalar custom fields with Notifuse labels, dedicated JSON slot, and opportunity aggregates) plus nightly catch-up. Off by default and never touches list subscriptions or opt-outs.
- **Twenty mailing list sync**: map Twenty `messageList` lists to Notifuse lists independently of global contact sync, with 1-click `Create in Notifuse`, `Add only` vs `Managed by Twenty (add and remove)` modes, explicit double opt-in confirmation, and strict opt-out preservation.
- **Live Person Emailing tab**: inspect live Notifuse list memberships (with 1-click single-list or all-list unsubscribe), recent email history with human template titles, and web analytics visits without duplicating data in Twenty.
- **Native Contact Timeline events**: optional 10-minute polling (plus immediate refresh after transactional sends) across 7 custom timeline activity types (`sent`, `bounced`, `complained`, `unsubscribed`, `failed`, and optional `opened`/`clicked`), filtered by 4 toggles, deduplicated via UUIDv5, with zero PII stored on timeline rows.
- **Side Panel email preview**: open any sent email from the Contact Timeline or Emailing tab in Twenty's native Side Panel, replayed from the exact template version with tracking disabled, strict HTML/CSS sanitization, link neutralization, `script-src 'none'` CSP, and HTML/Plain text + Fit/Desktop/Mobile controls.
- **Native Twenty Workflow actions** (admin opt-in, off by default):
  - **Send Notifuse transactional email** with deterministic namespaced idempotency keys (`external_id`) and coalesced timeline refresh.
  - **Track Notifuse custom event** (`customEvents.upsert`) for Notifuse automations, dynamic segments, and goal attribution.
  - **Subscribe contact to Notifuse list** for unmapped or `add_only` single opt-in lists, with fail-closed protection against `add_and_remove` lists and non-failing skip on double opt-in or opt-outs.
- **Command menu (`Cmd+K`) & sidebar overview**: bulk subscribe/remove People on lists, send a transactional email directly from a Person record, and view recent broadcasts, list stats, and 1-click copyable list and notification IDs.
- **6 languages**: `en`, `fr-FR`, `de-DE`, `es-ES`, `it-IT`, and `pt-BR`.

## Setup

1. Open **Settings › Notifuse** in Twenty as a workspace admin.
2. Enter your **Notifuse API URL** (for example `https://acme.notifuse.cloud`), optional **Console URL**, **Workspace ID**, and an **API key** created in Notifuse under *Settings › Team & API keys*.
3. Click **Test connection**, configure your field mapping, list mappings, timeline filters, or workflow actions, and click **Save settings**.

For local development and CLI commands, see [SETUP.md](SETUP.md).

## Permissions and privacy

- **Read-only CRM objects**: the app only requests read access to `Person`, `Company`, `Opportunity`, `messageList`, and `messageListMember`, plus read/create on `timelineActivity` scoped to its own 7 activity types.
- **Session & RBAC checks**: all HTTP routes require a Twenty user session (`userWorkspaceId`); configuration and manual sync routes require workspace admin permissions; Person detail and preview routes check delegated Person access and verify live email ownership against Notifuse. Note that because Notifuse keys contacts by email, editing a Person's primary email links the live Emailing tab to the Notifuse contact for that address.
- **Secrets & outbound safety**: the Notifuse API key is stored encrypted as a secret variable, cleared before any API URL rotation, and requires re-entry when changing the API URL. Outbound calls reject HTTP redirects and metadata endpoints.
- **Workflow boundary**: automated Twenty Workflows run unattended with the workspace Notifuse API key and are disabled until an admin enables `WORKFLOW_ACTIONS_ENABLED` in Settings › Notifuse.
- **Deletion safety**: trashing a Person leaves the Notifuse contact intact; optional permanent deletion only deletes a Notifuse contact whose `external_id` matches that Person ID.

## Links & support

- Website: [notifuse.com](https://www.notifuse.com)
- Documentation: [docs.notifuse.com](https://docs.notifuse.com)
- Issues: [github.com/Notifuse/twenty_app/issues](https://github.com/Notifuse/twenty_app/issues)
- Support: [hello@notifuse.com](mailto:hello@notifuse.com)
- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE)
