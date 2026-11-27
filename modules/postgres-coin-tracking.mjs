const LOCATION_CHANNEL = 'arhc_coin_locations_changed';

export const COIN_TRACKING_SCHEMA = `
ALTER TABLE arhc_coin_holdings ADD COLUMN IF NOT EXISTS serialized BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE arhc_coin_treasury ADD COLUMN IF NOT EXISTS serialized_quantity NUMERIC(40,18) NOT NULL DEFAULT 0
  CHECK (serialized_quantity >= 0 AND serialized_quantity <= quantity);

CREATE TABLE IF NOT EXISTS arhc_coin_serial_counter (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_serial BIGINT NOT NULL DEFAULT 0 CHECK (last_serial >= 0)
);
INSERT INTO arhc_coin_serial_counter DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE SEQUENCE IF NOT EXISTS arhc_coin_group_m;
CREATE SEQUENCE IF NOT EXISTS arhc_coin_group_hk;
CREATE SEQUENCE IF NOT EXISTS arhc_coin_group_kk;
CREATE SEQUENCE IF NOT EXISTS arhc_coin_group_k;
CREATE SEQUENCE IF NOT EXISTS arhc_coin_group_h;
CREATE TABLE IF NOT EXISTS arhc_coin_disbursement_groups (
  code TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES arhc_coin_orders(order_id),
  position INTEGER NOT NULL CHECK (position > 0),
  quantity INTEGER NOT NULL CHECK (quantity IN (1000000, 100000, 10000, 1000, 100)),
  UNIQUE (order_id, position)
);

CREATE TABLE IF NOT EXISTS arhc_coin_serials (
  serial BIGINT PRIMARY KEY CHECK (serial > 0),
  coin TEXT NOT NULL REFERENCES arhc_coin_treasury(coin),
  source_order_id TEXT REFERENCES arhc_coin_orders(order_id),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  location TEXT NOT NULL CHECK (location IN ('wallet','redemption','treasury')),
  holder_id UUID,
  acquired_at TIMESTAMPTZ,
  cycle_order_id TEXT REFERENCES arhc_coin_orders(order_id),
  cycle_account_id UUID,
  cycle_acquired_at TIMESTAMPTZ,
  holding_id UUID REFERENCES arhc_coin_holdings(id) DEFERRABLE INITIALLY DEFERRED,
  reserved_lot_id UUID,
  available_quantity NUMERIC(40,18) NOT NULL CHECK (available_quantity BETWEEN 0 AND 1),
  credit_minor INTEGER CHECK (credit_minor > 0),
  last_kind TEXT NOT NULL,
  transaction_reference TEXT NOT NULL,
  group_code TEXT REFERENCES arhc_coin_disbursement_groups(code),
  beneficiary_id UUID,
  CHECK (location = 'wallet' OR credit_minor IS NULL),
  CHECK ((location = 'wallet') = (holding_id IS NOT NULL)),
  CHECK ((location = 'redemption') = (reserved_lot_id IS NOT NULL)),
  CHECK (
    (location = 'treasury' AND holder_id IS NULL AND acquired_at IS NULL AND available_quantity = 0
      AND cycle_order_id IS NULL AND cycle_account_id IS NULL AND cycle_acquired_at IS NULL)
    OR (location <> 'treasury' AND holder_id IS NOT NULL AND acquired_at IS NOT NULL AND available_quantity > 0
      AND cycle_order_id IS NOT NULL AND cycle_account_id IS NOT NULL AND cycle_acquired_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS arhc_serial_holding_idx ON arhc_coin_serials(holding_id, serial) WHERE holding_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS arhc_serial_reserve_idx ON arhc_coin_serials(transaction_reference, reserved_lot_id, serial) WHERE location='redemption';
CREATE INDEX IF NOT EXISTS arhc_serial_treasury_idx ON arhc_coin_serials(coin, serial) WHERE location='treasury';
CREATE INDEX IF NOT EXISTS arhc_serial_holder_idx ON arhc_coin_serials(holder_id, serial);

CREATE TABLE IF NOT EXISTS arhc_coin_movements (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  serial BIGINT NOT NULL REFERENCES arhc_coin_serials(serial),
  kind TEXT NOT NULL,
  transaction_reference TEXT NOT NULL,
  group_code TEXT REFERENCES arhc_coin_disbursement_groups(code),
  from_location TEXT,
  to_location TEXT NOT NULL,
  from_holder_id UUID,
  to_holder_id UUID,
  from_acquired_at TIMESTAMPTZ,
  to_acquired_at TIMESTAMPTZ,
  cycle_order_id TEXT NOT NULL REFERENCES arhc_coin_orders(order_id),
  cycle_account_id UUID NOT NULL,
  cycle_acquired_at TIMESTAMPTZ NOT NULL,
  beneficiary_id UUID,
  quantity NUMERIC(40,18) NOT NULL CHECK (quantity > 0 AND quantity <= 1),
  credit_spent_minor INTEGER,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS arhc_movements_serial_idx ON arhc_coin_movements(serial, id);
CREATE INDEX IF NOT EXISTS arhc_movements_reference_idx ON arhc_coin_movements(transaction_reference, id);
CREATE INDEX IF NOT EXISTS arhc_movements_group_idx ON arhc_coin_movements(group_code, id) WHERE group_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS arhc_coin_paid_orders_idx ON arhc_coin_orders(paid_at DESC, order_id DESC) WHERE paid_at IS NOT NULL;

CREATE OR REPLACE FUNCTION arhc_log_coin_movement() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  previous arhc_coin_serials%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    previous := OLD;
    IF NEW.serial IS DISTINCT FROM previous.serial OR NEW.coin IS DISTINCT FROM previous.coin
      OR NEW.source_order_id IS DISTINCT FROM previous.source_order_id
      OR NEW.registered_at IS DISTINCT FROM previous.registered_at THEN
      RAISE EXCEPTION 'A coin serial and its provenance cannot be changed';
    END IF;
  END IF;
  INSERT INTO arhc_coin_movements (
    serial, kind, transaction_reference, group_code, from_location, to_location,
    from_holder_id, to_holder_id, from_acquired_at, to_acquired_at,
    cycle_order_id, cycle_account_id, cycle_acquired_at, beneficiary_id, quantity, credit_spent_minor
  ) VALUES (
    NEW.serial, NEW.last_kind, NEW.transaction_reference, NEW.group_code,
    CASE WHEN TG_OP = 'INSERT' AND NEW.last_kind = 'legacy_reissue' THEN 'treasury' ELSE previous.location END,
    CASE WHEN NEW.last_kind = 'gift_spend' THEN 'treasury' ELSE NEW.location END,
    previous.holder_id, CASE WHEN NEW.last_kind <> 'gift_spend' THEN NEW.holder_id END, previous.acquired_at,
    CASE WHEN NEW.last_kind <> 'gift_spend' THEN NEW.acquired_at END,
    COALESCE(NEW.cycle_order_id, previous.cycle_order_id), COALESCE(NEW.cycle_account_id, previous.cycle_account_id),
    COALESCE(NEW.cycle_acquired_at, previous.cycle_acquired_at), NEW.beneficiary_id,
    CASE WHEN NEW.last_kind = 'gift_spend' THEN previous.available_quantity - NEW.available_quantity ELSE 1 END,
    CASE WHEN NEW.last_kind = 'gift_spend' THEN previous.credit_minor - COALESCE(NEW.credit_minor, 0) END
  );
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS arhc_coin_movement ON arhc_coin_serials;
CREATE TRIGGER arhc_coin_movement AFTER INSERT OR UPDATE ON arhc_coin_serials
  FOR EACH ROW EXECUTE FUNCTION arhc_log_coin_movement();

CREATE OR REPLACE FUNCTION arhc_notify_coin_locations() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('${LOCATION_CHANNEL}', TG_TABLE_SCHEMA);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS arhc_coin_location_change ON arhc_coin_serials;
CREATE TRIGGER arhc_coin_location_change AFTER INSERT OR UPDATE ON arhc_coin_serials
  FOR EACH STATEMENT EXECUTE FUNCTION arhc_notify_coin_locations();
`;

