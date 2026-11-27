import { randomUUID } from "node:crypto";
import { AccountError } from "./account-security.mjs";
import { quoteGiftContribution } from "./coin-rules.mjs";
import {
  COIN_TRACKING_SCHEMA, recordDisbursement, recordTrade, recordGiftSpend,
  recordReservation, recordSettlement, locateCoin, recordEventPayment
} from "./postgres-coin-tracking.mjs";
import { reconcileCoinStorage } from "./postgres-coin-reconciliation.mjs";
import { ARTIST_EVENT_SCHEMA, ARTIST_EVENT_TYPES, createArtistEventMarket } from "./postgres-artist-event-market.mjs";

export const COIN_EVENTS = ["coin.purchase.created","coin.purchase.verified","coin.artist.offer.created","coin.artist.trade.completed","coin.artist.benefit.fulfilled","coin.gift.goal.created","coin.gift.contribution.created","coin.gift.funded","coin.gift.purchased","coin.gift.fulfilled","coin.redemption.requested","coin.redemption.completed","coin.redemption.rejected",...ARTIST_EVENT_TYPES];
export const COIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS arhc_coin_operators (
  account_id UUID PRIMARY KEY REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_coin_prices (coin TEXT PRIMARY KEY CHECK(coin IN ('lion_crown','bird_bee')), price_minor INTEGER CHECK(price_minor > 0), currency TEXT NOT NULL DEFAULT 'USD', CHECK(coin <> 'lion_crown' OR price_minor % 2 = 0));
INSERT INTO arhc_coin_prices(coin) VALUES ('lion_crown'),('bird_bee') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS arhc_coin_treasury (coin TEXT PRIMARY KEY, quantity NUMERIC(40,18) NOT NULL DEFAULT 0 CHECK(quantity >= 0));
INSERT INTO arhc_coin_treasury(coin) VALUES ('lion_crown'),('bird_bee') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS arhc_coin_holdings (
 id UUID PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id),
 coin TEXT NOT NULL CHECK(coin IN ('lion_crown','bird_bee')),
 bucket TEXT NOT NULL CHECK(bucket IN ('fan_spend','artist_inventory','artist_liquidation','gift_rewards')),
 quantity NUMERIC(40,18) NOT NULL CHECK(quantity > 0), unit_value_minor INTEGER NOT NULL CHECK(unit_value_minor >= 0),
 issuer_artist_id UUID REFERENCES arhc_accounts(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE arhc_coin_holdings ADD COLUMN IF NOT EXISTS remaining_credit_minor BIGINT;
CREATE INDEX IF NOT EXISTS arhc_coin_holdings_owner_idx ON arhc_coin_holdings(account_id,bucket);
CREATE TABLE IF NOT EXISTS arhc_coin_orders (
 order_id TEXT PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id), coin TEXT NOT NULL,
 quantity INTEGER NOT NULL, unit_price_minor INTEGER NOT NULL, amount_minor BIGINT NOT NULL, currency TEXT NOT NULL,
 capture_id TEXT UNIQUE, paid_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_coin_offers (
 id UUID PRIMARY KEY, artist_id UUID NOT NULL REFERENCES arhc_accounts(id), title TEXT NOT NULL,
 lion_quantity INTEGER NOT NULL CHECK(lion_quantity > 0), bird_quantity INTEGER NOT NULL CHECK(bird_quantity > 0),
 active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE arhc_coin_offers ADD COLUMN IF NOT EXISTS benefit_type TEXT NOT NULL DEFAULT 'content';
ALTER TABLE arhc_coin_offers ADD COLUMN IF NOT EXISTS benefit_description TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS arhc_coin_reward_catalog (
 id UUID PRIMARY KEY, name TEXT NOT NULL, price_minor INTEGER NOT NULL CHECK(price_minor > 0),
 active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE arhc_coin_reward_catalog ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'other';
CREATE TABLE IF NOT EXISTS arhc_coin_gifts (
 id UUID PRIMARY KEY, fan_id UUID REFERENCES arhc_accounts(id), artist_id UUID NOT NULL REFERENCES arhc_accounts(id),
 reward_id UUID NOT NULL REFERENCES arhc_coin_reward_catalog(id), reward_name TEXT NOT NULL,
 value_minor INTEGER NOT NULL, bird_quantity NUMERIC(40,18) NOT NULL, status TEXT NOT NULL DEFAULT 'pending_fulfillment',
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE arhc_coin_gifts ADD COLUMN IF NOT EXISTS fulfillment_reference TEXT;
CREATE TABLE IF NOT EXISTS arhc_coin_redemptions (
 id UUID PRIMARY KEY, artist_id UUID NOT NULL REFERENCES arhc_accounts(id), lion_quantity BIGINT NOT NULL,
 original_value_minor BIGINT NOT NULL, cash_value_minor BIGINT NOT NULL, lots JSONB NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('pending_review','paid','rejected')),
 payout_reference TEXT, terms_version TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_coin_events (
 id UUID PRIMARY KEY, account_id UUID NOT NULL REFERENCES arhc_accounts(id), type TEXT NOT NULL,
 detail JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS arhc_coin_wallet_history_idx ON arhc_coin_events(account_id,created_at DESC,id DESC)
  WHERE detail ? 'walletSnapshot';
CREATE INDEX IF NOT EXISTS arhc_coin_member_purchases_idx ON arhc_coin_orders(account_id,paid_at DESC,order_id DESC)
  WHERE paid_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS arhc_coin_operations (
 account_id UUID NOT NULL REFERENCES arhc_accounts(id), operation_key UUID NOT NULL, kind TEXT NOT NULL,
 result JSONB NOT NULL, PRIMARY KEY(account_id,operation_key)
);
CREATE TABLE IF NOT EXISTS arhc_coin_trade_receipts (
 id UUID PRIMARY KEY, fan_id UUID NOT NULL REFERENCES arhc_accounts(id), artist_id UUID NOT NULL REFERENCES arhc_accounts(id),
 offer_id UUID NOT NULL REFERENCES arhc_coin_offers(id), title TEXT NOT NULL, benefit_type TEXT NOT NULL,
 benefit_description TEXT NOT NULL, original_lion_value_minor BIGINT NOT NULL, bird_credit_minor BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending_fulfillment', fulfillment_reference TEXT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS arhc_coin_gift_goals (
 id UUID PRIMARY KEY, artist_id UUID NOT NULL REFERENCES arhc_accounts(id), reward_id UUID NOT NULL REFERENCES arhc_coin_reward_catalog(id),
 reward_name TEXT NOT NULL, target_minor BIGINT NOT NULL CHECK(target_minor>0), funded_minor BIGINT NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'funding', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CHECK(funded_minor>=0 AND funded_minor<=target_minor)
);
ALTER TABLE arhc_coin_gifts ADD COLUMN IF NOT EXISTS goal_id UUID UNIQUE REFERENCES arhc_coin_gift_goals(id);
CREATE TABLE IF NOT EXISTS arhc_coin_gift_contributions (
 id UUID PRIMARY KEY, goal_id UUID NOT NULL REFERENCES arhc_coin_gift_goals(id), fan_id UUID NOT NULL REFERENCES arhc_accounts(id),
 value_minor BIGINT NOT NULL CHECK(value_minor>0), bird_quantity NUMERIC(40,18) NOT NULL CHECK(bird_quantity>0),
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

function positive(value, name="quantity", maximum=1000000) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new AccountError(400,"INVALID_COIN_AMOUNT",`Enter a valid whole ${name}.`);
  return value;
}
function uuid(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new AccountError(400,"INVALID_REFERENCE","Choose a valid item.");
  return value;
}
function active(row) { return row && row.status === "good_standing" && row.membership_tier === "paid" && new Date(row.paid_until) > new Date(); }

export function createPostgresCoins({ getPool }) {
  let ready;
  async function pool() {
    const db=await getPool();
    if(!db)throw new AccountError(503,"COIN_DATABASE_UNAVAILABLE","The coin service is temporarily unavailable.");
    if(!ready)ready=(async()=>{
      const client=await db.connect();
      try{await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock(608413903)");await client.query(COIN_SCHEMA);await client.query(COIN_TRACKING_SCHEMA);await client.query(ARTIST_EVENT_SCHEMA);await client.query("COMMIT");}
      catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
    })().catch(error=>{ready=null;throw error;});
    await ready;return db;
  }
  async function tx(fn) {
    const client=await (await pool()).connect();
    try{await client.query("BEGIN");const result=await fn(client);await client.query("COMMIT");return result;}
    catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
  }
  async function audit(client,accountId,type,detail,recordBalance=false) {
    if (recordBalance) {
      const { rows: [walletSnapshot] }=await client.query(`SELECT
        COALESCE(SUM(quantity*unit_value_minor) FILTER (WHERE bucket='fan_spend'),0)::text AS "tradeBasisMinor",
        COALESCE(SUM(remaining_credit_minor) FILTER (WHERE bucket='gift_rewards'),0)::text AS "giftCreditMinor",
        (COALESCE(SUM(quantity*unit_value_minor) FILTER (WHERE bucket='artist_liquidation'),0)/2)::text AS "redemptionValueMinor"
        FROM arhc_coin_holdings WHERE account_id=$1`,[accountId]);
      detail={...detail,walletSnapshot};
    }
    await client.query("INSERT INTO arhc_coin_events(id,account_id,type,detail,created_at) VALUES($1,$2,$3,$4,clock_timestamp())",[randomUUID(),accountId,type,JSON.stringify(detail)]);
  }
  async function locks(client,ids) {
    const unique=[...new Set(ids)].sort();
    const {rows}=await client.query("SELECT * FROM arhc_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",[unique]);
    if(rows.length!==unique.length || rows.some(row=>!active(row)))throw new AccountError(403,"ACTIVE_MEMBERSHIP_REQUIRED","All participants must have active paid membership and accounts in good standing.");
    return rows;
  }
  async function once(client,accountId,key,kind,fn) {
    uuid(key);
    const {rows}=await client.query("SELECT kind,result FROM arhc_coin_operations WHERE account_id=$1 AND operation_key=$2",[accountId,key]);
    if(rows[0]) {
      if(rows[0].kind!==kind)throw new AccountError(409,"OPERATION_KEY_REUSED","Use a new transaction reference.");
      return rows[0].result;
    }
    const result=await fn();
    await client.query("INSERT INTO arhc_coin_operations(account_id,operation_key,kind,result) VALUES($1,$2,$3,$4)",[accountId,key,kind,JSON.stringify(result)]);
    return result;
  }
  async function credit(client,accountId,coin,bucket,quantity,value,issuer=null,serialized=false) {
    const id=randomUUID();
    await client.query(`INSERT INTO arhc_coin_holdings(id,account_id,coin,bucket,quantity,unit_value_minor,issuer_artist_id,remaining_credit_minor,serialized)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,accountId,coin,bucket,quantity,value,issuer,bucket==='gift_rewards'?quantity*value:null,serialized]);
    return id;
  }
  async function reduce(client,lot,quantity) {
    if(quantity===Number(lot.quantity))await client.query("DELETE FROM arhc_coin_holdings WHERE id=$1",[lot.id]);
    else await client.query("UPDATE arhc_coin_holdings SET quantity=quantity-$2 WHERE id=$1",[lot.id,quantity]);
  }
  async function debitUnits(client,accountId,bucket,quantity) {
    const {rows}=await client.query("SELECT * FROM arhc_coin_holdings WHERE account_id=$1 AND bucket=$2 ORDER BY created_at,id FOR UPDATE",[accountId,bucket]);
    if(rows.reduce((n,row)=>n+Number(row.quantity),0)<quantity)throw new AccountError(409,"INSUFFICIENT_COINS","There are not enough coins for this transaction.");
    const used=[];let remaining=quantity;
    for(const row of rows){if(!remaining)break;const count=Math.min(remaining,Number(row.quantity));await reduce(client,row,count);used.push({...row,quantity:count});remaining-=count;}
    return used;
  }
  async function moveGiftCoins(client,buyer,seller,quantity,reference) {
    const {rows}=await client.query(`SELECT *,LEAST(FLOOR(quantity),
        FLOOR(remaining_credit_minor/NULLIF(unit_value_minor,0)))::bigint AS transferable
      FROM arhc_coin_holdings WHERE account_id=$1 AND bucket='gift_rewards' AND remaining_credit_minor>=unit_value_minor
      AND unit_value_minor>0 ORDER BY created_at,id FOR UPDATE`,[buyer]);
    if (rows.reduce((total,lot)=>total+Number(lot.transferable),0)<quantity) {
      throw new AccountError(409,'INSUFFICIENT_EVENT_CREDIT','You need more whole Bird & Bee gift coins for this purchase.');
    }
    let remaining=quantity;
    let paidMinor=0;
    for (const lot of rows) {
      if (!remaining) break;
      const count=Math.min(remaining,Number(lot.transferable));
      if (!count) continue;
      const value=count*lot.unit_value_minor;
      const holdingId=await credit(client,seller,'bird_bee','gift_rewards',count,lot.unit_value_minor,lot.issuer_artist_id,lot.serialized);
      await recordEventPayment(client,lot,holdingId,seller,reference,count);
      if (value===Number(lot.remaining_credit_minor)) {
        await client.query('DELETE FROM arhc_coin_holdings WHERE id=$1',[lot.id]);
      } else {
        await client.query(`UPDATE arhc_coin_holdings SET quantity=quantity-$2::numeric,
          remaining_credit_minor=remaining_credit_minor-$3::bigint WHERE id=$1`,[lot.id,count,value]);
      }
      remaining-=count;
      paidMinor+=value;
    }
    return paidMinor;
  }
  async function treasury(client,coin,quantity,serializedQuantity) {
    await client.query(`UPDATE arhc_coin_treasury SET quantity=quantity+$2::numeric,
      serialized_quantity=serialized_quantity+$3::numeric WHERE coin=$1`,[coin,quantity,serializedQuantity]);
  }
  async function debitGiftValue(client,accountId,amount,reference,beneficiaryId) {
    const {rows}=await client.query("SELECT * FROM arhc_coin_holdings WHERE account_id=$1 AND bucket='gift_rewards' ORDER BY created_at,id FOR UPDATE",[accountId]);
    if(rows.reduce((sum,row)=>sum+Number(row.remaining_credit_minor || 0),0)<amount)throw new AccountError(409,"INSUFFICIENT_GIFT_CREDIT","There is not enough Bird and Bee store credit. No coins were spent.");
    await client.query("SELECT coin FROM arhc_coin_treasury WHERE coin='bird_bee' FOR UPDATE");
    let remaining=amount;
    const parts=[], serializedParts=[];
    for(const row of rows) {
      if(!remaining)break;
      const available=Number(row.remaining_credit_minor || 0);if(!available)continue;
      const spent=Math.min(remaining,available);
      if (row.serialized) {
        const used=await recordGiftSpend(client,row,spent,reference,beneficiaryId);
        parts.push(used);
        serializedParts.push(used);
        if (spent===available) await client.query("DELETE FROM arhc_coin_holdings WHERE id=$1",[row.id]);
        else await client.query(`UPDATE arhc_coin_holdings SET quantity=quantity-$2::numeric,
          remaining_credit_minor=remaining_credit_minor-$3::bigint WHERE id=$1`,[row.id,used,spent]);
      } else if(spent===available){parts.push(String(row.quantity));await client.query("DELETE FROM arhc_coin_holdings WHERE id=$1",[row.id]);}
      else {
        const result=await client.query(`WITH previous AS (SELECT quantity FROM arhc_coin_holdings WHERE id=$1),
          changed AS (UPDATE arhc_coin_holdings SET quantity=quantity*(remaining_credit_minor-$2)/remaining_credit_minor,
          remaining_credit_minor=remaining_credit_minor-$2 WHERE id=$1 RETURNING quantity)
          SELECT (previous.quantity-changed.quantity)::text AS spent FROM previous,changed`,[row.id,spent]);
        parts.push(result.rows[0].spent);
      }
      remaining-=spent;
    }
    const { rows: [used] }=await client.query(`SELECT
      (SELECT SUM(value) FROM unnest($1::numeric[]) AS parts(value))::text AS quantity,
      (SELECT COALESCE(SUM(value),0) FROM unnest($2::numeric[]) AS parts(value))::text AS serialized`,[parts,serializedParts]);
    await treasury(client,"bird_bee",used.quantity,used.serialized);
    return used.quantity;
  }
  async function wallet(accountId) {
    const db=await pool();
    const holdings=await db.query("SELECT coin,bucket,quantity,unit_value_minor,remaining_credit_minor,issuer_artist_id FROM arhc_coin_holdings WHERE account_id=$1 ORDER BY created_at,id",[accountId]);
    const lots=holdings.rows.map(row=>({...row,quantity:Number(row.quantity)}));
    const sum=bucket=>lots.filter(lot=>lot.bucket===bucket).reduce((n,lot)=>n+lot.quantity,0);
    const value=bucket=>lots.filter(lot=>lot.bucket===bucket).reduce((n,lot)=>n+lot.quantity*lot.unit_value_minor,0);
    const gifts=await db.query(`SELECT id,reward_name,value_minor,status,fan_id,artist_id,created_at FROM arhc_coin_gifts
      WHERE fan_id=$1 OR artist_id=$1 OR goal_id IN (SELECT goal_id FROM arhc_coin_gift_contributions WHERE fan_id=$1) ORDER BY created_at DESC LIMIT 100`,[accountId]);
    const redemptions=await db.query("SELECT id,lion_quantity,cash_value_minor,status,created_at FROM arhc_coin_redemptions WHERE artist_id=$1 ORDER BY created_at DESC LIMIT 100",[accountId]);
    const prices=await db.query("SELECT coin,price_minor,currency FROM arhc_coin_prices ORDER BY coin");
    const benefits=await db.query("SELECT * FROM arhc_coin_trade_receipts WHERE fan_id=$1 OR artist_id=$1 ORDER BY created_at DESC LIMIT 100",[accountId]);
    const contributions=await db.query(`SELECT c.id,c.value_minor,g.reward_name,g.target_minor,g.funded_minor,g.status,g.artist_id
      FROM arhc_coin_gift_contributions c JOIN arhc_coin_gift_goals g ON g.id=c.goal_id WHERE c.fan_id=$1 ORDER BY c.created_at DESC LIMIT 100`,[accountId]);
    const purchases=await db.query(`SELECT order_id,coin,quantity,amount_minor,currency,paid_at FROM arhc_coin_orders
      WHERE account_id=$1 AND paid_at IS NOT NULL ORDER BY paid_at DESC,order_id DESC LIMIT 8`,[accountId]);
    const history=await db.query(`SELECT type,created_at,detail->'walletSnapshot' AS balances FROM arhc_coin_events
      WHERE account_id=$1 AND detail ? 'walletSnapshot' ORDER BY created_at DESC,id DESC LIMIT 12`,[accountId]);
    return {currency:"USD",lionCrown:sum("fan_spend"),lionCrownTradeBasisMinor:value("fan_spend"),birdBeeInventory:sum("artist_inventory"),birdBeeGiftCoins:sum("gift_rewards"),birdBeeGiftValueMinor:lots.filter(lot=>lot.bucket==='gift_rewards').reduce((n,lot)=>n+Number(lot.remaining_credit_minor || 0),0),lionCrownForLiquidation:sum("artist_liquidation"),liquidationValueMinor:value("artist_liquidation")/2,lots,gifts:gifts.rows,benefits:benefits.rows,contributions:contributions.rows,redemptions:redemptions.rows,prices:prices.rows,purchases:purchases.rows,history:history.rows};
  }
  async function market() {
    const db=await pool();
    const offers=await db.query(`SELECT o.*,a.username,a.display_name FROM arhc_coin_offers o JOIN arhc_accounts a ON a.id=o.artist_id
      WHERE o.active AND a.status='good_standing' AND a.paid_until>NOW() AND a.membership_tier='paid' ORDER BY o.created_at DESC LIMIT 100`);
    const rewards=await db.query("SELECT id,name,price_minor,category FROM arhc_coin_reward_catalog WHERE active ORDER BY name LIMIT 100");
    const artists=await db.query("SELECT id,username,display_name FROM arhc_accounts WHERE role='artist' AND status='good_standing' AND membership_tier='paid' AND paid_until>NOW() ORDER BY username LIMIT 200");
    const goals=await db.query(`SELECT g.*,a.display_name,a.username FROM arhc_coin_gift_goals g JOIN arhc_accounts a ON a.id=g.artist_id
      WHERE a.status='good_standing' AND a.membership_tier='paid' AND a.paid_until>NOW()
      ORDER BY (g.status='funding') DESC,g.created_at DESC,g.id DESC LIMIT 200`);
    return {offers:offers.rows,rewards:rewards.rows,artists:artists.rows,goals:goals.rows};
  }
  async function createPurchase(account,body,provider) {
    if(!["lion_crown","bird_bee"].includes(body.coin))throw new AccountError(400,"INVALID_COIN","Choose Lion and Crown or Bird and Bee.");
    positive(body.quantity);
    if(!account.membership.active || (body.coin==="bird_bee" && account.role!=="artist"))throw new AccountError(403,"ARTIST_INVENTORY_ONLY","Active artists purchase Bird and Bee inventory; fans purchase Lion and Crown.");
    const db=await pool();
    const {rows}=await db.query("SELECT * FROM arhc_coin_prices WHERE coin=$1",[body.coin]);
  const price=rows[0];
    if(!price?.price_minor)throw new AccountError(503,"COIN_PRICE_NOT_SET","This coin purchase price has not been published. You have not been charged.");
    const amount=positive(body.quantity*price.price_minor,"purchase value",1000000000);
    const order=await provider.createOrder({amount:amount/100,currency:price.currency,account,purpose:"coins",description:`ARC ${body.coin==='lion_crown' ? 'Lion and Crown' : 'Bird and Bee inventory'} × ${body.quantity}`});
    await tx(async client=>{
      await locks(client,[account.id]);
      await client.query("INSERT INTO arhc_coin_orders(order_id,account_id,coin,quantity,unit_price_minor,amount_minor,currency) VALUES($1,$2,$3,$4,$5,$6,$7)",[order.id,account.id,body.coin,body.quantity,price.price_minor,amount,price.currency]);
      await audit(client,account.id,"coin.purchase.created",{orderId:order.id,coin:body.coin,quantity:body.quantity});
    });
    return order;
  }
  async function applyCapture(orderId,capture) {
    return tx(async client=>{
      const {rows}=await client.query("SELECT * FROM arhc_coin_orders WHERE order_id=$1 FOR UPDATE",[orderId]);
      const order=rows[0];if(!order)return null;
      if(capture.status!=="COMPLETED" || !capture.id || !/^\d+(\.\d{1,2})?$/.test(String(capture.amount?.value || "")) || Math.round(Number(capture.amount?.value)*100)!==Number(order.amount_minor) || capture.amount?.currency_code!==order.currency)throw new AccountError(409,"PAYMENT_AMOUNT_MISMATCH","The verified payment does not match the coin order.");
      if(order.paid_at)return {credited:true,orderId};
      const account=await client.query("SELECT * FROM arhc_accounts WHERE id=$1 FOR UPDATE",[order.account_id]);
      if(account.rows[0]?.status!=="good_standing" || account.rows[0]?.membership_tier!=="paid")throw new AccountError(403,"ACCOUNT_NOT_IN_GOOD_STANDING","Contact support before this coin payment can be credited.");
      const holdingId=await credit(client,order.account_id,order.coin,order.coin==='lion_crown'?'fan_spend':'artist_inventory',order.quantity,order.coin==='lion_crown'?order.unit_price_minor:0,order.coin==='bird_bee'?order.account_id:null,true);
      const allocation=await recordDisbursement(client,order,holdingId);
      await client.query("UPDATE arhc_coin_orders SET capture_id=$2,paid_at=NOW() WHERE order_id=$1",[orderId,capture.id]);
      await audit(client,order.account_id,"coin.purchase.verified",{orderId,coin:order.coin,quantity:order.quantity,...allocation},true);
      return {credited:true,orderId};
    });
  }
  async function capturePurchase(accountId,orderId,provider) {
    const db=await pool();
    const {rows}=await db.query("SELECT paid_at FROM arhc_coin_orders WHERE order_id=$1 AND account_id=$2",[orderId,accountId]);
    if(!rows[0])throw new AccountError(404,"ORDER_NOT_FOUND","This coin order does not belong to your account.");
    if(rows[0].paid_at)return {credited:true,orderId};
    return applyCapture(orderId,await provider.captureOrder(orderId));
  }
  async function offer(accountId,body) {
    positive(body.lionQuantity);positive(body.birdQuantity);
    const title=String(body.title || "").trim().slice(0,120);
    if(!title)throw new AccountError(400,"TITLE_REQUIRED","Name this artist coin offer.");
    const benefitType=body.benefitType || "content";
    if(!["content","messages","stream_time","personal_stream","studio_session"].includes(benefitType))throw new AccountError(400,"INVALID_ARTIST_BENEFIT","Choose an artist content or interaction benefit.");
    const benefitDescription=String(body.benefitDescription || "").trim().slice(0,1000);
    return tx(async client=>{
      const [artist]=await locks(client,[accountId]);
      if(artist.role!=="artist")throw new AccountError(403,"ARTIST_REQUIRED","Only paid artists can issue Bird and Bee offers.");
      const result={id:randomUUID(),title,lionQuantity:body.lionQuantity,birdQuantity:body.birdQuantity,benefitType,benefitDescription};
      await client.query("INSERT INTO arhc_coin_offers(id,artist_id,title,lion_quantity,bird_quantity,benefit_type,benefit_description) VALUES($1,$2,$3,$4,$5,$6,$7)",[result.id,accountId,title,body.lionQuantity,body.birdQuantity,benefitType,benefitDescription]);
      await audit(client,accountId,"coin.artist.offer.created",result);return result;
    });
  }
  async function trade(accountId,body) {
    uuid(body.offerId);
    const db=await pool();
    const found=await db.query("SELECT artist_id FROM arhc_coin_offers WHERE id=$1",[body.offerId]);
    const artistId=found.rows[0]?.artist_id;
    if(!artistId || artistId===accountId)throw new AccountError(400,"INVALID_ARTIST_TRADE","Choose another artist's offer.");
    return tx(async client=>{
      const participants=await locks(client,[accountId,artistId]);
      if(participants.find(row=>row.id===artistId).role!=="artist")throw new AccountError(403,"ARTIST_REQUIRED","The recipient must be an artist.");
      return once(client,accountId,body.operationKey,"artist_trade",async()=>{
        const {rows}=await client.query("SELECT * FROM arhc_coin_offers WHERE id=$1 AND active FOR UPDATE",[body.offerId]);
        const listing=rows[0];if(!listing)throw new AccountError(409,"OFFER_UNAVAILABLE","This artist offer is unavailable.");
        const lions=await debitUnits(client,accountId,"fan_spend",listing.lion_quantity);
        const birds=await debitUnits(client,artistId,"artist_inventory",listing.bird_quantity);
        const originalValue=lions.reduce((n,lot)=>n+lot.quantity*lot.unit_value_minor,0);
        const birdValue=originalValue/2;
        if(!Number.isSafeInteger(birdValue) || birdValue%listing.bird_quantity)throw new AccountError(409,"INDIVISIBLE_TRADE_VALUE","This offer cannot divide the coin value exactly. Choose a different offer.");
        const result={id:randomUUID(),artistId,offerId:listing.id,benefitType:listing.benefit_type,benefitDescription:listing.benefit_description,title:listing.title,lionQuantity:listing.lion_quantity,birdQuantity:listing.bird_quantity,originalLionValueMinor:originalValue,artistLiquidationValueMinor:originalValue/2,birdBeeGiftValueMinor:birdValue,birdBeeRefundable:false,benefitFulfillment:"pending"};
        for (const lot of lions) {
          const holdingId=await credit(client,artistId,"lion_crown","artist_liquidation",lot.quantity,lot.unit_value_minor,null,lot.serialized);
          await recordTrade(client,lot,holdingId,artistId,result.id);
        }
        const birdUnitCredit=birdValue/listing.bird_quantity;
        for (const lot of birds) {
          const holdingId=await credit(client,accountId,"bird_bee","gift_rewards",lot.quantity,birdUnitCredit,artistId,lot.serialized);
          await recordTrade(client,lot,holdingId,accountId,result.id,birdUnitCredit);
        }
        await client.query("INSERT INTO arhc_coin_trade_receipts(id,fan_id,artist_id,offer_id,title,benefit_type,benefit_description,original_lion_value_minor,bird_credit_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[result.id,accountId,artistId,listing.id,listing.title,listing.benefit_type,listing.benefit_description,originalValue,birdValue]);
        await audit(client,accountId,"coin.artist.trade.completed",result,true);await audit(client,artistId,"coin.artist.trade.completed",result,true);return result;
      });
    });
  }
  async function createGiftGoal(accountId,body) {
    uuid(body.rewardId);
    return tx(async client=>{
      const [artist]=await locks(client,[accountId]);
      if(artist.role!=='artist')throw new AccountError(403,"ARTIST_REQUIRED","Artists select the gifts/rewards on their wishlists.");
      const reward=await client.query("SELECT * FROM arhc_coin_reward_catalog WHERE id=$1 AND active FOR SHARE",[body.rewardId]);
      const item=reward.rows[0];if(!item)throw new AccountError(404,"REWARD_UNAVAILABLE","Choose a gift from the platform catalog.");
      const result={id:randomUUID(),artistId:accountId,rewardName:item.name,targetMinor:item.price_minor,fundedMinor:0,status:"funding"};
      await client.query("INSERT INTO arhc_coin_gift_goals(id,artist_id,reward_id,reward_name,target_minor) VALUES($1,$2,$3,$4,$5)",[result.id,accountId,item.id,item.name,item.price_minor]);
      await audit(client,accountId,"coin.gift.goal.created",result);return result;
    });
  }
  async function buyGift(accountId,body) {
    uuid(body.goalId);positive(body.amountMinor,"contribution value",1000000000);
    const db=await pool();
    const found=await db.query("SELECT artist_id FROM arhc_coin_gift_goals WHERE id=$1",[body.goalId]);
    const artistId=found.rows[0]?.artist_id;
    if(!artistId)throw new AccountError(404,"GIFT_GOAL_NOT_FOUND","Choose an artist's selected gift.");
    return tx(async client=>{
      const participants=await locks(client,[accountId,artistId]);
      if(participants.find(row=>row.id===artistId).role!=='artist')throw new AccountError(403,"ARTIST_REQUIRED","The gift recipient must be an artist.");
      return once(client,accountId,body.operationKey,"gift_contribution",async()=>{
        const {rows}=await client.query("SELECT * FROM arhc_coin_gift_goals WHERE id=$1 FOR UPDATE",[body.goalId]);
        const goal=rows[0];
        if(goal.status!=='funding')throw new AccountError(409,"GIFT_ALREADY_FUNDED","This gift is no longer accepting contributions.");
        const quote=quoteGiftContribution(Number(goal.target_minor),Number(goal.funded_minor),body.amountMinor);
        const id=randomUUID();
        const used=await debitGiftValue(client,accountId,body.amountMinor,id,artistId);
        const result={id,goalId:goal.id,artistId,rewardName:goal.reward_name,valueMinor:body.amountMinor,birdQuantity:used,fundedMinor:quote.fundedMinor,targetMinor:quote.targetMinor,status:quote.fullyFunded?'funded':'funding'};
        await client.query("INSERT INTO arhc_coin_gift_contributions(id,goal_id,fan_id,value_minor,bird_quantity,created_at) VALUES($1,$2,$3,$4,$5,clock_timestamp())",[result.id,goal.id,accountId,body.amountMinor,used]);
        await client.query("UPDATE arhc_coin_gift_goals SET funded_minor=$2,status=$3 WHERE id=$1",[goal.id,quote.fundedMinor,result.status]);
        if(quote.fullyFunded){
          const quantities=await client.query("SELECT SUM(bird_quantity)::text AS quantity FROM arhc_coin_gift_contributions WHERE goal_id=$1",[goal.id]);
          result.giftId=randomUUID();
          await client.query("INSERT INTO arhc_coin_gifts(id,fan_id,artist_id,reward_id,reward_name,value_minor,bird_quantity,goal_id) VALUES($1,NULL,$2,$3,$4,$5,$6,$7)",[result.giftId,artistId,goal.reward_id,goal.reward_name,goal.target_minor,quantities.rows[0].quantity,goal.id]);
          await audit(client,artistId,"coin.gift.funded",result);
        }
        await audit(client,accountId,"coin.gift.contribution.created",result,true);await audit(client,artistId,"coin.gift.contribution.created",result);return result;
      });
    });
  }
  async function requestRedemption(accountId,body) {
    positive(body.quantity);
    if(body.acceptHalfValue!==true)throw new AccountError(400,"CONVERSION_ACCEPTANCE_REQUIRED","Confirm that conversion is at half the Lion and Crown original value.");
    return tx(async client=>{
      const [artist]=await locks(client,[accountId]);
      if(artist.role!=="artist")throw new AccountError(403,"ARTIST_REQUIRED","Only artists redeem Lion and Crown received from artist trades.");
      return once(client,accountId,body.operationKey,"cash_redemption",async()=>{
        const lots=await debitUnits(client,accountId,"artist_liquidation",body.quantity);
        const original=lots.reduce((n,lot)=>n+lot.quantity*lot.unit_value_minor,0);
        const result={id:randomUUID(),lionQuantity:body.quantity,originalValueMinor:original,cashValueMinor:original/2,status:"pending_review"};
        for (const lot of lots) await recordReservation(client,lot,result.id);
        await client.query("INSERT INTO arhc_coin_redemptions(id,artist_id,lion_quantity,original_value_minor,cash_value_minor,lots,terms_version) VALUES($1,$2,$3,$4,$5,$6,$7)",[result.id,accountId,body.quantity,original,original/2,JSON.stringify(lots),"half-value-2026-11-18"]);
        await audit(client,accountId,"coin.redemption.requested",result,true);return result;
      });
    });
  }
  async function settleRedemption(id,status,reference) {
    uuid(id);
    if(!["paid","rejected"].includes(status) || (status==="paid" && !String(reference || "").trim()))throw new AccountError(400,"PAYOUT_REFERENCE_REQUIRED","Choose paid with a real payout reference, or rejected.");
    const db=await pool();
    const found=await db.query("SELECT artist_id FROM arhc_coin_redemptions WHERE id=$1",[id]);
    if(!found.rows[0])throw new AccountError(404,"REDEMPTION_NOT_FOUND","Conversion request not found.");
    return tx(async client=>{
      await client.query("SELECT id FROM arhc_accounts WHERE id=$1 FOR UPDATE",[found.rows[0].artist_id]);
      const {rows}=await client.query("SELECT * FROM arhc_coin_redemptions WHERE id=$1 FOR UPDATE",[id]);
      const request=rows[0];if(request.status!=="pending_review")return {id,status:request.status};
      if (status==='paid') {
        const serializedQuantity=request.lots.reduce((sum,lot)=>sum+(lot.serialized?lot.quantity:0),0);
        await treasury(client,"lion_crown",request.lion_quantity,serializedQuantity);
      }
      for (const lot of request.lots) {
        const holdingId=status==='rejected'
          ? await credit(client,request.artist_id,"lion_crown","artist_liquidation",lot.quantity,lot.unit_value_minor,null,lot.serialized)
          : null;
        await recordSettlement(client,lot,id,holdingId);
      }
      await client.query("UPDATE arhc_coin_redemptions SET status=$2,payout_reference=$3 WHERE id=$1",[id,status,reference || null]);
      await audit(client,request.artist_id,status==='paid'?"coin.redemption.completed":"coin.redemption.rejected",{id,status},true);return {id,status};
    });
  }
  async function fulfillGift(id,reference) {
    uuid(id);
    if(!String(reference || "").trim())throw new AccountError(400,"FULFILLMENT_REFERENCE_REQUIRED","Provide the actual gift fulfillment reference.");
    return tx(async client=>{
      const {rows}=await client.query("SELECT * FROM arhc_coin_gifts WHERE id=$1 FOR UPDATE",[id]);
      const gift=rows[0];if(!gift)throw new AccountError(404,"GIFT_NOT_FOUND","Gift not found.");
      if(gift.status==='fulfilled')return {id,status:gift.status};
      await client.query("UPDATE arhc_coin_gifts SET status='fulfilled',fulfillment_reference=$2 WHERE id=$1",[id,reference]);
      await client.query("UPDATE arhc_coin_gift_goals SET status='fulfilled' WHERE id=$1",[gift.goal_id]);
      const contributors=await client.query("SELECT DISTINCT fan_id FROM arhc_coin_gift_contributions WHERE goal_id=$1",[gift.goal_id]);
      const result={id,status:"fulfilled"};
      for(const accountId of new Set([gift.artist_id,gift.fan_id,...contributors.rows.map(row=>row.fan_id)].filter(Boolean)))await audit(client,accountId,"coin.gift.fulfilled",result);
      return result;
    });
  }
  async function fulfillBenefit(accountId,body) {
    uuid(body.receiptId);
    const reference=String(body.reference || "").trim().slice(0,2000);
    if(!reference)throw new AccountError(400,"FULFILLMENT_REFERENCE_REQUIRED","Enter the content, message, or session fulfillment reference.");
    return tx(async client=>{
      await locks(client,[accountId]);
      const {rows}=await client.query("SELECT * FROM arhc_coin_trade_receipts WHERE id=$1 AND artist_id=$2 FOR UPDATE",[body.receiptId,accountId]);
      const receipt=rows[0];if(!receipt)throw new AccountError(404,"BENEFIT_NOT_FOUND","This artist benefit is not yours to fulfill.");
      if(receipt.status==='fulfilled')return {id:receipt.id,status:receipt.status};
      await client.query("UPDATE arhc_coin_trade_receipts SET status='fulfilled',fulfillment_reference=$2 WHERE id=$1",[receipt.id,reference]);
      const result={id:receipt.id,status:"fulfilled"};
      await audit(client,accountId,"coin.artist.benefit.fulfilled",result);await audit(client,receipt.fan_id,"coin.artist.benefit.fulfilled",result);return result;
    });
  }
  async function canOperate(accountId) {
    const { rows }=await (await pool()).query('SELECT 1 FROM arhc_coin_operators WHERE account_id=$1',[accountId]);
    return rows.length>0;
  }
  async function locate(serial) {
    try { return await locateCoin(await pool(),serial); }
    catch (error) {
      if (error instanceof RangeError) throw new AccountError(400,'INVALID_COIN_SERIAL','Enter a valid coin serial number.');
      throw error;
    }
  }
  const artistEvents=createArtistEventMarket({pool,tx,locks,once,audit,moveGiftCoins});
  async function reconcile() {
    const db=await pool();
    const [platform,events]=await Promise.all([reconcileCoinStorage(db),artistEvents.reconcile()]);
    const issueCount=BigInt(platform.issueCount)+BigInt(events.issueCount);
    return {...platform,registeredEventSerials:events.registeredEventSerials,balanced:issueCount===0n,
      issueCount:String(issueCount),issues:[...platform.issues,...events.issues].slice(0,100)};
  }
  return {initialize:pool,wallet,market,createPurchase,capturePurchase,applyCapture,offer,trade,buyGift,createGiftGoal,requestRedemption,settleRedemption,fulfillGift,fulfillBenefit,canOperate,locate,reconcile,artistEvents};
}
