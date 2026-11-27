import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPostgresAccounts} from '../modules/postgres-accounts.mjs';
import {createPostgresCoins} from '../modules/postgres-coins.mjs';
import {locateCoin,traceCoinFlow} from '../modules/postgres-coin-tracking.mjs';

test('artist event market preserves both payments, grants only a verified gift split, and traces every resulting coin',{
  skip:!process.env.ARHC_TEST_DATABASE_URL
},async()=>{
  const {Pool}=await import('pg');
  const schema='event_market_test_'+randomUUID().replaceAll('-','');
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    const accounts=createPostgresAccounts({getPool:async()=>db});
    const coins=createPostgresCoins({getPool:()=>accounts.initialize()});
    const market=coins.artistEvents;
    const execute=(action,actor,data)=>market[action](actor.id,{operationKey:randomUUID(),...data});
    async function actor(username,role) {
      const password='event test example password';
      const {account,token}=await accounts.signup({username,email:`${username}@example.test`,password,
        passwordConfirm:password,role,tier:role==='artist'?'paid':'free',period:'month',termsAccepted:true});
      await db.query("UPDATE arhc_accounts SET membership_tier='paid',paid_until=now()+interval '1 year' WHERE id=$1",[account.id]);
      return (await accounts.authenticate(token)).account;
    }

    const artist=await actor('event_artist','artist');
    const other=await actor('other_artist','artist');
    const fan=await actor('event_fan','fan');
    const buyer=await actor('new_fan','fan');
    await coins.initialize();

    const orders=new Map();
    const provider={createOrder:async order=>{
      const id=randomUUID();
      orders.set(id,order.amount);
      return {id,approvalUrl:'https://example.test/approve'};
    },captureOrder:async id=>({id:'cap-'+id,status:'COMPLETED',amount:{value:orders.get(id).toFixed(2),currency_code:'USD'}})};
    await db.query("UPDATE arhc_coin_prices SET price_minor=CASE coin WHEN 'lion_crown' THEN 1000 ELSE 200 END");
    async function purchase(actor,coin,quantity) {
      const order=await coins.createPurchase(actor,{coin,quantity},provider);
      await coins.capturePurchase(actor.id,order.id,provider);
      return order;
    }
    const inventory=await purchase(artist,'bird_bee',55);
    await purchase(fan,'lion_crown',30);
    await db.query("UPDATE arhc_coin_prices SET price_minor=1200 WHERE coin='lion_crown'");
    await purchase(buyer,'lion_crown',25);
    for (const [member,quantity] of [[fan,30],[buyer,25]]) {
      const listing=await coins.offer(artist.id,{title:`Bird & Bee credit ${quantity}`,lionQuantity:quantity,birdQuantity:quantity});
      await coins.trade(member.id,{operationKey:randomUUID(),offerId:listing.id});
    }

    const date=hours=>new Date(Date.now()+hours*3600000).toISOString();
    const first={title:'Session One',description:'The first live set',accessDetails:'Private room instructions A',
      startsAt:date(1),endsAt:date(2),priceBird:10,capacity:1,splitReserve:0};
    const later={...first,title:'Session Two',description:'The later live set',accessDetails:'Private room instructions B',
      startsAt:date(3),endsAt:date(4),capacity:2,splitReserve:1};
    await assert.rejects(execute('create',fan,first),{code:'EVENT_ROLE_REQUIRED'});
    const source=await execute('create',artist,first);
    const target=await execute('create',artist,later);
    const giftReward=randomUUID();
    await db.query("INSERT INTO arhc_coin_reward_catalog(id,name,price_minor) VALUES($1,'Wishlist reward',351)",[giftReward]);
    const goal=await coins.createGiftGoal(artist.id,{rewardId:giftReward});
    await assert.rejects(execute('setRule',other,{sourceId:source.id,targetId:target.id,goalId:goal.id,minimumMinor:351}),{code:'INVALID_SPLIT_PAIR'});
    await execute('setRule',artist,{sourceId:source.id,targetId:target.id,goalId:goal.id,minimumMinor:351});
    const before=await market.market(fan);
    assert.equal(before.wholeBird,'30');
    assert.equal(before.events.find(event=>event.id===source.id).split_event,'Session Two');
    assert.equal(before.events.find(event=>event.id===target.id).reserved_left,1);
    assert(!JSON.stringify(before).includes('Private room instructions'));

    const original=await execute('buy',fan,{issueId:source.id});
    assert.equal(original.birdCoins,10);
    assert.equal(original.creditMinor,5000);
    await assert.rejects(execute('list',fan,{serial:original.serial}),{code:'EVENT_RESALE_NOT_RELEASED'});
    await assert.rejects(execute('buy',buyer,{issueId:source.id}),{code:'EVENT_COIN_UNAVAILABLE'});
    await assert.rejects(execute('split',other,{serial:original.serial}),{code:'EVENT_NOT_FOUND'});
    await assert.rejects(execute('split',artist,{serial:original.serial}),{code:'EVENT_SPLIT_INELIGIBLE'});
    await coins.buyGift(fan.id,{goalId:goal.id,amountMinor:100,operationKey:randomUUID()});
    await assert.rejects(execute('split',artist,{serial:original.serial}),{code:'EVENT_SPLIT_INELIGIBLE'});
    const gift=await coins.buyGift(fan.id,{goalId:goal.id,amountMinor:251,operationKey:randomUUID()});
    assert.equal(gift.status,'funded');
    assert.equal((await market.market(fan)).coins[0].qualifies,true);
    assert.equal((await market.market(artist)).eligible[0].serial,original.serial);
    const split=await execute('split',artist,{serial:original.serial});
    await assert.rejects(execute('split',artist,{serial:original.serial}),{code:'EVENT_SPLIT_INELIGIBLE'});
    const splitTrace=await market.locate(split.serial);
    assert.equal(splitTrace.coin.source_serial,original.serial);
    assert.equal(splitTrace.coin.gift_goal_id,goal.id);
    assert(splitTrace.coin.contribution_ids.includes(gift.id));
    assert.deepEqual(splitTrace.movements.map(move=>move.kind),['issued','split']);
    assert.equal((await market.market(fan)).coins.length,2);
    assert.equal((await market.market(artist)).issues.find(issue=>issue.id===target.id).reserved_left,0);

    const listing=await execute('list',fan,{serial:split.serial});
    await assert.rejects(execute('claim',fan,{serial:split.serial}),{code:'EVENT_COIN_LISTED'});
    assert.equal((await market.market(buyer)).listings[0].price_bird,10);
    await assert.rejects(execute('buy',fan,{issueId:target.id,listingId:listing.listingId}),{code:'EVENT_SELF_TRADE'});
    const offer={issueId:target.id,listingId:listing.listingId,operationKey:randomUUID()};
    const [fill,retry]=await Promise.all([market.buy(buyer.id,offer),market.buy(buyer.id,offer)]);
    assert.equal(retry.id,fill.id);
    assert.equal(fill.birdCoins,10);
    assert.equal(fill.creditMinor,6000);
    await assert.rejects(execute('buy',buyer,{issueId:target.id,listingId:listing.listingId}),{code:'EVENT_COIN_UNAVAILABLE'});
    assert.equal((await coins.wallet(artist.id)).birdBeeGiftValueMinor,5000);
    assert.equal((await coins.wallet(fan.id)).birdBeeGiftValueMinor,15649);
    assert.equal((await coins.wallet(buyer.id)).birdBeeGiftValueMinor,9000);
    assert.equal((await market.market(fan)).coins[0].serial,original.serial);
    assert((await market.market(fan)).alerts.some(alert=>alert.type==='coin.event.resale.completed' && alert.detail.direction==='sell'));
    assert.equal((await market.market(buyer)).events.find(event=>event.id===target.id).completed_resales,1);
    assert(!JSON.stringify(await market.market(fan)).includes('Private room instructions'));

    await assert.rejects(execute('claim',fan,{serial:split.serial}),{code:'EVENT_NOT_FOUND'});
    const claim=await execute('claim',buyer,{serial:split.serial});
    assert.equal(claim.accessDetails,'Private room instructions B');
    await assert.rejects(execute('list',buyer,{serial:split.serial}),{code:'EVENT_ACCESS_CLAIMED'});
    const trace=await market.locate(split.serial);
    assert.deepEqual(trace.movements.map(move=>move.kind),['issued','split','resale','claimed']);
    assert.equal(trace.coin.holder_id,buyer.id);
    for (const [reference,holder] of [[original.id,artist.id],[fill.id,fan.id]]) {
      const path=(await traceCoinFlow(db,reference)).movements.entries;
      assert.equal(path.length,10);
      assert(path.every(move=>move.kind==='event_payment' && move.to_holder_id===holder));
      assert.equal((await locateCoin(db,path[0].serial)).source_order_id,inventory.id);
    }
    const balance=await coins.reconcile();
    assert.equal(balance.balanced,true);
    assert.equal(balance.registeredEventSerials,'3');
    await db.query('UPDATE arhc_event_units SET holder_id=$1 WHERE serial=$2',[artist.id,split.serial]);
    const drift=await coins.reconcile();
    assert.equal(drift.balanced,false);
    assert(drift.issues.some(issue=>issue.area==='event_custody' && issue.reference===`E${split.serial}`));
  } finally {
    await db?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
