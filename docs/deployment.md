# Deployment

## Enterprise install (Chrome, Google Admin or Group Policy)

1. Publish the zip from `dist/` as an **unlisted** Chrome Web Store item, or self-host the `.crx` with an update manifest.
2. Force-install it with `ExtensionInstallForcelist`: `"<extension-id>;https://clients2.google.com/service/update2/crx"`.
3. Push managed settings with the `3rdparty` policy. The schema is in `extension/schema/managed-schema.json`:

```json
{
  "3rdparty": {
    "extensions": {
      "<extension-id>": {
        "serverUrl": "https://cpq360.client.com",
        "environments": [
          { "host": "client-dev.bigmachines.com", "label": "Client DEV", "type": "DEV" },
          { "host": "client-test.bigmachines.com", "label": "Client TEST", "type": "TEST" },
          { "host": "client.bigmachines.com", "label": "Client", "type": "PROD" }
        ],
        "recordOnProd": false,
        "allowOffline": false,
        "telemetry": true,
        "freshnessDays": 14,
        "lockSettings": true
      }
    }
  }
}
```

With `lockSettings: true`, users cannot change the managed values on the Settings page.

Microsoft Edge uses the same package and the same policies, under `Software\Policies\Microsoft\Edge\3rdparty\extensions\<id>\policy`, delivered by Intune or Group Policy.

## Server

- Production: mount the `/api/ext` and `/api/admin` routes in CPQ 360, or run the reference server behind the client's reverse proxy with TLS 1.2+.
- Data location follows the server (EU clients: EU-hosted server).
- Jira: set `CPQ360_JIRA_URL`, `CPQ360_JIRA_USER`, `CPQ360_JIRA_TOKEN`, `CPQ360_JIRA_PROJECT`.
- Azure DevOps: set `CPQ360_ADO_ORG_URL`, `CPQ360_ADO_PROJECT`, `CPQ360_ADO_PAT`.
- Without these, defects are queued and exported as CSV.
- Back up the data directory. Rule-pack versions are immutable files and `audit.jsonl` is append-only.

## Per-client onboarding checklist

- [ ] Register the CPQ sites (host, label, DEV/TEST/UAT/PROD).
- [ ] Validate the selector pack on each site (BML editor, transaction, configuration pages; legacy and Redwood). Publish corrections with `PUT /api/admin/selectors`.
- [ ] Import the guideline catalogue as the baseline layer (`import-catalogue`), and the client's policies as the customer layer.
- [ ] Load the latest assessment export (`load-export` or `PUT /api/admin/export`).
- [ ] Issue API keys per user and role, and name at least two approvers.
- [ ] Run the client InfoSec review with the README security model.
