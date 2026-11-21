import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { planDisbursement, watchCoinLocation } from "../modules/postgres-coin-tracking.mjs";

test('ARC disbursement blocks preserve the exact coin count and position', () => {
  assert.deepEqual(planDisbursement(1000000), [{ position: 1, quantity: 1000000, prefix: 'M' }]);
  assert.deepEqual(planDisbursement(111107), [
    { position: 1, quantity: 100000, prefix: 'HK' },
    { position: 100001, quantity: 10000, prefix: 'KK' },
    { position: 110001, quantity: 1000, prefix: 'K' },
    { position: 111001, quantity: 100, prefix: 'H' },
    { position: 111101, quantity: 7, prefix: null }
  ]);
  assert.deepEqual(planDisbursement(2), [{ position: 1, quantity: 2, prefix: null }]);
});

test('coin locator refreshes after a change during its first read and suppresses unchanged snapshots', {timeout:2000}, async () => {
  const client=new EventEmitter();
  const controller=new AbortController();
  const current={serial:'7',location:'wallet',holder_id:'artist'};
  const signalChange=schema=>client.emit('notification',{channel:'arhc_coin_locations_changed',payload:schema});
  let listening=false;
  let reads=0;
  client.query=async sql=>{
    if (sql.startsWith('SELECT current_schema()')) return {rows:[{schema:'arc_test'}]};
    if (sql.startsWith('LISTEN ')) { listening=true;return {rows:[]}; }
    assert(listening);
    reads++;
    const observed={...current};
    if (reads===1) {
      current.holder_id='fan';
      signalChange('arc_test');
    }
    return {rows:[observed]};
  };
  const updates=[];
  const watch=watchCoinLocation(client,'7',update=>updates.push(update.coin.holder_id),{signal:controller.signal});
  try {
    await setImmediate();
    assert.deepEqual(updates,['artist','fan']);
    signalChange('another_schema');
    await setImmediate();
    assert.equal(reads,2);
    signalChange('arc_test');
    await setImmediate();
    assert.equal(reads,3);
    assert.deepEqual(updates,['artist','fan']);
  } finally {
    controller.abort();
    await watch;
  }
  assert.equal(client.listenerCount('notification'),0);
});
