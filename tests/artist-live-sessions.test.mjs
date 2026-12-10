import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {accountSessionHash,tokenHash} from '../modules/account-security.mjs';
import {createAccountRoutes} from '../modules/account-routes.mjs';
import {createArtistLive} from '../modules/postgres-artist-live.mjs';

test('account session hashes keep bearer and operator sessions separate from legacy sessions',()=>{
  const token='a'.repeat(64);
  assert.equal(accountSessionHash(token),tokenHash(token));
  assert.equal(accountSessionHash(token,'member'),tokenHash(token));
  assert.equal(accountSessionHash(token,'direct'),tokenHash(`direct:${token}`));
  assert.equal(accountSessionHash(token,'operator'),tokenHash(`operator:${token}`));
  assert.equal(new Set([undefined,'direct','operator'].map(scope=>accountSessionHash(token,scope))).size,3);
});

// This pool models the stored session and camera lease, and rejects unexpected
// queries. It never reads configuration or connects to an external database.
function liveFixture(scope) {
  const token='b'.repeat(64);
  const storedHash=tokenHash(scope==='direct'?`direct:${token}`:token);
  let now=Date.parse('2026-12-01T12:00:00Z');
  const sessionExpiry=now+3_600_000;
  const account={id:'fixture-artist',role:'artist',membership:{active:true}};
  const room={artist_id:account.id,broadcast_id:'fixture-broadcast',active:true,
    layout:'grid',rotation_seconds:12,rotation_started_at:new Date(now)};
  let camera;
  const removed=[];
  const result=rows=>({rows,rowCount:rows.length});
  const sameArtist=id=>id===account.id;
  const liveCamera=()=>camera && camera.lease_until>now && camera.session_hash===storedHash && sessionExpiry>now;
  const db={
    connect:async()=>db,release:()=>{},
    async query(statement,values=[]) {
      const sql=statement.trim().replace(/\s+/g,' ');
      if (['BEGIN','COMMIT','ROLLBACK'].includes(sql) || sql.startsWith('SELECT pg_advisory_xact_lock(') ||
        sql.startsWith('CREATE TABLE IF NOT EXISTS arhc_artist_broadcasts')) return result([]);
      if (sql.startsWith('SELECT role,membership_tier,status,paid_until FROM arhc_accounts')) {
        return result(sameArtist(values[0])?[{role:'artist',membership_tier:'paid',status:'good_standing',paid_until:new Date(sessionExpiry)}]:[]);
      }
      if (sql.startsWith('SELECT * FROM arhc_artist_broadcasts')) return result(sameArtist(values[0])?[room]:[]);
      if (sql.startsWith('SELECT 1 FROM arhc_account_sessions')) {
        return result(values[0]===storedHash && sameArtist(values[1]) && sessionExpiry>+values[2]?[{exists:1}]:[]);
      }
      if (sql.startsWith('SELECT c.slot FROM arhc_artist_camera_slots c JOIN')) {
        return result(sameArtist(values[0]) && liveCamera()?[{slot:camera.slot}]:[]);
      }
      if (sql.startsWith('SELECT c.slot FROM arhc_artist_camera_slots c WHERE')) {
        return result(camera && sameArtist(values[0]) && !liveCamera()?[{slot:camera.slot}]:[]);
      }
      if (sql.startsWith('SELECT slot,session_hash FROM arhc_artist_camera_slots')) {
        return result(camera && sameArtist(values[0])?[{slot:camera.slot,session_hash:camera.session_hash}]:[]);
      }
      if (sql.startsWith('INSERT INTO arhc_artist_camera_slots')) {
        assert(sameArtist(values[0]));
        camera={slot:values[1],session_hash:values[2],lease_until:+values[3]};
        return result([]);
      }
      if (sql.startsWith('SELECT slot FROM arhc_artist_camera_slots WHERE')) {
        const matches=camera && sameArtist(values[0]) && camera.session_hash===values[1] &&
          (values.length<3 || camera.lease_until>+values[2]);
        return result(matches?[{slot:camera.slot}]:[]);
      }
      if (sql.startsWith('UPDATE arhc_artist_camera_slots c SET lease_until=')) {
        if (!liveCamera() || !sameArtist(values[0]) || camera.session_hash!==values[1]) return result([]);
        camera.lease_until=+values[3];
        return result([{slot:camera.slot}]);
      }
      if (sql.startsWith('DELETE FROM arhc_artist_camera_slots WHERE')) {
        if (camera && sameArtist(values[0]) && camera.slot===values[1]) camera=undefined;
        return result([]);
      }
      throw new Error(`Unexpected fixture query: ${sql}`);
    }
  };
  const live=createArtistLive({getPool:async()=>db,clock:()=>new Date(now),media:{enabled:true,
    token:async()=>({url:'wss://stream.example.test',token:'fixture-media-token'}),
    removeCamera:async(...args)=>removed.push(args)}});
  return {account,token,live,removed,advance:milliseconds=>{now+=milliseconds;}};
}

async function verifyCameraLifecycle({status,connect,heartbeat,release,advance,removed}) {
  assert.equal((await status()).mySlot,null);
  const connected=await connect();
  assert.equal(connected.mySlot,1);
  assert.deepEqual(connected.slots,[1]);
  assert.equal((await status()).mySlot,1);
  advance(120_000);
  assert.equal((await heartbeat(connected.broadcastId)).mySlot,1);
  // The initial lease would have expired; a successful heartbeat keeps it live.
  advance(40_000);
  assert.equal((await status()).mySlot,1);
  assert.deepEqual(await release(connected.broadcastId),{released:true});
  assert.deepEqual(removed,[['arhc-broadcast-fixture-broadcast',1]]);
  const released=await status();
  assert.equal(released.mySlot,null);
  assert.deepEqual(released.slots,[]);
}

test('bearer-authenticated camera routes use the stored direct session for the full camera lifecycle',async()=>{
  const fixture=liveFixture('direct');
  const handle=createAccountRoutes({live:fixture.live,accounts:{authenticate:async(token,scope)=>{
    assert.equal(scope,'direct');
    return token===fixture.token?{account:fixture.account,token}:null;
  }}});
  async function request(method,path,body={}) {
    const req=Readable.from(method==='POST'?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(req,{method,headers:{authorization:`Bearer ${fixture.token}`,'content-type':'application/json'},socket:{}});
    let status,payload;
    const response={writeHead:code=>{status=code;},end:value=>{payload=JSON.parse(value);}};
    assert.equal(await handle(req,response,new URL(path,'https://backend.example.test')),true);
    assert.equal(status,200,JSON.stringify(payload));
    return payload;
  }
  await verifyCameraLifecycle({...fixture,
    status:()=>request('GET','/api/account/live/status'),
    connect:()=>request('POST','/api/account/live/camera'),
    heartbeat:broadcastId=>request('POST','/api/account/live/heartbeat',{broadcastId}),
    release:broadcastId=>request('POST','/api/account/live/release',{broadcastId})});
});

test('legacy unscoped camera callers retain their existing session hash',async()=>{
  const fixture=liveFixture();
  const {live,account,token}=fixture;
  await verifyCameraLifecycle({...fixture,
    status:()=>live.studioStatus(account,token),connect:()=>live.connectCamera(account,token),
    heartbeat:broadcastId=>live.renewCamera(account,token,broadcastId),
    release:broadcastId=>live.releaseCamera(account,token,broadcastId)});
});