const DISBURSEMENT_GROUPS = [[1000000, 'M'], [100000, 'HK'], [10000, 'KK'], [1000, 'K'], [100, 'H']];

export function planDisbursement(quantity) {
  const groups = [];
  let position = 1;
  for (const [size, prefix] of DISBURSEMENT_GROUPS) {
    while (quantity >= size) {
      groups.push({ position, quantity: size, prefix });
      position += size;
      quantity -= size;
    }
  }
  if (quantity) groups.push({ position, quantity, prefix: null });
  return groups;
}

function assertCount(actual, expected) {
  if (actual !== expected) throw new Error('Coin serials and ledger quantities are out of balance.');
}

export async function recordDisbursement(client, order, holdingId) {
  const { coin, order_id: orderId, account_id: accountId, quantity } = order;
  // Hold the treasury row until the balances and serials commit together.
  // A fractional return stays in the accounting total but cannot be reissued.
  const { rows: [treasury] } = await client.query(`SELECT FLOOR(quantity - serialized_quantity)::text AS legacy
    FROM arhc_coin_treasury WHERE coin=$1 FOR UPDATE`, [coin]);
  const { rows: [returned] } = await client.query(`SELECT count(*)::int AS available FROM (
    SELECT serial FROM arhc_coin_serials WHERE coin=$1 AND location='treasury' ORDER BY serial LIMIT $2
  ) AS eligible`, [coin, quantity]);
  let reissued = returned.available;
  const unregistered = quantity - reissued;
  const legacyAvailable = BigInt(treasury.legacy);
  let legacy = legacyAvailable < BigInt(unregistered) ? Number(legacyAvailable) : unregistered;
  const recycled = reissued + legacy;
  const minted = quantity - recycled;
  let nextSerial;
  if (unregistered) {
    const { rows: [counter] } = await client.query(`UPDATE arhc_coin_serial_counter SET last_serial=last_serial+$1::bigint
      RETURNING last_serial-$1::bigint+1 AS first_serial`, [unregistered]);
    nextSerial = BigInt(counter.first_serial);
  }

  for (const group of planDisbursement(quantity)) {
    let code = null;
    if (group.prefix) {
      const { rows: [batch] } = await client.query(`INSERT INTO arhc_coin_disbursement_groups(code,order_id,position,quantity)
        VALUES ($4::text||nextval($5::regclass),$1,$2,$3)
        RETURNING code`, [orderId, group.position, group.quantity, group.prefix, `arhc_coin_group_${group.prefix.toLowerCase()}`]);
      code = batch.code;
    }
    const recycledSerials = Math.min(reissued, group.quantity);
    if (recycledSerials) {
      const moved = await client.query(`UPDATE arhc_coin_serials SET location='wallet', holder_id=$2,
        acquired_at=transaction_timestamp(), cycle_order_id=$3, cycle_account_id=$2,
        cycle_acquired_at=transaction_timestamp(), holding_id=$4, available_quantity=1,
        last_kind='reissued', transaction_reference=$3, group_code=$5, beneficiary_id=NULL
        WHERE serial IN (SELECT serial FROM arhc_coin_serials WHERE coin=$1 AND location='treasury' ORDER BY serial LIMIT $6)`,
      [coin, accountId, orderId, holdingId, code, recycledSerials]);
      assertCount(moved.rowCount, recycledSerials);
      reissued -= recycledSerials;
    }
    const registered = group.quantity - recycledSerials;
    if (!registered) continue;
    const legacyCount = Math.min(legacy, registered);
    await client.query(`INSERT INTO arhc_coin_serials(serial,coin,source_order_id,location,holder_id,acquired_at,
      cycle_order_id,cycle_account_id,cycle_acquired_at,holding_id,available_quantity,last_kind,transaction_reference,group_code)
      SELECT serial,$1,CASE WHEN serial >= $7::bigint THEN $3 END,'wallet',$2,transaction_timestamp(),
        $3,$2,transaction_timestamp(),$4,1,CASE WHEN serial >= $7::bigint THEN 'issued' ELSE 'legacy_reissue' END,$3,$5
      FROM generate_series($6::bigint,$8::bigint) AS serial`,
    [coin, accountId, orderId, holdingId, code, nextSerial.toString(), String(nextSerial + BigInt(legacyCount)), String(nextSerial + BigInt(registered) - 1n)]);
    nextSerial += BigInt(registered);
    legacy -= legacyCount;
  }
  await client.query(`UPDATE arhc_coin_treasury SET quantity=quantity-$2::numeric,
    serialized_quantity=serialized_quantity-$3::numeric WHERE coin=$1`, [coin, recycled, returned.available]);
  return { recycled: String(recycled), minted: String(minted) };
}

