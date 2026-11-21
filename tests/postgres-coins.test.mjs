import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, on } from "node:events";
import { createPostgresAccounts } from "../modules/postgres-accounts.mjs";
import { createPostgresCoins } from "../modules/postgres-coins.mjs";
import { coinLocation, coinTrackingSummary, listCoinDisbursements, locateCoin, traceCoin, traceCoinFlow, watchCoinLocation } from "../modules/postgres-coin-tracking.mjs";
import { reconcileCoinStorage } from "../modules/postgres-coin-reconciliation.mjs";

test("PostgreSQL two-coin trade, pooled gifts, half-value payout, and recirculation",{skip:!process.env.ARHC_TEST_DATABASE_URL},async t=>{
  const {Pool}=await import("pg");
  const schema="arhc_coins_test_"+randomUUID().replaceAll("-","");
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try{
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    const accounts=createPostgresAccounts({getPool:async()=>db});
    const coins=createPostgresCoins({getPool:()=>accounts.initialize()});
    async function actor(username,role){
      const created=await accounts.signup({username,email:username+"@example.com",password:"a long secret password",passwordConfirm:"a long secret password",role,tier:role==='artist'?'paid':'free',period:"month",termsAccepted:true});
      // Fixture-only activation within the isolated TEST schema.
      await db.query("UPDATE arhc_accounts SET membership_tier='paid',paid_until=NOW()+INTERVAL '1 year' WHERE id=$1",[created.account.id]);
      return(await accounts.authenticate(created.token)).account;
    }
    const fanA=await actor("fan_a","fan"),fanB=await actor("fan_b","fan"),artist=await actor("artist_a","artist"),giftArtist=await actor("artist_b","artist");
    await coins.initialize();
    await db.query("UPDATE arhc_coin_prices SET price_minor=CASE coin WHEN 'lion_crown' THEN 1000 ELSE 200 END");
    const orders=new Map();
    const provider={createOrder:async payload=>{const id=randomUUID();orders.set(id,payload);return{id,approvalUrl:"https://example.com/approve"};},captureOrder:async id=>({id:"capture-"+id,status:"COMPLETED",amount:{value:orders.get(id).amount.toFixed(2),currency_code:"USD"}})};
    async function buy(account,coin,quantity){const order=await coins.createPurchase(account,{coin,quantity},provider);await coins.capturePurchase(account.id,order.id,provider);return order;}
    let offer, birdPurchase;
    await t.test("purchase inventory and Lion and Crown, credit once, reject fan issuance",async()=>{
      const purchase=await buy(fanA,"lion_crown",5);await coins.capturePurchase(fanA.id,purchase.id,provider);
      await buy(fanB,"lion_crown",5);birdPurchase=await buy(artist,"bird_bee",10);
      assert.equal((await coins.wallet(fanA.id)).lionCrown,5);assert.equal((await coins.wallet(artist.id)).birdBeeInventory,10);
      const wallet=await coins.wallet(fanA.id);
      assert.equal(wallet.lionCrownTradeBasisMinor,5000);
      assert.deepEqual(wallet.purchases.map(row=>row.order_id),[purchase.id]);
      assert.equal(wallet.history.length,1);
      assert.equal(Number(wallet.history[0].balances.tradeBasisMinor),5000);
      await assert.rejects(coins.createPurchase(fanA,{coin:"bird_bee",quantity:1},provider),e=>e.code==="ARTIST_INVENTORY_ONLY");
      await assert.rejects(coins.capturePurchase(fanB.id,purchase.id,provider),e=>e.code==="ORDER_NOT_FOUND");
      offer=await coins.offer(artist.id,{title:"Interactive studio time",benefitType:"studio_session",benefitDescription:"Artist studio interaction",lionQuantity:5,birdQuantity:5});
    });
    await t.test("two fans trade artist inventory; retries and overspending cannot duplicate",async()=>{
      const operationKey=randomUUID();
      const [a]=await Promise.all([coins.trade(fanA.id,{offerId:offer.id,operationKey}),coins.trade(fanB.id,{offerId:offer.id,operationKey:randomUUID()})]);
      const retry=await coins.trade(fanA.id,{offerId:offer.id,operationKey});assert.equal(retry.id,a.id);
      const fan=await coins.wallet(fanA.id),owner=await coins.wallet(artist.id);
      assert.equal(fan.lionCrown,0);assert.equal(fan.birdBeeGiftCoins,5);assert.equal(fan.birdBeeGiftValueMinor,2500);
      assert.equal(Number(fan.history[0].balances.giftCreditMinor),2500);
      assert.equal(owner.birdBeeInventory,0);assert.equal(owner.lionCrownForLiquidation,10);assert.equal(owner.liquidationValueMinor,5000);
      await assert.rejects(coins.trade(fanA.id,{offerId:offer.id,operationKey:randomUUID()}),e=>e.code==="INSUFFICIENT_COINS");
      await coins.fulfillBenefit(artist.id,{receiptId:a.id,reference:"TEST completed studio interaction"});
      await assert.rejects(coins.fulfillBenefit(fanA.id,{receiptId:a.id,reference:"spoof"}),e=>e.code==="BENEFIT_NOT_FOUND");
    });
    await t.test("artist liquidation is $50, not $100, and recycles Lion and Crown once",async()=>{
      const key=randomUUID();
      const redemption=await coins.requestRedemption(artist.id,{quantity:10,acceptHalfValue:true,operationKey:key});
      assert.equal(redemption.cashValueMinor,5000);
      assert.equal((await coins.requestRedemption(artist.id,{quantity:10,acceptHalfValue:true,operationKey:key})).id,redemption.id);
      const reserved=(await traceCoinFlow(db,redemption.id)).movements.entries[0];
      assert.equal((await locateCoin(db,reserved.serial)).location,'redemption');
      assert.equal((await reconcileCoinStorage(db)).balanced,true);
      await coins.settleRedemption(redemption.id,"paid","TEST payout reference");
      await coins.settleRedemption(redemption.id,"paid","duplicate callback");
      const result=await db.query("SELECT quantity FROM arhc_coin_treasury WHERE coin='lion_crown'");assert.equal(Number(result.rows[0].quantity),10);
      assert.equal((await coins.wallet(artist.id)).lionCrownForLiquidation,0);
    });
    await t.test("artist selects platform venue price; multiple fans fund it with partial credit",async()=>{
      const rewardId=randomUUID();await db.query("INSERT INTO arhc_coin_reward_catalog(id,name,price_minor,category) VALUES($1,'Test platform reward',5000,'collaboration')",[rewardId]);
      const goal=await coins.createGiftGoal(giftArtist.id,{rewardId});
      const key=randomUUID();
      const first=await coins.buyGift(fanA.id,{goalId:goal.id,amountMinor:1001,operationKey:key});
      assert.equal(first.status,"funding");assert.equal((await coins.wallet(fanA.id)).birdBeeGiftValueMinor,1499);
      const afterContribution=await coins.wallet(fanA.id);
      assert.equal(Number(afterContribution.history[0].balances.giftCreditMinor),1499);
      const [wishlist]=(await coins.market()).goals.filter(row=>row.id===goal.id);
      assert.equal(Number(wishlist.target_minor)-Number(wishlist.funded_minor),3999);
      const partial=await traceCoinFlow(db,first.id);
      assert.equal(partial.movements.entries.length,3);
      assert(partial.movements.entries.every(move=>move.beneficiary_id===giftArtist.id && move.to_location==='treasury'));
      const fractional=partial.movements.entries.find(move=>move.current_location==='wallet');
      assert.equal(fractional.credit_spent_minor,1);
      assert.equal(Number(fractional.quantity),0.002);
      const tracked=await traceCoin(db,fractional.serial);
      assert.equal(tracked.coin.holder_id,fanA.id);
      assert.equal(tracked.coin.cycle_account_id,artist.id);
      assert.equal(tracked.coin.source_order_id,birdPurchase.id);
      assert.equal(Number(tracked.coin.available_quantity),0.998);
      assert.equal(tracked.movements.entries[1].to_acquired_at.toISOString(),tracked.coin.acquired_at.toISOString());
      const summary=(await coinTrackingSummary(db)).find(row=>row.coin==='bird_bee');
      assert.equal(Number(summary.available_for_reissue),2);
      assert.equal(Number(summary.partially_returned_quantity),0.002);
      assert.equal((await coins.buyGift(fanA.id,{goalId:goal.id,amountMinor:1001,operationKey:key})).id,first.id);
      await coins.buyGift(fanB.id,{goalId:goal.id,amountMinor:2500,operationKey:randomUUID()});
      const final=await coins.buyGift(fanA.id,{goalId:goal.id,amountMinor:1499,operationKey:randomUUID()});
      assert.equal(final.status,"funded");assert(final.giftId);
      const fan=await coins.wallet(fanA.id);assert.equal(fan.birdBeeGiftValueMinor,0);assert.equal(fan.birdBeeGiftCoins,0);
      assert.equal((await coins.wallet(fanB.id)).birdBeeGiftValueMinor,0);
      const treasury=await db.query("SELECT quantity FROM arhc_coin_treasury WHERE coin='bird_bee'");assert.equal(Number(treasury.rows[0].quantity),10);
      const returned=await coinLocation(db,'treasury');
      assert.equal(returned.entries.filter(row=>row.coin==='bird_bee').length,10);
      assert.equal((await coins.wallet(giftArtist.id)).lionCrownForLiquidation,0);
      await assert.rejects(coins.buyGift(fanA.id,{goalId:goal.id,amountMinor:1,operationKey:randomUUID()}),e=>e.code==="GIFT_ALREADY_FUNDED");
      await coins.fulfillGift(final.giftId,"TEST gift delivery reference");
      assert.equal((await coins.wallet(fanB.id)).gifts[0].status,"fulfilled");
    });
    await t.test("returned coins recirculate, while original Lion value survives price changes",async()=>{
      const inventory=await buy(artist,"bird_bee",10);
      const event=await db.query("SELECT detail FROM arhc_coin_events WHERE detail->>'orderId'=$1 AND type='coin.purchase.verified'",[inventory.id]);
      assert.equal(Number(event.rows[0].detail.recycled),10);assert.equal(Number(event.rows[0].detail.minted),0);
      const firstIssue=await traceCoinFlow(db,birdPurchase.id);
      const secondIssue=await traceCoinFlow(db,`capture-${inventory.id}`);
      assert.deepEqual(secondIssue.movements.entries.map(row=>row.serial).sort(),firstIssue.movements.entries.map(row=>row.serial).sort());
      const reissued=await traceCoin(db,secondIssue.movements.entries[0].serial);
      assert.equal(reissued.coin.source_order_id,birdPurchase.id);
      assert.equal(reissued.coin.cycle_order_id,inventory.id);
      assert.equal(reissued.movements.entries.at(-1).kind,'reissued');
      await buy(fanA,"lion_crown",5);
      await db.query("UPDATE arhc_coin_prices SET price_minor=2000 WHERE coin='lion_crown'");
      const one=await coins.offer(artist.id,{title:"A message",lionQuantity:1,birdQuantity:1});
      const receipt=await coins.trade(fanA.id,{offerId:one.id,operationKey:randomUUID()});
      assert.equal(receipt.artistLiquidationValueMinor,500);assert.equal(receipt.birdBeeGiftValueMinor,500);
      const request=await coins.requestRedemption(artist.id,{quantity:1,acceptHalfValue:true,operationKey:randomUUID()});
      const reserved=(await traceCoinFlow(db,request.id)).movements.entries[0];
      assert.equal(reserved.current_location,'redemption');
      await coins.settleRedemption(request.id,"rejected");await coins.settleRedemption(request.id,"rejected");
      const restored=await traceCoin(db,reserved.serial);
      assert.equal(restored.coin.location,'wallet');
      assert.equal(restored.coin.acquired_at.toISOString(),reserved.from_acquired_at.toISOString());
      assert.equal(restored.movements.entries.filter(row=>row.kind==='redemption_rejected').length,1);
      assert.equal((await coins.wallet(artist.id)).lionCrownForLiquidation,1);
      const three=await coins.offer(artist.id,{title:"A longer message",lionQuantity:3,birdQuantity:3});
      const attempts=await Promise.allSettled([coins.trade(fanA.id,{offerId:three.id,operationKey:randomUUID()}),coins.trade(fanA.id,{offerId:three.id,operationKey:randomUUID()})]);
      assert.equal(attempts.filter(item=>item.status==='fulfilled').length,1);
      assert.equal((await coins.wallet(fanA.id)).lionCrown,1);
    });
    await t.test("disbursement blocks, concurrent capture retries, and pre-registry treasury stock",async()=>{
      await db.query("UPDATE arhc_coin_treasury SET quantity=quantity+1.5 WHERE coin='bird_bee'");
      const order=await coins.createPurchase(artist,{coin:'bird_bee',quantity:1101},provider);
      await Promise.all([coins.capturePurchase(artist.id,order.id,provider),coins.capturePurchase(artist.id,order.id,provider)]);
      const { rows: groups }=await db.query("SELECT code,quantity FROM arhc_coin_disbursement_groups WHERE order_id=$1 ORDER BY position",[order.id]);
      assert.deepEqual(groups,[{code:'K1',quantity:1000},{code:'H1',quantity:100}]);
      const group=await traceCoinFlow(db,'h1','0',true);
      assert.equal(group.order.quantity,1101);
      assert.equal(group.movements.entries.length,100);
      assert.equal(group.movements.next,null);
      const page=await traceCoinFlow(db,'K1','0',true);
      const migrated=page.movements.entries.find(row=>row.kind==='legacy_reissue');
      assert(migrated);
      assert.equal(migrated.source_order_id,null);
      const next=await traceCoinFlow(db,'K1',page.movements.next,true);
      assert(BigInt(next.movements.entries[0].id)>BigInt(page.movements.next));
      const { rows: [count] }=await db.query(`SELECT count(*)::int AS count FROM arhc_coin_movements WHERE transaction_reference=$1`,[order.id]);
      assert.equal(count.count,1101);
      assert((await listCoinDisbursements(db)).entries.some(row=>row.order_id===order.id && row.account_id===artist.id));
      const summary=(await coinTrackingSummary(db)).find(row=>row.coin==='bird_bee');
      assert.equal(Number(summary.source_unknown),1);
      assert.equal(Number(summary.untracked_treasury_quantity),0.5);
    });
    await t.test("partial treasury credit cannot release a serial before it is fully returned",async()=>{
      const rewardId=randomUUID();
      await db.query("INSERT INTO arhc_coin_reward_catalog(id,name,price_minor) VALUES($1,'Partial serial reward',499)",[rewardId]);
      const goal=await coins.createGiftGoal(giftArtist.id,{rewardId});
      const spend=await coins.buyGift(fanA.id,{goalId:goal.id,amountMinor:499,operationKey:randomUUID()});
      const partial=(await traceCoinFlow(db,spend.id)).movements.entries[0];
      assert.equal(partial.current_location,'wallet');
      assert.equal(Number(partial.quantity),0.998);
      const before=(await coinTrackingSummary(db)).find(row=>row.coin==='bird_bee');
      assert.equal(Number(before.treasury_quantity),1.498);
      assert.equal(Number(before.available_for_reissue),0);
      const purchased=await buy(artist,'bird_bee',1);
      const issued=(await traceCoinFlow(db,purchased.id)).movements.entries[0];
      assert.equal(issued.kind,'issued');
      assert.equal(issued.source_order_id,purchased.id);
      assert.notEqual(issued.serial,partial.serial);
      assert.equal((await traceCoin(db,partial.serial)).coin.holder_id,fanA.id);
    });
    await t.test("live locator follows a distributed serial through trade, partial spend, and reissue",async()=>{
      const buyer=await actor('locator_fan','fan');
      const seller=await actor('locator_artist','artist');
      await buy(buyer,'lion_crown',1);
      const purchase=await buy(seller,'bird_bee',1);
      const { serial }=(await traceCoinFlow(db,purchase.id)).movements.entries[0];
      const client=await db.connect();
      const controller=new AbortController();
      const events=new EventEmitter();
      const locations=on(events,'location',{signal:AbortSignal.timeout(15000)});
      const live=watchCoinLocation(client,serial,update=>events.emit('location',update.coin),{signal:controller.signal});
      const finished=live.catch(error=>events.emit('error',error));
      const next=async()=> (await locations.next()).value[0];
      try {
        const initial=await next();
        assert.equal(initial.location,'wallet');
        assert.equal(initial.holder_id,seller.id);
        const offer=await coins.offer(seller.id,{title:'Locator sample',lionQuantity:1,birdQuantity:1});
        const receipt=await coins.trade(buyer.id,{offerId:offer.id,operationKey:randomUUID()});
        const traded=await next();
        assert.equal(traded.holder_id,buyer.id);
        assert.equal(traded.transaction_reference,receipt.id);
        assert.equal(traded.source_order_id,purchase.id);

        const rewardId=randomUUID();
        await db.query('INSERT INTO arhc_coin_reward_catalog(id,name,price_minor) VALUES($1,$2,$3)',[rewardId,'Locator reward',receipt.birdBeeGiftValueMinor]);
        const goal=await coins.createGiftGoal(giftArtist.id,{rewardId});
        await coins.buyGift(buyer.id,{goalId:goal.id,amountMinor:1,operationKey:randomUUID()});
        const partial=await next();
        assert.equal(partial.holder_id,buyer.id);
        assert.equal(Number(partial.treasury_quantity),1/receipt.birdBeeGiftValueMinor);
        const partialCheck=await reconcileCoinStorage(db);
        assert(partialCheck.balanced,JSON.stringify(partialCheck.issues));

        await coins.buyGift(buyer.id,{goalId:goal.id,amountMinor:receipt.birdBeeGiftValueMinor-1,operationKey:randomUUID()});
        const returned=await next();
        assert.equal(returned.location,'treasury');
        assert.equal(returned.holder_id,null);
        const reissue=await buy(giftArtist,'bird_bee',1);
        const reissued=await next();
        assert.equal(reissued.serial,serial);
        assert.equal(reissued.holder_id,giftArtist.id);
        assert.equal(reissued.cycle_order_id,reissue.id);
        assert.equal(reissued.source_order_id,purchase.id);
      } finally {
        controller.abort();
        try { await finished; } finally { await locations.return();client.release(true); }
      }
    });
    await t.test("storage reconciliation reports wallet and treasury drift without changing balances",async()=>{
      const before=await reconcileCoinStorage(db);
      assert(before.balanced,JSON.stringify(before.issues));
      const client=await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE arhc_coin_holdings SET quantity=quantity+1 WHERE id=(
          SELECT holding_id FROM arhc_coin_serials WHERE holding_id IS NOT NULL ORDER BY serial LIMIT 1
        )`);
        await client.query(`UPDATE arhc_coin_treasury SET quantity=quantity+1, serialized_quantity=serialized_quantity+1 WHERE coin='bird_bee'`);
        const drift=await reconcileCoinStorage(client);
        assert.equal(drift.balanced,false);
        assert.equal(drift.issueCount,'2');
        assert.deepEqual(drift.issues.map(issue=>issue.area),['treasury','wallet']);
        assert.deepEqual((await reconcileCoinStorage(client)).issues,drift.issues);
        assert.equal((await reconcileCoinStorage(db)).balanced,true);
      } finally { await client.query('ROLLBACK');client.release(); }
    });
  }finally{if(db)await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
