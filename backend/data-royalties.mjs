import {z} from 'zod';

const base = '/api/data-royalties';
const uuid = z.string().uuid();
const declaration = z.strictObject({
  sources: z.array(z.strictObject({dataset: uuid, basisPoints: z.number().int().min(1).max(5000)})).min(1).max(3),
  consent: z.literal(true)
}).refine(({sources}) => new Set(sources.map(source => source.dataset)).size === sources.length &&
  sources.reduce((total, source) => total + source.basisPoints, 0) <= 5000);

export async function installDataRoyalties(app, {db, authenticated}) {
  const rows = async (client, id) => (await client.query(
    'SELECT * FROM data_royalties WHERE derivative=? ORDER BY source', [id])).rows;
  const serialize = row => ({
    derivative: row.derivative, derivativeCommitment: row.derivative_commitment,
    source: row.source, sourceCommitment: row.source_commitment, sourceOwner: row.source_owner,
    derivativeTitle: row.title, derivativeOwner: row.derivative_owner,
    basisPoints: Number(row.basis_points), approved: Boolean(row.approved)
  });

  app.get(base, authenticated, async (req, res) => {
    const {rows: visible} = await db.query(`SELECT r.*,d.title,d.owner AS derivative_owner FROM data_royalties r JOIN datasets d ON d.id=r.derivative
      WHERE d.owner=? OR r.source_owner=? ORDER BY r.derivative,r.source LIMIT 300`, [req.wallet, req.wallet]);
    res.json({agreements: visible.map(serialize)});
  });
  app.post(base + '/:id', authenticated, async (req, res) => {
    const id = uuid.parse(req.params.id);
    const {sources} = declaration.parse(req.body);
    const agreements = await db.transaction(async tx => {
      const target = await tx.one("UPDATE datasets SET state=state WHERE id=? AND owner=? AND state='draft' RETURNING *", [id, req.wallet]);
      if (!target || target.license !== 'commercial-v1' || (await rows(tx, id)).length) return null;
      if (await tx.one('SELECT id FROM orders WHERE dataset=? LIMIT 1', [id]) ||
          await tx.one('SELECT derivative FROM data_royalties WHERE source=? LIMIT 1', [id])) return null;
      for (const source of sources) {
        const parent = await tx.one('UPDATE datasets SET state=state WHERE id=? RETURNING id,owner,commitment,license', [source.dataset]);
        if (!parent || parent.id === id || parent.owner === req.wallet || parent.license !== 'commercial-v1' ||
            (await rows(tx, parent.id)).length) return null;
      }
      for (const {dataset, basisPoints} of sources) {
        await tx.query(`INSERT INTO data_royalties(derivative,source,source_owner,source_commitment,derivative_commitment,basis_points)
          SELECT ?,id,owner,commitment,?,? FROM datasets WHERE id=?`, [id, target.commitment, basisPoints, dataset]);
      }
      return rows(tx, id);
    });
    if (!agreements) return res.status(409).json({error: 'Use an unsold commercial draft and distinct commercial source versions owned by others. Existing royalty declarations are fixed.'});
    res.status(201).json({agreements: agreements.map(serialize)});
  });
  app.post(base + '/:id/:source/approve', authenticated, async (req, res) => {
    z.strictObject({consent: z.literal(true)}).parse(req.body);
    const row = await db.one(`UPDATE data_royalties SET approved=1
      WHERE derivative=? AND source=? AND source_owner=? RETURNING *`,
    [uuid.parse(req.params.id), uuid.parse(req.params.source), req.wallet]);
    if (!row) return res.sendStatus(404);
    res.json(serialize(row));
  });
  return {
    async schedule(client, id, price) {
      const matches = await rows(client, id);
      if (matches.some(row => !row.approved)) return null;
      return matches.map(row => ({source: row.source, recipient: row.source_owner,
        amount: String(BigInt(price) * BigInt(row.basis_points) / 10000n)}));
    },
    async record(client, order, schedule) {
      for (const item of schedule) {
        await client.query('INSERT INTO order_royalties(order_id,source,recipient,amount) VALUES(?,?,?,?)',
          [order, item.source, item.recipient, item.amount]);
      }
    }
  };
}
