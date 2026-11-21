import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresAccounts } from "../modules/postgres-accounts.mjs";

// Deliberately never run database tests against the production DATABASE_URL.
test("PostgreSQL account lifecycle, uniqueness, retention, and payment idempotency",{skip:!process.env.ARHC_TEST_DATABASE_URL},async t=>{
  const { Pool }=await import("pg");
  const schema="arhc_test_"+randomUUID().replaceAll("-","");
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    let now=new Date("2026-11-18T12:00:00Z");
    const service=createPostgresAccounts({getPool:async()=>db,clock:()=>new Date(now)});
    const body=username=>({username,email:`${username}@example.com`,displayName:username,role:"fan",tier:"free",password:"a long secret password",passwordConfirm:"a long secret password",termsAccepted:true});
    let first;
    await t.test("concurrent signup has exactly one normalized username winner",async()=>{
      const results=await Promise.allSettled([service.signup(body("Fan_A")),service.signup(body("fan_a"))]);
      assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
      assert.equal(results.find(r=>r.status==="rejected").reason.code,"USERNAME_TAKEN");
      first=results.find(r=>r.status==="fulfilled").value;
      assert.equal(first.account.username,"fan_a");
      assert.equal(first.account.membership.freeExpiresAt.toISOString(),"2026-11-25T12:00:00.000Z");
    });
    await t.test("profile isolation, password checks, and suspension",async()=>{
      const second=await service.signup(body("fan_b"));
      await service.updateProfile(second.account.id,{displayName:"Fan B",bio:"My music"});
      const a=await service.authenticate(first.token);assert.deepEqual(a.account.profile,{});
      await assert.rejects(service.signin({username:"fan_a",password:"wrong password"}),e=>e.code==="INVALID_CREDENTIALS");
      await service.setStanding("fan_b","suspended");assert.equal(await service.authenticate(second.token),null);
      await assert.rejects(service.signin({username:"fan_b",password:body("x").password}),e=>e.code==="ACCOUNT_NOT_IN_GOOD_STANDING");
      await service.setStanding("fan_b","good_standing");assert((await service.signin({username:"fan_b",password:body("x").password})).token);
    });
    let paid;
    await t.test("operator credentials create sessions that cannot authenticate as members",async()=>{
      const separate=await service.signin({username:"fan_a",password:body("x").password},'operator');
      assert.equal(await service.authenticate(separate.token),null);
      assert.equal((await service.authenticate(separate.token,'operator')).account.id,first.account.id);
      assert.equal(await service.authenticate(first.token,'operator'),null);
      await service.signout(separate.token,'operator');
      assert.equal(await service.authenticate(separate.token,'operator'),null);
    });
    await t.test("paid choice alone is free until server-verified payment",async()=>{
      paid=await service.signup({...body("paid_fan"),tier:"paid",period:"month"});
      assert.equal(paid.account.membership.tier,"free");
      assert.equal(paid.account.permissions.coinTrade,false);
      await assert.rejects(service.createCheckout(paid.account,"month",{}),e=>e.code==="MEMBERSHIP_PRICE_NOT_SET");
      await db.query("UPDATE arhc_membership_plans SET amount=12 WHERE role='fan' AND period='month'");
      await service.createCheckout(paid.account,"month",{createOrder:async()=>({id:"order-1",approvalUrl:"https://example.com"})});
      await assert.rejects(service.captureCheckout(first.account.id,"order-1",{}),e=>e.code==="ORDER_NOT_FOUND");
      const bad={id:"capture-1",status:"COMPLETED",amount:{value:"1.00",currency_code:"USD"}};
      await assert.rejects(service.applyMembershipCapture("order-1",bad),e=>e.code==="PAYMENT_AMOUNT_MISMATCH");
      const capture={...bad,amount:{value:"12.00",currency_code:"USD"}};
      const active=await service.applyMembershipCapture("order-1",capture);
      const duplicate=await service.applyMembershipCapture("order-1",capture);
      assert.equal(active.membership.tier,"paid");assert.equal(active.permissions.coinTrade,true);
      assert.equal(active.membership.paidUntil.toISOString(),duplicate.membership.paidUntil.toISOString());
      paid=await service.authenticate(paid.token);
    });
    await t.test("seven days is fixed, free data is deleted, paid profiles survive",async()=>{
      now=new Date("2026-11-24T12:00:00Z");assert(await service.authenticate(first.token));
      now=new Date("2026-11-25T12:00:00Z");
      const result=await service.purgeExpiredFreeAccounts();assert.equal(result.deleted,2);
      assert.equal(await service.authenticate(first.token),null);
      const {rows}=await db.query("SELECT * FROM arhc_accounts");assert.equal(rows.length,1);assert.equal(rows[0].username,"paid_fan");
      const events=await db.query("SELECT COUNT(*)::int AS count FROM arhc_account_events WHERE account_id=$1",[first.account.id]);assert.equal(events.rows[0].count,0);
      assert(await service.authenticate(paid.token));
      now=new Date("2027-01-18T12:00:00Z");await service.purgeExpiredFreeAccounts();
      const login=await service.signin({username:"paid_fan",password:body("x").password});
      assert.equal(login.account.membership.profileRetention,"long_term");assert.equal(login.account.permissions.coinTrade,false);
      // Expired free usernames are available again after the data is deleted.
      assert.equal((await service.signup(body("fan_a"))).account.username,"fan_a");
    });
  } finally {if(db)await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
