# 💧 Utility Bill Automation for Property Management

An end-to-end automation system, built with **Google Apps Script (JavaScript)**, that runs in production at a property management company. It takes every water-bill invoice from the moment it arrives by email to a filed, recorded, accounting-ready payment, with no manual work.

> I built this while working in the company's rental department. The code here is anonymized: building names, email addresses and spreadsheet IDs are placeholders.

---

## The problem

Water bills for apartments in several buildings arrived as PDF attachments in Gmail. Each one had to be opened, read, matched to the right building and apartment, saved to the right Dropbox folder, logged in a spreadsheet, and sent on to the accountant. This was slow, repetitive, and easy to get wrong.

## The solution

A script runs every morning and does the whole process automatically:

```mermaid
flowchart LR
    A[Gmail inbox<br/>unread invoice PDFs] --> B[PDF → text<br/>OCR via Drive API]
    B --> C[Parse invoice<br/>contract no., address,<br/>period, amount, due date]
    C --> D{Match to<br/>building & apartment}
    D -->|matched| E[Save PDF to<br/>apartment folder in Dropbox]
    D -->|no match| F[Unmatched list<br/>for manual review]
    E --> G[Log in building's<br/>Google Sheet]
    G --> H[Rebuild central<br/>'payments due' sheet]
    H --> I[Draft email to<br/>accounting with links]
```

## Key features

- **Email intake:** finds unread Gmail messages with PDF attachments, and marks an email as read only after every PDF in it has been handled successfully.
- **PDF text extraction with OCR:** converts each invoice to text and pulls out the contract number, property address, billing period, amount due, and due date.
- **Invoice matching:** matches each invoice to the correct building and apartment using contract-number lookups. It handles several contract-number formats, buildings with shared meters, and single-apartment buildings.
- **Payment classification:** decides whether each bill is paid by standing order, needs manual payment, or needs review.
- **Dropbox filing:** uploads each PDF to the correct building and apartment folder through the Dropbox API, using OAuth with refresh tokens.
- **Google Sheets records:** keeps a month-by-month invoice ledger for each building, plus a central "payments due" sheet. When someone updates a status there, the change is synced back automatically.
- **Accounting handoff:** creates ready-to-send Gmail drafts for the accounting team with the invoice details and document links.
- **Safe by design:** invoices that match no building are never dropped; they go to a review list. The script never processes the same email twice, and it includes a diagnostics function for troubleshooting.

## Tech stack

| Area | Technology |
|---|---|
| Language / runtime | JavaScript, Google Apps Script |
| Email | Gmail API (`GmailApp`) |
| Data | Google Sheets API |
| Documents | Google Drive API v3 (PDF → text conversion / OCR) |
| File storage | Dropbox HTTP API (OAuth 2 with refresh tokens) |
| Scheduling | Apps Script time-based and on-edit triggers |

## Code structure

The script (`Code.js`) is about 1,750 lines, organized into sections:

1. Configuration (buildings, tabs, recipients)
2. Constants and utilities
3. Gmail intake, PDF reading and invoice parsing
4. Dropbox client
5. Building sheets: contract lookup, monthly groups, rows
6. Invoice processing pipeline
7. Central payments sheet: sync, edit handler, dropdowns
8. Accountant email drafts
9. Daily runner and triggers
10. One-time Dropbox authorization
11. Diagnostics

## Setup

1. Create an Apps Script project and paste in the script.
2. Turn on the **Advanced Drive service** (Drive API v3).
3. Fill in `CONFIG` with your buildings, spreadsheet IDs and email addresses.
4. Add the Dropbox app key and secret to **Script Properties**, then run `showDropboxAuthorizationUrl()` and `exchangeDropboxAuthorizationCode()` once.
5. Run `installDailyWaterInvoiceTrigger_V1()` and `installCentralWaterPaymentEditTrigger_V1()` to schedule it.

No secrets are stored in the code. All tokens and IDs are kept in Script Properties.

## What I learned

- Parsing real-world documents is messy. Invoices from different buildings used different contract-number formats, so the matching logic had to be flexible without making wrong matches.
- Automation that handles money has to fail safely. Anything uncertain goes to a human for review instead of being guessed.
- Connecting several services (Gmail, Drive, Sheets, Dropbox) meant handling OAuth, token refresh, rate limits and partial failures.
