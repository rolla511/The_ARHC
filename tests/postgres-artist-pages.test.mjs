import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPostgresAccounts } from '../modules/postgres-accounts.mjs';
import { createArtistPages } from '../modules/postgres-artist-pages.mjs';

test('artist drafts stay private, and publishing requires verified paid membership',{
  skip:!process.env.ARHC_TEST_DATABASE_URL
},async()=>{
  const {Pool}=await import('pg');
  const schema=`arhc_pages_test_${randomUUID().replaceAll('-','')}`;
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    const accounts=createPostgresAccounts({getPool:async()=>db});
    const pages=createArtistPages({getPool:()=>accounts.initialize()});
    const password='artist editor test password';
    const signup=(username,role)=>accounts.signup({username,role,tier:role==='artist'?'paid':'free',period:'month',
      email:`${username}@example.test`,password,passwordConfirm:password,termsAccepted:true});
    const artist=await signup('test_artist','artist');
    const another=await signup('other_artist','artist');
    const fan=await signup('fan_reader','fan');
    const first={headline:'Original set',bio:'A public bio',genres:['Soul','Hip hop'],website:'https://example.test'};

    await assert.rejects(pages.editor(fan.account),{code:'ARTIST_REQUIRED'});
    assert.equal((await pages.editor(artist.account)).canPublish,false);
    await pages.save(artist.account,{...first,action:'save'});
    await assert.rejects(pages.save(artist.account,{...first,action:'publish'}),{code:'ARTIST_PAYMENT_REQUIRED'});
    await assert.rejects(pages.page('test_artist'),{code:'ARTIST_PAGE_NOT_FOUND'});
    assert.deepEqual(await pages.directory(),[]);
    assert.equal((await pages.editor(another.account)).draft.headline,'');

    await db.query("UPDATE arhc_membership_plans SET amount=10 WHERE role='artist' AND period='month'");
    const provider={createOrder:async()=>({id:'test-order',approvalUrl:'https://example.test'}),captureOrder:async()=>({
      id:'test-capture',status:'COMPLETED',amount:{value:'10.00',currency_code:'USD'}
    })};
    await accounts.createCheckout(artist.account,'month',provider);
    const active=await accounts.captureCheckout(artist.account.id,'test-order',provider);
    await assert.rejects(pages.save(active,{...first,website:'javascript:void(0)',action:'publish'}),{code:'ARTIST_PAGE_URL'});
    const published=await pages.save(active,{...first,action:'publish',artistId:another.account.id});
    assert(published.publishedAt);
    const publicPage=await pages.page('Test_Artist');
    assert.equal(publicPage.content.headline,first.headline);
    assert.deepEqual(Object.keys(publicPage).sort(),['content','displayName','username']);
    assert.deepEqual((await pages.directory()).map(entry=>entry.username),['test_artist']);

    await pages.save(active,{...first,headline:'Still a draft',action:'save'});
    assert.equal((await pages.page('test_artist')).content.headline,first.headline);
    await db.query('UPDATE arhc_accounts SET paid_until=NOW()-INTERVAL \'1 minute\' WHERE id=$1',[artist.account.id]);
    await assert.rejects(pages.page('test_artist'),{code:'ARTIST_PAGE_NOT_FOUND'});
    await assert.rejects(pages.save(active,{...first,action:'publish'}),{code:'ARTIST_PAYMENT_REQUIRED'});
    const unpublished=await pages.save(active,{action:'unpublish'});
    assert.equal(unpublished.publishedAt,null);
    assert.equal(unpublished.draft.headline,'Still a draft');
  } finally {if (db) await db.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
