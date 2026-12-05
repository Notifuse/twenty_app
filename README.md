# Notifuse for Twenty

[![CI](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml/badge.svg)](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/Notifuse/twenty_app/graph/badge.svg)](https://codecov.io/gh/Notifuse/twenty_app)

Official [Notifuse](https://www.notifuse.com) app for [Twenty CRM](https://twenty.com) (`twenty-sdk@2.65.0`). [Read the documentation](https://www.notifuse.com/docs/integrations/twenty-app/).

![Notifuse for Twenty](.github/cover.png)

## Features

- Sync People, Companies, and Opportunity aggregates from Twenty to Notifuse (one-way, off by default).
- Map Twenty mailing lists to Notifuse lists (`Add only` or `Add and remove`), or create a Notifuse list in one click.
- View live list memberships, recent emails, and web analytics visits on each Person under the Emailing tab, with one-click unsubscribe.
- Log Notifuse email events (`sent`, `bounced`, `complained`, `unsubscribed`, `failed`, and optional `opened`/`clicked`) in the Contact Timeline.
- Preview any sent email in Twenty's Side Panel (HTML or plain text, desktop or mobile) without triggering open or click tracking.
- Run Notifuse actions from Twenty Workflows (admin opt-in): send transactional emails, track custom events, or subscribe contacts to a list.
- Bulk subscribe/remove contacts and send transactional emails from `Cmd+K`, or inspect broadcasts and copy list/notification IDs from the Notifuse sidebar page.
- Available in 6 languages: `en`, `fr-FR`, `de-DE`, `es-ES`, `it-IT`, and `pt-BR`.

## Setup

1. Open **Settings › Notifuse** in Twenty as a workspace admin.
2. Enter your Notifuse API URL, Workspace ID, and API key, then click **Test connection**.
3. Configure your field mapping, list mappings, timeline events, or workflow actions and save.

Local dev instructions are in [SETUP.md](SETUP.md).

## Security

- Read-only access to CRM objects (`Person`, `Company`, `Opportunity`, `messageList`, `messageListMember`), plus read/create on the app's own timeline activity types.
- API keys are stored as encrypted secret variables; changing the API URL clears the saved key.
- Trashing a Person never deletes the Notifuse contact.

## Links

[Website](https://www.notifuse.com) · [Docs](https://www.notifuse.com/docs/integrations/twenty-app/) · [Issues](https://github.com/Notifuse/twenty_app/issues) · [Changelog](CHANGELOG.md) · [License (MIT)](LICENSE)
