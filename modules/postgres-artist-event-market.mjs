import { randomUUID } from 'node:crypto';
import { AccountError } from './account-security.mjs';

export const ARTIST_EVENT_TYPES = [
  'coin.event.created','coin.event.rule.created','coin.event.split.released',
  'coin.event.primary.completed','coin.event.resale.completed','coin.event.access.claimed'
];

export const ARTIST_EVENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS arhc_event_issues (
  id UUID PRIMARY KEY,
  artist_id UUID NOT NULL REFERENCES arhc_accounts(id),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 1000),
  access_details TEXT NOT NULL CHECK(length(access_details) BETWEEN 1 AND 1500),
  starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL CHECK(ends_at>starts_at),
  price_bird INTEGER NOT NULL CHECK(price_bird BETWEEN 1 AND 10000),
  capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10000),
  split_reserve INTEGER NOT NULL CHECK(split_reserve BETWEEN 0 AND capacity),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS arhc_event_start_idx ON arhc_event_issues(starts_at,id);
CREATE INDEX IF NOT EXISTS arhc_event_artist_idx ON arhc_event_issues(artist_id,starts_at,id);
CREATE TABLE IF NOT EXISTS arhc_event_units (
  serial BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  issue_id UUID NOT NULL REFERENCES arhc_event_issues(id),
  holder_id UUID NOT NULL REFERENCES arhc_accounts(id),
  holder_since TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  state TEXT NOT NULL CHECK(state IN ('primary','reserved','held','claimed')),
  listing_id UUID UNIQUE,
  CHECK(listing_id IS NULL OR state='held')
);
CREATE INDEX IF NOT EXISTS arhc_event_unit_issue_state_idx ON arhc_event_units(issue_id,state,serial);
CREATE INDEX IF NOT EXISTS arhc_event_unit_holder_idx ON arhc_event_units(holder_id,holder_since DESC,serial);
CREATE TABLE IF NOT EXISTS arhc_event_split_rules (
  source_id UUID PRIMARY KEY REFERENCES arhc_event_issues(id),
  target_id UUID NOT NULL REFERENCES arhc_event_issues(id) CHECK(source_id<>target_id),
  gift_goal_id UUID NOT NULL REFERENCES arhc_coin_gift_goals(id),
  minimum_minor BIGINT NOT NULL CHECK(minimum_minor>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS arhc_event_splits (
  id UUID PRIMARY KEY,
  source_serial BIGINT NOT NULL UNIQUE REFERENCES arhc_event_units(serial),
  bonus_serial BIGINT NOT NULL UNIQUE REFERENCES arhc_event_units(serial) CHECK(source_serial<>bonus_serial),
  gift_goal_id UUID NOT NULL REFERENCES arhc_coin_gift_goals(id),
  fan_id UUID NOT NULL REFERENCES arhc_accounts(id),
  contribution_ids UUID[] NOT NULL CHECK(cardinality(contribution_ids)>0),
  contribution_minor BIGINT NOT NULL CHECK(contribution_minor>0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(gift_goal_id,fan_id)
);
CREATE INDEX IF NOT EXISTS arhc_event_contribution_lookup_idx ON arhc_coin_gift_contributions(goal_id,fan_id,created_at);
CREATE TABLE IF NOT EXISTS arhc_event_unit_moves (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  serial BIGINT NOT NULL REFERENCES arhc_event_units(serial),
  reference_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('issued','primary','resale','split','claimed')),
  from_holder_id UUID REFERENCES arhc_accounts(id),
  to_holder_id UUID NOT NULL REFERENCES arhc_accounts(id),
  paid_bird INTEGER,
  paid_credit_minor BIGINT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind IN ('primary','resale'))=(paid_bird IS NOT NULL AND paid_credit_minor IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS arhc_event_moves_serial_idx ON arhc_event_unit_moves(serial,id);
CREATE INDEX IF NOT EXISTS arhc_event_moves_reference_idx ON arhc_event_unit_moves(reference_id,id);
`;

const coinsLive = `a.status='good_standing' AND a.membership_tier='paid' AND a.paid_until>statement_timestamp()`;
const eventColumns = 'e.id,e.title,e.description,e.starts_at,e.ends_at,e.price_bird,e.capacity';
const issueCounts = `count(*) FILTER (WHERE units.state='primary')::int AS primary_left,
  count(*) FILTER (WHERE units.state='reserved')::int AS reserved_left,
  count(*) FILTER (WHERE units.state IN ('held','claimed'))::int AS distributed,
  count(*) FILTER (WHERE units.state='claimed')::int AS claimed`;

const qualification = (unit='u')=>`JOIN arhc_event_split_rules r ON r.source_id=${unit}.issue_id
  JOIN arhc_event_issues t ON t.id=r.target_id
  JOIN arhc_coin_gift_goals g ON g.id=r.gift_goal_id
  JOIN LATERAL (
    SELECT SUM(c.value_minor) AS total,array_agg(c.id ORDER BY c.created_at,c.id) AS ids
    FROM arhc_coin_gift_contributions c
    WHERE c.goal_id=g.id AND c.fan_id=${unit}.holder_id AND c.created_at>=GREATEST(${unit}.holder_since,r.created_at)
  ) receipt ON receipt.total>=r.minimum_minor
  WHERE ${unit}.state IN ('held','claimed') AND g.status IN ('funded','fulfilled') AND t.starts_at>statement_timestamp()
  AND NOT EXISTS (SELECT 1 FROM arhc_event_splits s WHERE s.source_serial=${unit}.serial
    OR (s.gift_goal_id=r.gift_goal_id AND s.fan_id=${unit}.holder_id))`;

const splitTerms = `r.gift_goal_id,r.minimum_minor,g.reward_name AS gift_name,t.title AS split_event
  ,t.starts_at AS split_starts_at`;
const splitTermsJoins = `LEFT JOIN arhc_event_split_rules r ON r.source_id=e.id
  LEFT JOIN arhc_coin_gift_goals g ON g.id=r.gift_goal_id
  LEFT JOIN arhc_event_issues t ON t.id=r.target_id`;

function invalid(code, message, status=400) { return new AccountError(status,code,message); }

function id(value) {
  if (typeof value!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw invalid('INVALID_EVENT_REFERENCE','Choose a valid event, listing, or gift.');
  }
  return value.toLowerCase();
}

function serial(value) {
  if (typeof value!=='string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value)>9223372036854775807n) {
    throw invalid('INVALID_EVENT_SERIAL','Choose a valid event coin.');
  }
  return value;
}

function whole(value, max, label, min=1) {
  if (!Number.isInteger(value) || value<min || value>max) throw invalid('INVALID_EVENT_AMOUNT',`Enter a whole ${label} from ${min} to ${max}.`);
  return value;
}

function details(value, label, max) {
  const text=typeof value==='string'?value.trim():'';
  if (!text || text.length>max) throw invalid('INVALID_EVENT_TEXT',`Enter ${label} up to ${max} characters.`);
  return text;
}

function requireRole(rows,accountId,role) {
  if (rows.find(row=>row.id===accountId)?.role!==role) {
    throw invalid('EVENT_ROLE_REQUIRED',`Sign in with a paid ${role} account for this action.`,403);
  }
}

export function createArtistEventMarket({pool,tx,locks,once,audit,moveGiftCoins}) {
  async function market(account) {
    const db=await pool();
    const [events,listings,wallet,alerts,available]=await Promise.all([
      db.query(`SELECT ${eventColumns},a.display_name,${issueCounts},${splitTerms},
        (SELECT count(*)::int FROM arhc_event_units q JOIN arhc_event_unit_moves m ON m.serial=q.serial
          WHERE q.issue_id=e.id AND m.kind='resale') AS completed_resales
        FROM arhc_event_issues e JOIN arhc_accounts a ON a.id=e.artist_id
        LEFT JOIN arhc_event_units units ON units.issue_id=e.id
        ${splitTermsJoins}
        WHERE e.starts_at>statement_timestamp() AND ${coinsLive}
        GROUP BY e.id,a.id,r.source_id,g.id,t.id ORDER BY e.starts_at,e.id LIMIT 60`),
      db.query(`SELECT ${eventColumns},a.display_name,u.serial::text AS serial,u.listing_id
        FROM arhc_event_units u JOIN arhc_event_issues e ON e.id=u.issue_id JOIN arhc_accounts a ON a.id=e.artist_id
        JOIN arhc_accounts seller ON seller.id=u.holder_id
        WHERE u.listing_id IS NOT NULL AND u.holder_id<>$1 AND e.starts_at>statement_timestamp()
          AND ${coinsLive} AND seller.status='good_standing' AND seller.membership_tier='paid'
          AND seller.paid_until>statement_timestamp()
        ORDER BY e.starts_at,u.serial LIMIT 100`,[account.id]),
      db.query(`SELECT ${eventColumns},u.serial::text AS serial,u.state,u.listing_id,u.holder_since,${splitTerms},
        e.starts_at>statement_timestamp() AS sales_open,e.ends_at>statement_timestamp() AS access_open,
        CASE WHEN u.state='claimed' THEN e.access_details END AS access_details,
        b.source_serial::text AS source_serial,b.id AS split_reference,
        EXISTS(SELECT 1 FROM arhc_event_splits done WHERE done.source_serial=u.serial) AS split_released,
        EXISTS(SELECT 1 FROM arhc_event_units candidate ${qualification('candidate')}
          AND candidate.serial=u.serial AND EXISTS(SELECT 1 FROM arhc_event_units reserve
            WHERE reserve.issue_id=t.id AND reserve.state='reserved')) AS qualifies
        FROM arhc_event_units u JOIN arhc_event_issues e ON e.id=u.issue_id
        ${splitTermsJoins}
        LEFT JOIN arhc_event_splits b ON b.bonus_serial=u.serial
        WHERE u.holder_id=$1 AND u.state IN ('held','claimed') ORDER BY e.ends_at DESC,u.serial DESC LIMIT 120`,[account.id]),
      db.query(`SELECT id,type,detail,created_at FROM arhc_coin_events WHERE account_id=$1
        AND type=ANY($2::text[]) ORDER BY created_at DESC,id DESC LIMIT 25`,[account.id,ARTIST_EVENT_TYPES]),
      db.query(`SELECT COALESCE(SUM(LEAST(FLOOR(quantity),FLOOR(remaining_credit_minor/NULLIF(unit_value_minor,0)))),0)::text AS quantity
        FROM arhc_coin_holdings WHERE account_id=$1 AND bucket='gift_rewards' AND unit_value_minor>0`,[account.id])
    ]);
    const result={role:account.role,events:events.rows,listings:listings.rows,coins:wallet.rows,alerts:alerts.rows,wholeBird:available.rows[0].quantity};
    if (account.role!=='artist') return result;
    const [issues,goals,ready]=await Promise.all([
      db.query(`SELECT ${eventColumns},e.split_reserve,${issueCounts},r.target_id,r.gift_goal_id,r.minimum_minor
        FROM arhc_event_issues e LEFT JOIN arhc_event_units units ON units.issue_id=e.id
        LEFT JOIN arhc_event_split_rules r ON r.source_id=e.id
        WHERE e.artist_id=$1 GROUP BY e.id,r.source_id ORDER BY e.starts_at DESC LIMIT 100`,[account.id]),
      db.query(`SELECT id,reward_name,target_minor,status FROM arhc_coin_gift_goals
        WHERE artist_id=$1 ORDER BY created_at DESC LIMIT 100`,[account.id]),
      db.query(`SELECT u.serial::text AS serial,e.title,t.title AS target_title,f.display_name,g.reward_name,receipt.total::text AS contribution_minor
        FROM arhc_event_units u JOIN arhc_event_issues e ON e.id=u.issue_id JOIN arhc_accounts f ON f.id=u.holder_id
        ${qualification()} AND e.artist_id=$1 AND f.role='fan' AND f.status='good_standing'
        AND f.membership_tier='paid' AND f.paid_until>statement_timestamp()
        AND EXISTS(SELECT 1 FROM arhc_event_units bonus WHERE bonus.issue_id=t.id AND bonus.state='reserved')
        ORDER BY t.starts_at,u.serial LIMIT 100`,[account.id])
    ]);
    return {...result,issues:issues.rows,goals:goals.rows,eligible:ready.rows};
  }

  async function create(accountId,body) {
    const title=details(body.title,'an event title',120);
    const description=details(body.description,'an event description',1000);
    const accessDetails=details(body.accessDetails,'access instructions for holders',1500);
    const starts=new Date(typeof body.startsAt==='string'?body.startsAt:'');
    const ends=new Date(typeof body.endsAt==='string'?body.endsAt:'');
    if (!(ends>starts)) throw invalid('EVENT_DATES','Schedule a future event with an end time after it begins.');
    const price=whole(body.priceBird,10000,'Bird & Bee price');
    const capacity=whole(body.capacity,10000,'event capacity');
    const reserved=whole(body.splitReserve,capacity,'split reserve',0);
    return tx(async client=>{
      requireRole(await locks(client,[accountId]),accountId,'artist');
      return once(client,accountId,body.operationKey,'event_create',async()=>{
        if (starts<=new Date()) throw invalid('EVENT_DATES','Schedule an event that starts in the future.');
        const issueId=randomUUID();
        await client.query(`INSERT INTO arhc_event_issues(id,artist_id,title,description,access_details,starts_at,ends_at,price_bird,capacity,split_reserve)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[issueId,accountId,title,description,accessDetails,starts,ends,price,capacity,reserved]);
        await client.query(`WITH minted AS (
          INSERT INTO arhc_event_units(issue_id,holder_id,state)
          SELECT $1,$2,CASE WHEN n<=$3 THEN 'reserved' ELSE 'primary' END FROM generate_series(1,$4::int) AS n
          RETURNING serial,holder_id
        ) INSERT INTO arhc_event_unit_moves(serial,reference_id,kind,to_holder_id)
          SELECT serial,$1,'issued',holder_id FROM minted`,[issueId,accountId,reserved,capacity]);
        const result={id:issueId,title,capacity,priceBird:price,reserved};
        await audit(client,accountId,'coin.event.created',result);
        return result;
      });
    });
  }

  async function setRule(accountId,body) {
    const source=id(body.sourceId),target=id(body.targetId),goalId=id(body.goalId);
    const minimum=whole(body.minimumMinor,1000000000,'gift contribution value in cents');
    return tx(async client=>{
      requireRole(await locks(client,[accountId]),accountId,'artist');
      return once(client,accountId,body.operationKey,'event_rule',async()=>{
        const {rows}=await client.query(`SELECT * FROM arhc_event_issues WHERE id=ANY($1::uuid[]) AND artist_id=$2 FOR UPDATE`,[[source,target],accountId]);
        const first=rows.find(row=>row.id===source),next=rows.find(row=>row.id===target);
        const {rows:[goal]}=await client.query('SELECT * FROM arhc_coin_gift_goals WHERE id=$1 AND artist_id=$2',[goalId,accountId]);
        if (!first || !next || next.starts_at<=first.starts_at || next.starts_at<=new Date() || !next.split_reserve || next.price_bird!==first.price_bird) {
          throw invalid('INVALID_SPLIT_PAIR','Choose your later event with reserved split coins and the same fixed price.');
        }
        if (!goal || minimum>Number(goal.target_minor)) throw invalid('INVALID_EVENT_GIFT','Choose your gift and a threshold within its full value.');
        const written=await client.query(`INSERT INTO arhc_event_split_rules(source_id,target_id,gift_goal_id,minimum_minor)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[source,target,goalId,minimum]);
        if (!written.rowCount) throw invalid('EVENT_RULE_EXISTS','This event already has a published split rule.',409);
        const result={id:source,title:first.title,targetTitle:next.title,goalId,giftName:goal.reward_name,minimumMinor:minimum};
        await audit(client,accountId,'coin.event.rule.created',result);
        return result;
      });
    });
  }

  async function issue(db,issueId,lock=false) {
    const {rows:[event]}=await db.query(`SELECT * FROM arhc_event_issues WHERE id=$1${lock?' FOR UPDATE':''}`,[issueId]);
    if (!event) throw invalid('EVENT_NOT_FOUND','This event is unavailable.',404);
    return event;
  }

  async function buy(accountId,body) {
    const issueId=id(body.issueId);
    const listingId=body.listingId==null?null:id(body.listingId);
    const db=await pool();
    const event=await issue(db,issueId);
    const {rows:[listed]}=listingId
      ? await db.query(`SELECT holder_id FROM arhc_event_units WHERE listing_id=$1 AND issue_id=$2`,[listingId,issueId])
      : {rows:[]};
    const sellerId=listed?.holder_id || event.artist_id;
    if (sellerId===accountId) throw invalid('EVENT_SELF_TRADE','You already own this coin.');
    return tx(async client=>{
      const participants=await locks(client,[accountId,sellerId,event.artist_id]);
      requireRole(participants,accountId,'fan');
      return once(client,accountId,body.operationKey,'event_buy',async()=>{
        const locked=await issue(client,issueId,true);
        if (locked.starts_at<=new Date()) throw invalid('EVENT_SALES_CLOSED','Trading closes when the event begins.',409);
        if (listingId && !listed) throw invalid('EVENT_COIN_UNAVAILABLE','This listing is no longer available.',409);
        if (listingId) requireRole(participants,sellerId,'fan');
        const {rows:[unit]}=listingId
          ? await client.query(`SELECT u.* FROM arhc_event_units u JOIN arhc_event_splits s ON s.bonus_serial=u.serial
            WHERE u.issue_id=$1 AND u.listing_id=$2 AND u.holder_id=$3 AND u.state='held' FOR UPDATE OF u`,[issueId,listingId,sellerId])
          : await client.query(`SELECT * FROM arhc_event_units WHERE issue_id=$1 AND state='primary' ORDER BY serial LIMIT 1 FOR UPDATE`,[issueId]);
        if (!unit) throw invalid('EVENT_COIN_UNAVAILABLE',listingId?'This listing is no longer available.':'The first release has sold out.',409);
        const reference=randomUUID();
        const creditMinor=await moveGiftCoins(client,accountId,sellerId,locked.price_bird,reference);
        await client.query(`UPDATE arhc_event_units SET state='held',holder_id=$2,holder_since=clock_timestamp(),listing_id=NULL WHERE serial=$1`,
          [unit.serial,accountId]);
        const kind=listingId?'resale':'primary';
        await client.query(`INSERT INTO arhc_event_unit_moves(serial,reference_id,kind,from_holder_id,to_holder_id,paid_bird,paid_credit_minor)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,[unit.serial,reference,kind,sellerId,accountId,locked.price_bird,creditMinor]);
        const result={id:reference,serial:unit.serial,issueId,title:locked.title,birdCoins:locked.price_bird,creditMinor,kind};
        const type=listingId?'coin.event.resale.completed':'coin.event.primary.completed';
        await audit(client,accountId,type,{...result,direction:'buy'},true);
        await audit(client,sellerId,type,{...result,direction:'sell'},true);
        return result;
      });
    });
  }

  async function split(accountId,body) {
    const sourceSerial=serial(body.serial);
    const db=await pool();
    const {rows:[source]}=await db.query(`SELECT u.holder_id,e.artist_id FROM arhc_event_units u
      JOIN arhc_event_issues e ON e.id=u.issue_id WHERE u.serial=$1`,[sourceSerial]);
    if (source?.artist_id!==accountId) throw invalid('EVENT_NOT_FOUND','Choose a coin from your event.',404);
    return tx(async client=>{
      const participants=await locks(client,[accountId,source.holder_id]);
      requireRole(participants,accountId,'artist');
      return once(client,accountId,body.operationKey,'event_split',async()=>{
        requireRole(participants,source.holder_id,'fan');
        const {rows:[valid]}=await client.query(`SELECT u.issue_id,t.id AS target_id,t.title,g.id AS goal_id,
          receipt.total,receipt.ids FROM arhc_event_units u ${qualification()}
          AND u.serial=$1 AND u.holder_id=$2 FOR UPDATE OF u,t`,[sourceSerial,source.holder_id]);
        if (!valid) throw invalid('EVENT_SPLIT_INELIGIBLE','This holder has no unused qualifying gift purchase for the split.',409);
        const {rows:[bonus]}=await client.query(`SELECT serial FROM arhc_event_units WHERE issue_id=$1 AND state='reserved'
          ORDER BY serial LIMIT 1 FOR UPDATE`,[valid.target_id]);
        if (!bonus) throw invalid('EVENT_SPLIT_FULL','The later event has no split entries left.',409);
        const reference=randomUUID();
        await client.query(`INSERT INTO arhc_event_splits(id,source_serial,bonus_serial,gift_goal_id,fan_id,contribution_ids,contribution_minor)
          VALUES($1,$2,$3,$4,$5,$6::uuid[],$7)`,[reference,sourceSerial,bonus.serial,valid.goal_id,source.holder_id,valid.ids,valid.total]);
        await client.query(`UPDATE arhc_event_units SET state='held',holder_id=$2,holder_since=clock_timestamp() WHERE serial=$1`,[bonus.serial,source.holder_id]);
        await client.query(`INSERT INTO arhc_event_unit_moves(serial,reference_id,kind,from_holder_id,to_holder_id)
          VALUES($1,$2,'split',$3,$4)`,[bonus.serial,reference,accountId,source.holder_id]);
        const result={id:reference,title:valid.title,serial:bonus.serial,sourceSerial,issueId:valid.target_id,goalId:valid.goal_id};
        await audit(client,accountId,'coin.event.split.released',result);
        await audit(client,source.holder_id,'coin.event.split.released',result);
        return result;
      });
    });
  }

  async function manageUnit(accountId,body,action) {
    const unitSerial=serial(body.serial);
    return tx(async client=>{
      requireRole(await locks(client,[accountId]),accountId,'fan');
      return once(client,accountId,body.operationKey,`event_${action}`,async()=>{
        const {rows:[unit]}=await client.query(`SELECT u.*,e.title,e.starts_at,e.ends_at,e.access_details,
          EXISTS(SELECT 1 FROM arhc_event_splits WHERE bonus_serial=u.serial) AS resale_allowed FROM arhc_event_units u
          JOIN arhc_event_issues e ON e.id=u.issue_id WHERE u.serial=$1 AND u.holder_id=$2 FOR UPDATE OF u`,[unitSerial,accountId]);
        if (!unit || !['held','claimed'].includes(unit.state)) throw invalid('EVENT_NOT_FOUND','This coin is unavailable in your wallet.',404);
        const result={serial:unitSerial,issueId:unit.issue_id,title:unit.title};
        if (action==='claim') {
          if (unit.listing_id) throw invalid('EVENT_COIN_LISTED','Remove the listing before claiming access.',409);
          if (unit.state==='claimed') return {...result,accessDetails:unit.access_details};
          if (unit.ends_at<=new Date()) throw invalid('EVENT_ENDED','This event has ended.',409);
          const reference=randomUUID();
          await client.query(`UPDATE arhc_event_units SET state='claimed' WHERE serial=$1`,[unitSerial]);
          await client.query(`INSERT INTO arhc_event_unit_moves(serial,reference_id,kind,from_holder_id,to_holder_id)
            VALUES($1,$2,'claimed',$3,$3)`,[unitSerial,reference,accountId]);
          await audit(client,accountId,'coin.event.access.claimed',result);
          return {...result,id:reference,accessDetails:unit.access_details};
        }
        if (unit.state!=='held') throw invalid('EVENT_ACCESS_CLAIMED','This coin has already been used for access.',409);
        if (action==='list' && !unit.resale_allowed) {
          throw invalid('EVENT_RESALE_NOT_RELEASED','Only coins released through a gift-qualified split can be listed.',409);
        }
        if (action==='list' && unit.starts_at<=new Date()) throw invalid('EVENT_SALES_CLOSED','Trading closes when the event begins.',409);
        const listingId=action==='list'?(unit.listing_id || randomUUID()):null;
        await client.query('UPDATE arhc_event_units SET listing_id=$2 WHERE serial=$1',[unitSerial,listingId]);
        return {...result,listingId};
      });
    });
  }

  async function locate(input) {
    const number=serial(input);
    const db=await pool();
    const {rows:[row]}=await db.query(`SELECT u.serial::text,u.state,u.holder_id,u.holder_since,u.issue_id,
      e.title,e.artist_id,s.source_serial::text,s.id AS split_reference,s.gift_goal_id,s.contribution_ids,
      history.movements
      FROM arhc_event_units u JOIN arhc_event_issues e ON e.id=u.issue_id
      LEFT JOIN arhc_event_splits s ON s.bonus_serial=u.serial
      CROSS JOIN LATERAL (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) AS movements
        FROM (SELECT id,reference_id,kind,from_holder_id,to_holder_id,paid_bird,paid_credit_minor,occurred_at
          FROM arhc_event_unit_moves WHERE serial=u.serial ORDER BY id DESC LIMIT 100) m) history
      WHERE u.serial=$1`,[number]);
    if (!row) return null;
    const {movements,...coin}=row;
    return {coin,movements};
  }

  async function reconcile() {
    const {rows:[result]}=await (await pool()).query(`WITH split_counts AS (
      SELECT u.issue_id,count(*)::int AS released FROM arhc_event_splits s JOIN arhc_event_units u ON u.serial=s.bonus_serial
      GROUP BY u.issue_id
    ), event_counts AS (
      SELECT e.id,e.capacity,e.split_reserve,count(u.serial)::int AS registered,
        count(u.serial) FILTER (WHERE u.state='reserved')::int AS reserved,COALESCE(s.released,0) AS released
      FROM arhc_event_issues e LEFT JOIN arhc_event_units u ON u.issue_id=e.id LEFT JOIN split_counts s ON s.issue_id=e.id
      GROUP BY e.id,s.released
    ), drift AS (
      SELECT 'event_capacity' AS area,'artist_event' AS coin,id::text AS reference,
        jsonb_build_object('capacity',capacity,'registered',registered,'splitReserve',split_reserve,'reserved',reserved,'released',released) AS detail
        FROM event_counts WHERE capacity<>registered OR split_reserve<>reserved+released
      UNION ALL
      SELECT 'event_custody','artist_event','E'||u.serial,
        jsonb_build_object('holder',u.holder_id,'lastHolder',m.to_holder_id,'state',u.state,'lastMovement',m.kind)
      FROM arhc_event_units u LEFT JOIN LATERAL (SELECT to_holder_id,kind
        FROM arhc_event_unit_moves WHERE serial=u.serial ORDER BY id DESC LIMIT 1) m ON true
      WHERE u.holder_id IS DISTINCT FROM m.to_holder_id OR
        (u.state IN ('primary','reserved') AND m.kind IS DISTINCT FROM 'issued') OR
        (u.state='held' AND m.kind NOT IN ('primary','resale','split')) OR
        (u.state='claimed' AND m.kind IS DISTINCT FROM 'claimed')
    )
    SELECT (SELECT count(*)::text FROM arhc_event_units) AS "registeredEventSerials",
      (SELECT count(*)::text FROM drift) AS "issueCount",
      COALESCE((SELECT jsonb_agg(to_jsonb(sample) ORDER BY area,reference)
        FROM (SELECT * FROM drift ORDER BY area,reference LIMIT 100) sample),'[]'::jsonb) AS issues`);
    return result;
  }

  return {market,create,setRule,buy,split,list:(id,body)=>manageUnit(id,body,'list'),
    unlist:(id,body)=>manageUnit(id,body,'unlist'),claim:(id,body)=>manageUnit(id,body,'claim'),locate,reconcile};
}
