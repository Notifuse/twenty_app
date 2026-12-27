# Notifuse for Twenty

[![CI](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml/badge.svg)](https://github.com/Notifuse/twenty_app/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/Notifuse/twenty_app/graph/badge.svg)](https://codecov.io/gh/Notifuse/twenty_app)

Official [Notifuse](https://www.notifuse.com) app for [Twenty CRM](https://twenty.com) (`twenty-sdk@2.65.0`). [Read the docs](https://www.notifuse.com/docs/integrations/twenty-app/).

![Notifuse for Twenty](.github/cover.png)

## Features

- Sync People, Companies, and Opportunity aggregates one-way from Twenty to Notifuse (off by default).
- Sync Companies to Notifuse companies and link each contact to its own, with the job title as its role (off by default, requires Notifuse 46.0).
- Map Twenty mailing lists to Notifuse lists (`Add only` or `Add and remove`), or create a Notifuse list from Settings.
- View list memberships, recent emails, and site visits under each Person's Emailing tab, with one-click unsubscribe.
- Log email events (`sent`, `bounced`, `complained`, `unsubscribed`, `failed`, plus optional `opened` and `clicked`) on the Contact Timeline.
- Preview sent emails and broadcast or transactional templates in Twenty's Side Panel (HTML or plain text, desktop or mobile, A/B variations, and translations) with open and click tracking disabled.
- Trigger Notifuse actions from Twenty Workflows (admin opt-in) or `Cmd+K`, and copy list or notification IDs from the Notifuse sidebar page.
- Translated into `en`, `fr-FR`, `de-DE`, `es-ES`, `it-IT`, and `pt-BR`.

## Setup

1. Open **Settings › Notifuse** in Twenty as a workspace admin.
2. Enter your Notifuse API URL, Workspace ID, and API key, then click **Test connection**.
3. Pick your field mappings, list rules, timeline events, or workflow actions and save.

Local dev setup is in [SETUP.md](SETUP.md).

## Privacy and security

The app has read-only access to `Person`, `Company`, `Opportunity`, `messageList`, and `messageListMember`, plus read/create on its own timeline activity types. Twenty stores the API key as an encrypted secret and clears it if you change the API URL.

Only the fields you map in Settings, plus the email addresses and variables used by list, transactional, or workflow actions, leave Twenty. If you turn on company sync, each Company's name, domains, address, annual revenue, and employee count are sent too, along with the job title of its People. They go straight to your configured Notifuse server (`NOTIFUSE_API_URL`) with no AI provider or third-party proxy in between.

Data retention follows your Notifuse workspace settings (Notifuse keeps opt-out records for 3 years). Trashing a Person in Twenty leaves the Notifuse contact intact. You can delete contacts in Notifuse directly, or turn on permanent-deletion sync in Settings (requires a matching `external_id`).

## Pricing

The Twenty app is free and open source (MIT) with no in-app billing or Twenty credit charges. It connects to a Notifuse instance: self-hosted Community Edition is free, and paid plans are at [notifuse.com/pricing](https://www.notifuse.com/pricing/).

## Support

For setup help or bug reports, read the [docs](https://www.notifuse.com/docs/integrations/twenty-app/) or open an issue on [GitHub](https://github.com/Notifuse/twenty_app/issues).

[Website](https://www.notifuse.com) · [Pricing](https://www.notifuse.com/pricing/) · [Docs](https://www.notifuse.com/docs/integrations/twenty-app/) · [Issues](https://github.com/Notifuse/twenty_app/issues) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
