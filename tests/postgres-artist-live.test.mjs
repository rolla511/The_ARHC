import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPostgresAccounts } from '../modules/postgres-accounts.mjs';
import { createArtistLive } from '../modules/postgres-artist-live.mjs';

test('PostgreSQL assigns three camera slots, shares layout and enforces ownership',{
  skip:!process.env.ARHC_TEST_DATABASE_URL
},async()=>{
  const {Pool}=await import('pg');
  const schema=`arhc_live_test_${randomUUID().replaceAll('-','')}`;
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    let now=Date.parse('2026-11-21T12:00:00Z');
    const clock=()=>new Date(now);
    const accounts=createPostgresAccounts({getPool:async()=>db,clock});
    const removed=[],ended=[],issued=[];
    const live=createArtistLive({getPool:()=>accounts.initialize(),clock,media:{enabled:true,
      token:async input=>{issued.push(input);return {url:'wss://stream.example.test',token:`test-${input.identity}`};},
      removeCamera:async (...args)=>removed.push(args),end:async room=>ended.push(room)}});

    const password='live studio fixture password';
    async function member(username,role,{paid=true}={}) {
      const result=await accounts.signup({username,email:`${username}@example.test`,role,tier:role==='artist'?'paid':'free',period:'month',
        password,passwordConfirm:password,termsAccepted:true});
      if (paid) await db.query("UPDATE arhc_accounts SET membership_tier='paid',paid_until=$2 WHERE id=$1",
        [result.account.id,new Date(now+86400000)]);
      return accounts.authenticate(result.token);
    }
    const artist=await member('studio_artist','artist');
    const viewer=await member('live_viewer','fan');
    const free=await member('free_viewer','fan',{paid:false});
    const other=await member('other_artist','artist');
    const devices=[artist];
    for (let slot=0;slot<3;slot++) devices.push(await accounts.signin({username:'studio_artist',password}));

    await assert.rejects(live.connectCamera(viewer.account,viewer.token),{code:'ACTIVE_ARTIST_REQUIRED'});
    await assert.rejects(live.viewerStatus(free.account,artist.account.username),{code:'LIVE_MEMBERSHIP_REQUIRED'});
    assert.deepEqual((await live.studioStatus(artist.account,artist.token)).slots,[]);
    const attempts=await Promise.allSettled(devices.map(device=>live.connectCamera(device.account,device.token)));
    const accepted=attempts.flatMap((result,index)=>result.status==='fulfilled'?[{...result.value,device:devices[index]}]:[]);
    const rejectedIndex=attempts.findIndex(result=>result.status==='rejected');
    assert.deepEqual(accepted.map(result=>result.mySlot).sort(),[1,2,3]);
    assert.equal(attempts[rejectedIndex].reason.code,'CAMERAS_FULL');
    assert.equal(new Set(accepted.map(result=>result.broadcastId)).size,1);
    const {broadcastId}=accepted[0];
    const slotTwo=accepted.find(item=>item.mySlot===2);
    assert.equal((await live.connectCamera(slotTwo.device.account,slotTwo.device.token)).mySlot,2);
    await assert.rejects(live.saveLayout(other.account,{broadcastId,layout:'rotate',rotationSeconds:9}),{code:'BROADCAST_CHANGED'});
    await live.saveLayout(artist.account,{broadcastId,layout:'rotate',rotationSeconds:9});
    const state=await live.viewerStatus(viewer.account,artist.account.username);
    assert.deepEqual(state.slots,[1,2,3]);
    assert.equal(state.layout,'rotate');
    assert.equal(state.rotationSeconds,9);
    await live.join(viewer.account,{artist:artist.account.username,broadcastId});
    assert(issued.at(-1).identity.startsWith('viewer-'));
    assert.equal(issued.at(-1).slot,undefined);

    const waiting=devices[rejectedIndex];
    assert.equal((await live.releaseCamera(waiting.account,waiting.token,broadcastId)).released,false);
    await live.releaseCamera(slotTwo.device.account,slotTwo.device.token,broadcastId);
    assert.equal(removed.at(-1)[1],2);
    assert.equal((await live.connectCamera(waiting.account,waiting.token)).mySlot,2);
    now+=120000;
    await live.renewCamera(waiting.account,waiting.token,broadcastId);
    now+=40000;
    await live.cleanup();
    assert.deepEqual((await live.viewerStatus(viewer.account,artist.account.username)).slots,[2]);
    assert.deepEqual(removed.slice(-2).map(([,slot])=>slot),[1,3]);

    await live.endBroadcast(artist.account,broadcastId);
    assert.equal(ended[0],`arhc-broadcast-${broadcastId}`);
    await assert.rejects(live.join(viewer.account,{artist:artist.account.username,broadcastId}),{code:'BROADCAST_CHANGED'});
    assert.notEqual((await live.connectCamera(artist.account,artist.token)).broadcastId,broadcastId);
    await accounts.setStanding(artist.account.username,'suspended');
    await live.cleanup();
    assert.equal(ended.length,2);
  } finally {if (db) await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
