# Model Improvement Bonuses

A buyer selects their own private holdout and baseline training draft, enters a contributor's private training version ID, and proposes a USDC bonus. Data Loom pins all three versions, the scoring method, and the minimum gain. The contributor accepts before the buyer can run the comparison.

The existing confidential ablation runtime compares a text classifier trained on the buyer's baseline with the same classifier trained on the baseline plus the contributor's rows. Both use the same holdout. The model is multinomial naive Bayes and scoring uses normalized exact-match classification accuracy. Qualification uses the change rounded to the nearest 20 percentage points. The test requires at least 10 benchmark cases, rejects matching training and holdout text, and allows one released report per holdout fingerprint. It estimates value for this evaluation setup.

A qualifying report makes the voluntary bonus available for checkout. The buyer reviews and signs an exact Solana mainnet USDC transaction, split 70% to the contributor and 30% to Data Loom. No funds are reserved upfront. The same checkout can be resumed while valid, and a submitted payment can be recovered by signature after finalization. Expired quotes cannot be replaced in this release. The proposal and payment do not grant download or standalone data rights.
