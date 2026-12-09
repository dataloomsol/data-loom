# Private Data Demand Board

After an active Agent Data Mission finishes without a qualifying listing, the buyer can opt in to sharing one broad category. Partial matches can still qualify as unmet needs. The board never receives free-form goal text, dataset IDs, baseline rows, budgets, or receipt contents. The buyer can withdraw the signal during the current UTC week.

The public API shows categories from the last completed Monday-to-Monday UTC week only. A category appears after at least five distinct signed-in wallets opt in. Exact totals and individual signals are not published. The cutoff is by wallet, so it is not a count of distinct people or companies. A signal expresses a need, not a buying commitment.

Find the board under Account → Manage tools and grants → Agent Data Missions. The aggregate-only endpoint is GET /api/data-demand.
