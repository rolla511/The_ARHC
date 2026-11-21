import { randomUUID } from "node:crypto";
import { coins, databasePool } from "../arhc-server.mjs";
import { coinTrackingSummary, listCoinDisbursements, coinLocation, traceCoin, traceCoinFlow, watchCoinLocation } from "../modules/postgres-coin-tracking.mjs";
import { reconcileCoinStorage } from "../modules/postgres-coin-reconciliation.mjs";
import { normalizeUsername } from "../modules/account-security.mjs";

try {
  const [command,...args]=process.argv.slice(2);
  await coins.initialize();
  const db=await databasePool();
  if(command==="price") {
    const [coin,value]=args;
    if(!["lion_crown","bird_bee"].includes(coin) || !/^\d{1,6}(\.\d{1,2})?$/.test(value || ""))throw Error("Usage: npm run coins -- price <lion_crown|bird_bee> <USD_PRICE>");
    const minor=Math.round(Number(value)*100);
    if(!minor || (coin==='lion_crown' && minor%2))throw Error("Use a positive price; Lion and Crown must divide exactly in half in cents.");
    await db.query("UPDATE arhc_coin_prices SET price_minor=$2 WHERE coin=$1",[coin,minor]);
    console.log({coin,priceMinor:minor,currency:"USD"});
  } else if(command==="reward") {
    const [name,value,category="other"]=args;
    if(!String(name || "").trim() || !/^\d{1,6}(\.\d{1,2})?$/.test(value || "") || Number(value)<=0)throw Error('Usage: npm run coins -- reward "Gift/reward name" <USD_EQUIVALENT_VALUE>');
    const id=randomUUID();
    if(!["travel","cars","jewelry","artist_access","collaboration","other"].includes(category))throw Error("Choose travel, cars, jewelry, artist_access, collaboration, or other.");
    await db.query("INSERT INTO arhc_coin_reward_catalog(id,name,price_minor,category) VALUES($1,$2,$3,$4)",[id,name.trim().slice(0,120),Math.round(Number(value)*100),category]);
    console.log({id,name});
  } else if (command==="operator-grant" || command==="operator-revoke") {
    const username=normalizeUsername(args[0]);
    const granted=command==="operator-grant";
    const { rows: [account] }=await db.query('SELECT id FROM arhc_accounts WHERE username=$1',[username]);
    if (!account) throw Error("ARC account was not found.");
    if (granted) await db.query('INSERT INTO arhc_coin_operators(account_id) VALUES($1) ON CONFLICT DO NOTHING',[account.id]);
    else await db.query('DELETE FROM arhc_coin_operators WHERE account_id=$1',[account.id]);
    console.log(JSON.stringify({username,coinOperator:granted}));
  } else if(command==="redemption") {
    const [id,status,reference]=args;
    console.log(await coins.settleRedemption(id,status,reference));
  } else if(command==="fulfill") {
    console.log(await coins.fulfillGift(args[0],args[1]));
  } else if(command==="pending") {
    const redemptions=await db.query("SELECT id,artist_id,cash_value_minor,status FROM arhc_coin_redemptions WHERE status='pending_review' ORDER BY created_at");
    const gifts=await db.query("SELECT id,artist_id,reward_name,value_minor,status FROM arhc_coin_gifts WHERE status='pending_fulfillment' ORDER BY created_at");
    console.log({redemptions:redemptions.rows,gifts:gifts.rows});
  } else if (command==="track-live") {
    const client=await db.connect();
    const controller=new AbortController();
    const stop=()=>controller.abort();
    process.once("SIGINT",stop);
    process.once("SIGTERM",stop);
    try {
      await watchCoinLocation(client,args[0],location=>console.log(JSON.stringify(location)),{signal:controller.signal});
    } finally {
      process.off("SIGINT",stop);
      process.off("SIGTERM",stop);
      client.release(true);
    }
  } else if (command?.startsWith("track-")) {
    const client=await db.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      let report;
      if (command==="track-summary") report=await coinTrackingSummary(client);
      else if (command==="track-reconcile") {
        report=await reconcileCoinStorage(client);
        if (!report.balanced) process.exitCode=2;
      }
      else if (command==="track-disbursements") report=await listCoinDisbursements(client,args[0]);
      else if (command==="track-location") report=await coinLocation(client,args[0],args[1]);
      else if (command==="track-coin") report=await traceCoin(client,args[0],args[1]);
      else if (command==="track-flow" || command==="track-group") report=await traceCoinFlow(client,args[0],args[1],command==="track-group");
      else throw Error("Choose track-summary, track-reconcile, track-disbursements, track-location, track-coin, track-live, track-flow, or track-group.");
      await client.query("COMMIT");
      console.log(JSON.stringify(report,null,2));
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  } else throw Error("Usage: npm run coins -- <price|reward|operator-grant|operator-revoke|redemption|fulfill|pending|track-summary|track-reconcile|track-disbursements|track-location|track-coin|track-live|track-flow|track-group> ...");
} catch(error) {console.error(error.message);process.exitCode=1;}
finally {const db=await databasePool();if(db)await db.end();}
