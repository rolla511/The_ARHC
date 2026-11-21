// Compare the registry with the balances in one committed PostgreSQL snapshot.
// Quantities and cents stay exact in SQL and are returned as strings for inspection.
export async function reconcileCoinStorage(db) {
  const { rows: [report] } = await db.query(`WITH wallet_serials AS (
    SELECT s.holding_id, SUM(s.available_quantity) AS quantity, SUM(s.credit_minor) AS credit,
      BOOL_AND(s.coin=h.coin AND s.holder_id=h.account_id AND CASE WHEN h.bucket='gift_rewards' THEN
        s.credit_minor IS NOT NULL AND s.credit_minor<=h.unit_value_minor AND s.available_quantity=
          round(s.credit_minor::numeric(40,24)/NULLIF(h.unit_value_minor,0),18)
      ELSE s.credit_minor IS NULL AND s.available_quantity=1 END) AS matches
    FROM arhc_coin_serials s JOIN arhc_coin_holdings h ON h.id=s.holding_id
    WHERE s.location='wallet' GROUP BY s.holding_id
  ), pending_lots AS (
    SELECT r.id::text AS reference, r.artist_id AS holder_id, 'lion_crown'::text AS coin, (lot->>'id')::uuid AS lot_id,
      (lot->>'quantity')::numeric AS quantity
    FROM arhc_coin_redemptions r CROSS JOIN LATERAL jsonb_array_elements(r.lots) AS lot
    WHERE r.status='pending_review' AND (lot->>'serialized')::boolean IS TRUE
  ), reserved_serials AS (
    SELECT transaction_reference AS reference, reserved_lot_id AS lot_id, holder_id, coin,
      COUNT(*) AS serials, SUM(available_quantity) AS quantity
    FROM arhc_coin_serials WHERE location='redemption'
    GROUP BY transaction_reference,reserved_lot_id,holder_id,coin
  ), registry AS (
    SELECT coin, COUNT(*) AS registered, MAX(serial) AS last_serial,
      SUM(CASE WHEN location='redemption' THEN 0 ELSE 1-available_quantity END) AS returned
    FROM arhc_coin_serials GROUP BY coin
  ), serial_totals AS (
    SELECT COALESCE(SUM(registered),0) AS registered, COALESCE(MAX(last_serial),0) AS last_serial FROM registry
  ), issues AS (
    SELECT 'wallet' AS area, h.coin, h.id::text AS reference,
      jsonb_build_object('holder',h.account_id,'lotIsSerialized',h.serialized,'serialsMatchLot',s.matches,
        'recordedQuantity',h.quantity::text,'locatedQuantity',s.quantity::text,
        'recordedCreditMinor',h.remaining_credit_minor::text,'locatedCreditMinor',s.credit::text) AS detail
    FROM arhc_coin_holdings h LEFT JOIN wallet_serials s ON s.holding_id=h.id
    WHERE (h.serialized OR s.holding_id IS NOT NULL) AND (
      NOT h.serialized OR s.matches IS DISTINCT FROM TRUE OR h.quantity IS DISTINCT FROM s.quantity
      OR h.remaining_credit_minor IS DISTINCT FROM s.credit
    )
    UNION ALL
    SELECT 'redemption', COALESCE(s.coin,'lion_crown'), COALESCE(p.reference,s.reference),
      jsonb_build_object('lot',COALESCE(p.lot_id,s.lot_id),'holder',COALESCE(p.holder_id,s.holder_id),
        'recordedQuantity',p.quantity::text,'locatedQuantity',s.quantity::text,'locatedSerials',s.serials::text)
    FROM pending_lots p FULL JOIN reserved_serials s
      ON p.reference=s.reference AND p.lot_id=s.lot_id AND p.holder_id=s.holder_id AND p.coin=s.coin
    WHERE p.quantity IS DISTINCT FROM s.quantity OR p.quantity IS DISTINCT FROM s.serials
    UNION ALL
    SELECT 'treasury',t.coin,t.coin,
      jsonb_build_object('recordedQuantity',t.serialized_quantity::text,'locatedQuantity',COALESCE(r.returned,0)::text)
    FROM arhc_coin_treasury t LEFT JOIN registry r USING (coin)
    WHERE t.serialized_quantity<>COALESCE(r.returned,0)
    UNION ALL
    SELECT 'registry',NULL,'serial_counter',
      jsonb_build_object('issuedThrough',c.last_serial::text,'highestLocatedSerial',s.last_serial::text,
        'locatedSerials',s.registered::text)
    FROM arhc_coin_serial_counter c CROSS JOIN serial_totals s
    WHERE c.last_serial<>s.last_serial OR c.last_serial<>s.registered
  )
  SELECT statement_timestamp() AS "checkedAt", (SELECT registered::text FROM serial_totals) AS "registeredSerials",
    NOT EXISTS (SELECT 1 FROM issues) AS balanced, (SELECT COUNT(*)::text FROM issues) AS "issueCount",
    COALESCE((SELECT jsonb_agg(to_jsonb(sample) ORDER BY area,coin,reference,detail)
      FROM (SELECT * FROM issues ORDER BY area,coin,reference,detail LIMIT 100) AS sample),'[]'::jsonb) AS issues`);
  return report;
}