export async function recordTrade(client, lot, holdingId, holderId, reference, creditMinor = null) {
  if (!lot.serialized) return;
  const moved = await client.query(`UPDATE arhc_coin_serials SET holding_id=$2, holder_id=$3,
    acquired_at=transaction_timestamp(), last_kind='trade', transaction_reference=$4, group_code=NULL, credit_minor=$5
    WHERE serial IN (SELECT serial FROM arhc_coin_serials WHERE holding_id=$1 ORDER BY serial LIMIT $6)`,
  [lot.id, holdingId, holderId, reference, creditMinor, lot.quantity]);
  assertCount(moved.rowCount, lot.quantity);
}

export async function recordEventPayment(client, lot, holdingId, holderId, reference, quantity) {
  if (!lot.serialized) return;
  const moved = await client.query(`UPDATE arhc_coin_serials SET holding_id=$2,holder_id=$3,
    acquired_at=clock_timestamp(),last_kind='event_payment',transaction_reference=$4,group_code=NULL,beneficiary_id=NULL
    WHERE serial IN (SELECT serial FROM arhc_coin_serials WHERE holding_id=$1 AND available_quantity=1
      AND credit_minor=$6 ORDER BY serial LIMIT $5)`,[lot.id,holdingId,holderId,reference,quantity,lot.unit_value_minor]);
  assertCount(moved.rowCount,quantity);
}

