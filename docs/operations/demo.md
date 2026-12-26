# Try Phishing Support locally

Run the demo from the project root with Bun. On a fresh checkout, install the locked dependencies once with `bun install --frozen-lockfile`. The demo itself works offline.

```sh
bun --no-env-file run demo
```

Open the **127.0.0.1** address printed in the terminal. The port is chosen automatically. Every page displays **Local demo · Synthetic cases · Delivery disabled**. Use only the sample data. No setup file, operator login, model key, browser service or mailbox is needed.

## Follow the parcel report

1. **Recover an email report.** Open the sample delivery notice. The simulated interruption left a failed case with a report already saved. Note the case ID in the address bar. In **Reports**, inspect the recorded outgoing message and the provider’s reply. **Files** includes the original sample email. Choose **Replay email** twice. The status changes to reported, the ID stays the same and the original history survives.
2. **Check the linked website.** Follow the link on the email case or return to **Walkthrough**. The host claims it disabled the site, but the latest recorded check still found it online. Choose **Replay suspension** to add the next observation. The case now shows a confirmed takedown. Both checks are fixtures. The demo never visits the address.
3. **Review a draft.** Open **Operator** in two tabs. Save a change in one tab. Edit the older copy in the other and try to save it. Compare both versions, choose one and review it again. Approve or discard the draft. The real editor uses the word “Send”. Approval leaves a job in the temporary database with no worker to deliver it. The operator page confirms that no mail went out.

Press **Ctrl+C** in the terminal to stop. The runner closes SQLite and deletes the temporary database and evidence files. Starting it again creates fresh cases with new IDs. A forced kill or power loss can leave a `phishing-support-demo-*` directory in the operating system’s temporary folder.

## What runs

The demo uses the application’s submission list, case view, draft editor, SQLite migrations, intake transactions and report history. It bundles those components and the project stylesheet in memory. All case addresses use the reserved `.test` domain. A recorded analysis, sample messages and local site observations stand in for external services.

The launcher clears inherited configuration before importing the application and creates an operator identity just for this process. It binds to IPv4 loopback and accepts only demo routes. It never starts the Next.js server, background workers, mail transport or a live browser. General uploads, URL submissions and unrelated operator actions are unavailable. Anyone on the same machine who can open the printed address can edit the synthetic draft.

## Verify the demo

```sh
bun test --no-env-file --isolate src/lib/demo
```

The tests use disposable databases. They reopen a saved case, repeat intake, check provider history and site outcomes, exercise conflicting edits, and start and stop a separate loopback runner. They also verify that a failed startup removes temporary files.
