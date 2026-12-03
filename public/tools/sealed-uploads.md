# Post-Quantum Sealed Uploads

A contributor can choose a sealed upload from the reviewed contribution form. The browser requests a one-time key, verifies its Intel TDX quote against independently approved workload measurements, and encrypts the complete submission before sending it.

Use a JSON measurement file obtained through a trusted channel. The file must contain exactly the six fields `mrTd`, `mrConfigId`, `rtMr0`, `rtMr1`, `rtMr2`, and `rtMr3`, each a lowercase 96-character hex value. Approve the measurements only after independently verifying the production OS, app identity, release manifest and deployed code. Do not treat values returned by an unverified upload service as approval. A changed measured workload requires a newly reviewed file.

The browser verifies the quote against Intel's production root and checks the platform TCB, advisory list, and fresh challenge binding. The browser uses X-Wing (ML-KEM-768 and X25519) for key establishment and AES-256-GCM for the submission. The key is limited to one attempt by the authenticated session and expires after five minutes. Failure leaves the draft in the browser and never triggers a standard upload.

The approved runtime decrypts the submission and applies the regular dataset validation, storage, and consent rules. This protection covers the browser-to-runtime upload envelope. Dataset storage, downloads, wallets, hardware attestation, and paid inference keep their own security models. The browser must load the upload client from a trusted copy of the app.

The production setting `ENABLE_SEALED_UPLOADS=true` enables this path only on the approved confidential host. The status endpoint is `GET /api/sealed-uploads/status`.
