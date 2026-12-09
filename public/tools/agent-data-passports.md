# Agent Data Passports

In **Account → Manage tools and grants → Agent Data Passports**, choose an active grant with an agent API key, enter your partner’s Solana wallet, and set an expiry between one and 24 hours. Copy the passport code when it appears and give it to your agent to present to the partner.

The partner signs in with the named wallet and enters the code. Data Loom verifies it against the current grant and returns the issuer, named audience, tool name, declared purpose, dataset version commitment, and expiry. The partner receives no dataset rows, prompts, outputs, or agent credentials.

A passport proves the authorization on record when it is checked. It does not authenticate who handed over the code, grant the partner access, or guarantee that an inference payment will succeed. Verify it online before using it. A revoked passport, revoked grant, rotated agent key, or unavailable source fails verification. The code is shown once and stored only as a hash.

Authenticated clients can submit the code to `POST /api/agent-passports/verify` with JSON body `{"code":"loom_passport_…"}`. Use the partner’s existing Data Loom wallet session. The code is never a bearer token for agent tools.