export async function recordGiftSpend(client, lot, spent, reference, beneficiaryId) {
  // Serial order spends one coin at a time, so the first coin is the only
  // possible partial balance in this lot before the contribution.
  const { rows: [row] } = await client.query(`WITH balances AS (
    SELECT serial, available_quantity, credit_minor,
      COALESCE(sum(credit_minor) OVER (ORDER BY serial ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS prior_credit
    FROM (
      SELECT serial, available_quantity, credit_minor FROM arhc_coin_serials WHERE holding_id=$1 ORDER BY serial
      LIMIT (($2::bigint+$5::bigint-1)/$5::bigint+1)
    ) AS next_coins
  ), spending AS (
    SELECT serial, available_quantity, credit_minor,
      LEAST(credit_minor, $2::bigint-prior_credit)::int AS spent
    FROM balances WHERE prior_credit < $2::bigint
  ), moved AS (
    UPDATE arhc_coin_serials AS c SET
      available_quantity=round((s.credit_minor-s.spent)::numeric(40,24)/$5::numeric,18),
      credit_minor=NULLIF(s.credit_minor-s.spent,0),
      location=CASE WHEN s.credit_minor=s.spent THEN 'treasury' ELSE 'wallet' END,
      holding_id=CASE WHEN s.credit_minor>s.spent THEN c.holding_id END,
      holder_id=CASE WHEN s.credit_minor>s.spent THEN c.holder_id END,
      acquired_at=CASE WHEN s.credit_minor>s.spent THEN c.acquired_at END,
      cycle_order_id=CASE WHEN s.credit_minor>s.spent THEN c.cycle_order_id END,
      cycle_account_id=CASE WHEN s.credit_minor>s.spent THEN c.cycle_account_id END,
      cycle_acquired_at=CASE WHEN s.credit_minor>s.spent THEN c.cycle_acquired_at END,
      last_kind='gift_spend', transaction_reference=$3, group_code=NULL, beneficiary_id=$4
    FROM spending s WHERE c.serial=s.serial
    RETURNING s.spent, s.available_quantity-c.available_quantity AS used
  ) SELECT COALESCE(sum(spent),0)::int AS spent, sum(used)::text AS quantity FROM moved`,
  [lot.id, spent, reference, beneficiaryId, lot.unit_value_minor]);
  assertCount(row.spent, spent);
  return row.quantity;
}

export async function recordReservation(client, lot, reference) {
  if (!lot.serialized) return;
  const moved = await client.query(`UPDATE arhc_coin_serials SET location='redemption', holding_id=NULL,
    reserved_lot_id=$1, last_kind='redemption_requested', transaction_reference=$2, group_code=NULL
    WHERE serial IN (SELECT serial FROM arhc_coin_serials WHERE holding_id=$1 ORDER BY serial LIMIT $3)`,
  [lot.id, reference, lot.quantity]);
  assertCount(moved.rowCount, lot.quantity);
}

export async function recordSettlement(client, lot, reference, restoredHoldingId = null) {
  if (!lot.serialized) return;
  const moved = await client.query(`UPDATE arhc_coin_serials SET
    location=CASE WHEN $3::uuid IS NULL THEN 'treasury' ELSE 'wallet' END,
    holding_id=$3, reserved_lot_id=NULL,
    available_quantity=CASE WHEN $3 IS NULL THEN 0 ELSE 1 END,
    holder_id=CASE WHEN $3 IS NOT NULL THEN holder_id END,
    acquired_at=CASE WHEN $3 IS NOT NULL THEN acquired_at END,
    cycle_order_id=CASE WHEN $3 IS NOT NULL THEN cycle_order_id END,
    cycle_account_id=CASE WHEN $3 IS NOT NULL THEN cycle_account_id END,
    cycle_acquired_at=CASE WHEN $3 IS NOT NULL THEN cycle_acquired_at END,
    last_kind=CASE WHEN $3 IS NULL THEN 'redemption_paid' ELSE 'redemption_rejected' END,
    transaction_reference=$1 WHERE location='redemption' AND transaction_reference=$1 AND reserved_lot_id=$2`,
  [reference, lot.id, restoredHoldingId]);
  assertCount(moved.rowCount, lot.quantity);
}

