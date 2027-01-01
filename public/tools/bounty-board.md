# Data Loom bounty board

The Marketplace lists native Data Loom answer and dataset gap bounties alongside curated external data challenges. Open an external listing at its source to confirm its availability, terms, eligibility, and submission rules. The displayed prize can be a competition-wide pool.

`GET /api/bounty-board` returns native bounties and external listings separately. External listings are maintained in `backend/external-bounties.json` and removed from the response at their listed deadline. Update the catalog as organizers add or change challenges. Keep the official competition URL, UTC deadline, and published prize label for each listing.
