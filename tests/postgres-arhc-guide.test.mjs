import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPostgresAccounts } from '../modules/postgres-accounts.mjs';
import { createArtistPages } from '../modules/postgres-artist-pages.mjs';
import { createPostgresGuide } from '../modules/postgres-arhc-guide.mjs';
import { createGuideHelp } from '../modules/arhc-guide.mjs';

test('ARHC Guide keeps artist goals private and gates aggregate insights and collaboration by eligibility and consent',{
  skip:!process.env.ARHC_TEST_DATABASE_URL
},async()=>{
  const {Pool}=await import('pg');
  const schema=`arhc_guide_test_${randomUUID().replaceAll('-','')}`;
  const admin=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL});
  let db;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    db=new Pool({connectionString:process.env.ARHC_TEST_DATABASE_URL,options:`-c search_path=${schema}`});
    const accounts=createPostgresAccounts({getPool:async()=>db});
    const pages=createArtistPages({getPool:()=>accounts.initialize()});
    let now=new Date('2026-11-21T04:55:00Z');
    const guide=createPostgresGuide({getPool:()=>pages.initialize(),help:{aiAvailable:false},clock:()=>now});

    const make=async(username,role)=>{
      await accounts.initialize();
      const id=randomUUID();
      const paid=role==='artist';
      await db.query(`INSERT INTO arhc_accounts(id,username,email,password_hash,display_name,role,
        membership_tier,requested_tier,paid_until,terms_version)
        VALUES($1,$2,$3,'unused',$2,$4,$5,$5,CASE WHEN $5='paid' THEN now()+interval '1 month' END,'test')`,
      [id,username,`${username}@example.test`,role,paid?'paid':'free']);
      return {id,username,role,membership:{active:paid,tier:paid?'paid':'free'}};
    };

    const artist=await make('guide_artist','artist');
    const peer=await make('guide_peer','artist');
    const genreMatch=await make('genre_match','artist');
    const fans=await Promise.all(Array.from({length:5},(_,i)=>make(`guide_fan_${i}`,'fan')));
    const publish=(member,genre,action='publish')=>pages.save(member,{action,headline:'My work',genres:[genre]});
    await publish(artist,'Soul');
    await publish(peer,'Rock');
    await publish(genreMatch,'soul');

    const firstPlan={focus:'live',goal:'Play a three-song private showcase',timeZone:'America/New_York',collaborationType:'live'};
    const peerPlan={focus:'release',goal:'Finish a private mix',timeZone:'UTC',collaborationType:'production'};
    assert(!('plan' in await guide.dashboard(fans[0])));
    await assert.rejects(guide.savePlan(fans[0],firstPlan),{code:'ARTIST_REQUIRED'});
    await assert.rejects(guide.savePlan(artist,{...firstPlan,timeZone:'Mars/Olympus'}),{code:'GUIDE_TIME_ZONE'});
    await assert.rejects(guide.feedback(artist,peer.username),{code:'FAN_REQUIRED'});
    assert.deepEqual(await guide.feedback(fans[0],artist.username),{follows:false,shareOverlap:false,rating:null});
    await assert.rejects(guide.feedback(fans[0],artist.username,{follows:false,shareOverlap:true,rating:1}),{code:'GUIDE_FEEDBACK_VALUE'});
    await assert.rejects(guide.feedback(fans[0],artist.username,{follows:false,shareOverlap:false,rating:6}),{code:'GUIDE_FEEDBACK_VALUE'});
    const started=await guide.savePlan(artist,firstPlan);
    assert.equal(started.plan.goal,firstPlan.goal);
    assert.equal(started.day,'2026-11-20');
    assert.equal(started.tasks.length,3);
    const item={day:started.day,taskId:started.tasks[0].id,done:true};
    await guide.setTask(artist,item);
    await guide.setTask(artist,item);
    assert.equal((await guide.dashboard(artist)).tasks.filter(task=>task.done).length,1);
    await guide.setTask(artist,{...item,done:false});
    assert.equal((await guide.dashboard(artist)).tasks[0].done,false);
    await assert.rejects(guide.setTask(peer,item),{code:'GUIDE_TASK_CHANGED'});
    now=new Date('2026-11-21T05:05:00Z');
    await assert.rejects(guide.setTask(artist,item),{code:'GUIDE_TASK_CHANGED'});
    assert.equal((await guide.dashboard(artist)).day,'2026-11-21');
    assert.notEqual((await guide.dashboard(artist)).tasks[0].id,item.taskId);
    await guide.savePlan(peer,peerPlan);
    await guide.savePlan(genreMatch,peerPlan);
    assert.deepEqual((await guide.dashboard(artist)).matches.map(match=>match.username),[genreMatch.username]);

    const submit=(fan,member,shareOverlap,rating=null)=>guide.feedback(fan,member.username,{follows:true,shareOverlap,rating});
    for (const [index,fan] of fans.entries()) {
      await submit(fan,artist,true,index+1);
      await submit(fan,peer,index<4,4);
    }
    const below=await guide.dashboard(artist);
    assert.deepEqual(below.audience,{followerBand:'5–9',ratingBand:'5–9',averageRating:3});
    assert.deepEqual(below.matches.map(match=>match.username),[genreMatch.username]);
    await submit(fans[4],peer,true,4);
    const dashboard=await guide.dashboard(artist);
    const match=dashboard.matches[0];
    assert.equal(match.username,peer.username);
    assert.equal(match.overlapBand,'5–9');
    assert.deepEqual(match.audience,{followerBand:'5–9',ratingBand:'5–9',averageRating:4});
    assert(!JSON.stringify(dashboard).includes(peerPlan.goal));
    for (const fan of fans) assert(!JSON.stringify(dashboard).includes(fan.username) && !JSON.stringify(dashboard).includes(fan.id));
    await submit(fans[4],peer,true,null);
    assert.equal((await guide.dashboard(artist)).matches[0].audience.averageRating,null);

    await db.query("UPDATE arhc_accounts SET free_expires_at=now()-interval '1 day' WHERE id=$1",[fans[4].id]);
    const afterExpiry=await guide.dashboard(artist);
    assert.deepEqual(afterExpiry.audience,{followerBand:null,ratingBand:null,averageRating:null});
    assert.deepEqual(afterExpiry.matches.map(match=>match.username),[genreMatch.username]);
    await publish(genreMatch,'soul','unpublish');
    assert.deepEqual((await guide.dashboard(artist)).matches,[]);
    await assert.rejects(guide.feedback(fans[0],genreMatch.username),{code:'ARTIST_PAGE_NOT_FOUND'});

    const requests=[];
    const ai=createPostgresGuide({getPool:()=>pages.initialize(),clock:()=>now,aiLimits:{member:3,platform:4},
      help:createGuideHelp({apiKey:'mock-key',fetchResponse:async (url,request)=>{
        assert.equal(url,'https://api.openai.com/v1/responses');
        const payload=JSON.parse(request.body);
        requests.push(payload);
        return Response.json({output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'Rehearse your set.'}]}]});
      }})});
    assert.equal((await ai.dashboard(artist)).aiDailyLimit,3);
    const question={question:'How should I rehearse for a live show?',useAI:true,focus:'live',goal:firstPlan.goal};
    assert.equal((await ai.ask(artist,{...question,useAI:false})).source,'guide');
    const planQuestion={question:'Create a plan to book a live show',useAI:false};
    assert.deepEqual((await ai.ask(artist,planQuestion)).preparedAction,{type:'review-plan',focus:'live'});
    assert.equal((await ai.ask(fans[0],planQuestion)).preparedAction,null);
    assert.equal((await ai.dashboard(artist)).plan.goal,firstPlan.goal);
    const attempts=await Promise.all(Array.from({length:5},()=>ai.ask(artist,question)));
    assert.equal(attempts.filter(result=>result.source==='openai').length,3);
    assert.equal(attempts.filter(result=>result.aiLimit==='member').length,2);
    assert.deepEqual(attempts.filter(result=>result.source==='openai').map(result=>result.aiRemaining).sort(),[0,1,2]);
    assert.equal((await ai.ask(fans[0],question)).aiRemaining,2);
    assert.equal((await ai.ask(fans[1],question)).aiLimit,'platform');
    assert.equal(requests.length,4);
    for (const payload of requests) {
      assert.equal(payload.input,question.question);
      assert.equal(payload.store,false);
      assert.equal(payload.max_output_tokens,500);
      assert(!JSON.stringify(payload).includes(firstPlan.goal));
      assert(!JSON.stringify(payload).includes(artist.id));
    }
    assert.match(requests[0].instructions,/Book or build a live show/);
    assert.doesNotMatch(requests[3].instructions,/The member selected this broad goal/);
    now=new Date('2026-11-22T00:00:00Z');
    assert.equal((await ai.ask(artist,question)).aiRemaining,2);
  } finally {
    await db?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