const REPORT_PAGE_SIZE = 100;

function reportCursor(value, allowZero = false) {
  const text = String(value);
  if (!/^(0|[1-9]\d{0,18})$/.test(text) || BigInt(text) > 9223372036854775807n || (!allowZero && text === '0')) {
    throw new RangeError('Enter a valid coin or movement number.');
  }
  return text;
}

function reportPage(rows, cursor) {
  const entries = rows.slice(0, REPORT_PAGE_SIZE);
  return { entries, next: rows.length > REPORT_PAGE_SIZE ? entries.at(-1)[cursor] : null };
}

export async function coinTrackingSummary(db) {
  const { rows } = await db.query(`WITH registered AS (
    SELECT coin, count(*) AS registered, count(*) FILTER (WHERE location='wallet') AS in_wallets,
      sum(available_quantity) FILTER (WHERE location='wallet') AS wallet_quantity,
      count(*) FILTER (WHERE location='redemption') AS in_redemption,
      count(*) FILTER (WHERE location='treasury') AS available_for_reissue,
      count(*) FILTER (WHERE source_order_id IS NULL) AS source_unknown
    FROM arhc_coin_serials GROUP BY coin
  ), legacy AS (
    SELECT coin, sum(quantity) AS untracked_in_wallets FROM arhc_coin_holdings WHERE NOT serialized GROUP BY coin
  ), legacy_reservations AS (
    SELECT sum((lot->>'quantity')::numeric) AS untracked_in_redemption FROM arhc_coin_redemptions
    CROSS JOIN LATERAL jsonb_array_elements(lots) AS lot
    WHERE status='pending_review' AND NOT COALESCE((lot->>'serialized')::boolean,FALSE)
  ) SELECT t.coin, COALESCE(r.registered,0) AS registered, COALESCE(r.in_wallets,0) AS in_wallets,
    COALESCE(r.in_redemption,0) AS in_redemption, COALESCE(r.available_for_reissue,0) AS available_for_reissue,
    COALESCE(r.source_unknown,0) AS source_unknown, COALESCE(r.wallet_quantity,0) AS wallet_quantity, t.quantity AS treasury_quantity,
    t.serialized_quantity-COALESCE(r.available_for_reissue,0) AS partially_returned_quantity,
    t.quantity-t.serialized_quantity AS untracked_treasury_quantity,
    COALESCE(l.untracked_in_wallets,0) AS untracked_in_wallets,
    CASE WHEN t.coin='lion_crown' THEN COALESCE(lr.untracked_in_redemption,0) ELSE 0 END AS untracked_in_redemption
    FROM arhc_coin_treasury t LEFT JOIN registered r USING (coin) LEFT JOIN legacy l USING (coin)
    CROSS JOIN legacy_reservations lr ORDER BY t.coin`);
  return rows;
}

const LOCATION_COLUMNS = `c.serial, c.coin, c.source_order_id, o.capture_id AS source_capture_id, c.registered_at,
  c.location, c.holder_id, c.acquired_at, c.cycle_order_id, c.cycle_account_id, c.cycle_acquired_at,
  h.bucket, c.available_quantity,
  CASE WHEN c.location='redemption' THEN 0 ELSE 1-c.available_quantity END AS treasury_quantity,
  c.credit_minor, c.last_kind, c.transaction_reference`;
const LOCATION_JOINS = `FROM arhc_coin_serials c
  LEFT JOIN arhc_coin_holdings h ON h.id=c.holding_id LEFT JOIN arhc_coin_orders o ON o.order_id=c.source_order_id`;

export async function listCoinDisbursements(db, after = null) {
  const { rows } = await db.query(`SELECT order_id, capture_id, coin, account_id, quantity, paid_at
    FROM arhc_coin_orders WHERE paid_at IS NOT NULL
      AND ($1::text IS NULL OR (paid_at,order_id) < (SELECT paid_at,order_id FROM arhc_coin_orders WHERE order_id=$1))
    ORDER BY paid_at DESC, order_id DESC LIMIT $2`, [after, REPORT_PAGE_SIZE+1]);
  return reportPage(rows, 'order_id');
}

export async function coinLocation(db, location, after = '0') {
  const cursor = reportCursor(after, true);
  if (location !== 'treasury' && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(location || '')) {
    throw new Error('Enter an account UUID or treasury.');
  }
  const filter = location === 'treasury' ? "c.location='treasury'" : 'c.holder_id=$3::uuid';
  const params = [cursor, REPORT_PAGE_SIZE+1];
  if (location !== 'treasury') params.push(location);
  const { rows } = await db.query(`SELECT ${LOCATION_COLUMNS} ${LOCATION_JOINS}
    WHERE ${filter} AND c.serial>$1::bigint ORDER BY c.serial LIMIT $2`, params);
  return reportPage(rows, 'serial');
}

export async function locateCoin(db, serial) {
  const number = reportCursor(serial);
  const { rows: [coin] } = await db.query(`SELECT ${LOCATION_COLUMNS} ${LOCATION_JOINS} WHERE c.serial=$1`, [number]);
  return coin ?? null;
}

// The caller owns this dedicated connection and closes it when the watch ends.
export async function watchCoinLocation(client, serial, onLocation, { signal } = {}) {
  const number = reportCursor(serial);
  let schema, wake, failure;
  let pending = true;
  let lastSnapshot;
  const notify = ({ channel, payload }) => {
    if (channel !== LOCATION_CHANNEL || payload !== schema) return;
    pending = true;
    wake?.();
  };
  const onError = error => { failure ??= error; wake?.(); };
  const onEnd = () => onError(new Error('Coin locator lost its database connection.'));
  const onAbort = () => wake?.();
  client.on('notification', notify);
  client.on('error', onError);
  client.on('end', onEnd);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) return;
    const { rows } = await client.query('SELECT current_schema() AS schema');
    schema = rows[0].schema;
    // Subscribe before taking the first snapshot so a concurrent commit is visible.
    await client.query(`LISTEN ${LOCATION_CHANNEL}`);
    while (!signal?.aborted) {
      if (failure) throw failure;
      if (!pending) {
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
        continue;
      }
      pending = false;
      const coin = await locateCoin(client, number);
      if (failure) throw failure;
      if (signal?.aborted) return;
      const snapshot = JSON.stringify(coin);
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot;
        await onLocation({ serial: number, coin });
      }
    }
  } finally {
    client.off('notification', notify);
    client.off('error', onError);
    client.off('end', onEnd);
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function traceCoin(db, serial, after = '0') {
  const number = reportCursor(serial);
  const cursor = reportCursor(after, true);
  const coin = await locateCoin(db, number);
  if (!coin) throw new Error('Coin number was not found.');
  const { rows } = await db.query(`SELECT * FROM arhc_coin_movements WHERE serial=$1 AND id>$2::bigint ORDER BY id LIMIT $3`,
    [number, cursor, REPORT_PAGE_SIZE+1]);
  return { coin, movements: reportPage(rows, 'id') };
}

export async function traceCoinFlow(db, reference, after = '0', byGroup = false) {
  if (!reference?.trim()) throw new Error('Enter a transaction reference or group code.');
  const cursor = reportCursor(after, true);
  let group = null;
  if (byGroup) {
    const { rows } = await db.query('SELECT * FROM arhc_coin_disbursement_groups WHERE code=$1', [reference.toUpperCase()]);
    [group] = rows;
    if (!group) throw new Error('Disbursement group was not found.');
  }
  const { rows: [order] } = await db.query(`SELECT order_id, capture_id, coin, account_id, quantity, paid_at
    FROM arhc_coin_orders WHERE order_id=$1 OR capture_id=$1 ORDER BY (order_id=$1) DESC LIMIT 1`,
  [group?.order_id ?? reference]);
  const filter = byGroup ? 'm.group_code=$1' : 'm.transaction_reference=$1';
  const { rows } = await db.query(`SELECT m.*, c.coin, c.source_order_id, c.location AS current_location,
    c.holder_id AS current_holder_id FROM arhc_coin_movements m JOIN arhc_coin_serials c USING (serial)
    WHERE ${filter} AND m.id>$2::bigint ORDER BY m.id LIMIT $3`,
  [group?.code ?? order?.order_id ?? reference, cursor, REPORT_PAGE_SIZE+1]);
  return { order: order ?? null, group, movements: reportPage(rows, 'id') };
}
