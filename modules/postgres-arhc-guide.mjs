import { AccountError, normalizeUsername, tokenHash } from './account-security.mjs';
import { GOALS, COLLABORATIONS, GUIDE_TOPICS, GUIDE_AI_LIMITS, planDay, dailyTasks, cohortBand } from './arhc-guide.mjs';
import { publicArtistFilter } from './postgres-artist-pages.mjs';

const schema = `
CREATE TABLE IF NOT EXISTS arhc_artist_guide_plans (
  artist_id UUID PRIMARY KEY REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  focus TEXT NOT NULL CHECK (focus IN ('release','live','audience','collaboration')),
  goal TEXT NOT NULL CHECK (length(goal) BETWEEN 1 AND 400),
  time_zone TEXT NOT NULL,
  started_on DATE NOT NULL,
  collaboration_type TEXT CHECK (collaboration_type IN ('any','feature','writing','live','production')),
  collaboration_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS arhc_artist_guide_collaborators_idx
  ON arhc_artist_guide_plans(collaboration_at DESC,artist_id) WHERE collaboration_type IS NOT NULL;
CREATE TABLE IF NOT EXISTS arhc_artist_guide_tasks (
  artist_id UUID NOT NULL REFERENCES arhc_artist_guide_plans(artist_id) ON DELETE CASCADE,
  task_day DATE NOT NULL,
  task_key TEXT NOT NULL,
  PRIMARY KEY (artist_id,task_day,task_key)
);
CREATE TABLE IF NOT EXISTS arhc_artist_feedback (
  fan_id UUID NOT NULL REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  artist_id UUID NOT NULL REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  follows BOOLEAN NOT NULL,
  share_overlap BOOLEAN NOT NULL CHECK (NOT share_overlap OR follows),
  rating SMALLINT CHECK (rating BETWEEN 1 AND 5),
  CHECK (fan_id<>artist_id),
  PRIMARY KEY (fan_id,artist_id)
);
CREATE INDEX IF NOT EXISTS arhc_artist_feedback_artist_idx ON arhc_artist_feedback(artist_id,fan_id);
`;

const activeFan = `fan.role='fan' AND fan.status='good_standing' AND
  ((fan.membership_tier='free' AND fan.free_expires_at>statement_timestamp()) OR
    (fan.membership_tier='paid' AND fan.paid_until>statement_timestamp()))`;

function assertArtist(account) {
  if (account.role!=='artist') throw new AccountError(403,'ARTIST_REQUIRED','Sign in with an artist account to use the artist guide.');
}

function assertFan(account) {
  if (account.role!=='fan') throw new AccountError(403,'FAN_REQUIRED','Sign in with a fan account to follow or rate artists.');
  if (account.membership.tier==='paid' && !account.membership.active) {
    throw new AccountError(403,'ACTIVE_MEMBERSHIP_REQUIRED','Renew your membership to follow or rate artists.');
  }
}

function planInput(body) {
  const goal = typeof body.goal==='string' ? body.goal.trim() : '';
  if (typeof body.focus!=='string' || !Object.hasOwn(GOALS,body.focus) || !goal || goal.length>400) {
    throw new AccountError(400,'GUIDE_GOAL_REQUIRED','Pick a focus and enter a goal of up to 400 characters.');
  }
  if (body.collaborationType!==null && (typeof body.collaborationType!=='string' || !Object.hasOwn(COLLABORATIONS,body.collaborationType))) {
    throw new AccountError(400,'GUIDE_COLLABORATION_TYPE','Choose a collaboration type or turn off collaboration suggestions.');
  }
  let timeZone;
  try {
    if (typeof body.timeZone!=='string' || !/^[a-zA-Z][a-zA-Z0-9_+/-]{0,99}$/.test(body.timeZone)) throw new Error();
    timeZone = new Intl.DateTimeFormat('en',{timeZone:body.timeZone}).resolvedOptions().timeZone;
  } catch {
    throw new AccountError(400,'GUIDE_TIME_ZONE','Choose a valid time zone for your daily checklist.');
  }
  return {focus:body.focus,goal,timeZone,collaborationType:body.collaborationType};
}

const planView = row => row ? ({
  focus:row.focus, goal:row.goal, timeZone:row.time_zone, startedOn:row.started_on,
  collaborationType:row.collaboration_type
}) : null;

const feedbackView = row => ({follows:row?.follows ?? false, shareOverlap:row?.share_overlap ?? false, rating:row?.rating ?? null});

function audienceView(row) {
  return {
    followerBand:cohortBand(row?.followers ?? 0),
    ratingBand:cohortBand(row?.ratings ?? 0),
    averageRating:row?.average_rating == null ? null : Number(row.average_rating)
  };
}

const audienceSelect = `count(*) FILTER (WHERE f.follows) AS followers,
  count(f.rating) AS ratings,
  CASE WHEN count(f.rating)>=5 THEN round(avg(f.rating),1) END AS average_rating`;

export function createPostgresGuide({getPool, help, clock=()=>new Date(), aiLimits=GUIDE_AI_LIMITS}) {
  let ready;
  async function pool() {
    const db = await getPool();
    if (!db) throw new AccountError(503,'GUIDE_UNAVAILABLE','The artist guide is temporarily unavailable.');
    if (!ready) {
      ready = (async()=>{
        const client = await db.connect();
        try {
          await client.query('BEGIN');
          await client.query('SELECT pg_advisory_xact_lock(608413914)');
          await client.query(schema);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      })().catch(error=>{ ready=undefined; throw error; });
    }
    await ready;
    return db;
  }

  async function getPlan(db, artistId, lock=false) {
    const {rows:[row]} = await db.query(`SELECT *,started_on::text AS started_on FROM arhc_artist_guide_plans
      WHERE artist_id=$1${lock?' FOR UPDATE':''}`,[artistId]);
    return planView(row);
  }

  async function getTasks(db, artistId, plan) {
    if (!plan) return {day:null,tasks:[]};
    const day = planDay(plan.timeZone,clock());
    const {rows} = await db.query('SELECT task_key FROM arhc_artist_guide_tasks WHERE artist_id=$1 AND task_day=$2',[artistId,day]);
    const completed = new Set(rows.map(row=>row.task_key));
    const tasks = dailyTasks(plan.focus,plan.startedOn,day).map(task=>({...task,done:completed.has(task.id)}));
    return {day,tasks};
  }

  async function getAudience(db, artistId) {
    const {rows:[row]} = await db.query(`SELECT ${audienceSelect} FROM arhc_artist_feedback f
      JOIN arhc_accounts fan ON fan.id=f.fan_id WHERE f.artist_id=$1 AND ${activeFan}`,[artistId]);
    return audienceView(row);
  }

  async function getMatches(db, artistId, collaborationType) {
    if (!collaborationType) return [];
    const {rows} = await db.query(`
      WITH actor AS (
        SELECT p.published->'genres' AS genres FROM arhc_accounts a
        JOIN arhc_artist_pages p ON p.artist_id=a.id WHERE a.id=$1 AND ${publicArtistFilter}
      ), shared AS (
        SELECT theirs.artist_id,count(*) AS overlap
        FROM arhc_artist_feedback mine JOIN arhc_accounts fan ON fan.id=mine.fan_id
        JOIN arhc_artist_feedback theirs ON theirs.fan_id=mine.fan_id
        WHERE mine.artist_id=$1 AND theirs.artist_id<>$1
          AND mine.follows AND mine.share_overlap AND theirs.follows AND theirs.share_overlap AND ${activeFan}
        GROUP BY theirs.artist_id HAVING count(*)>=5
      ), matches AS (
        SELECT a.id, a.username, a.display_name AS "displayName", gp.collaboration_type AS "collaborationType",
          gp.collaboration_at AS "updatedAt", shared.overlap,
          EXISTS (SELECT 1 FROM actor
            CROSS JOIN LATERAL jsonb_array_elements_text(actor.genres) AS mine(genre)
            CROSS JOIN LATERAL jsonb_array_elements_text(p.published->'genres') AS theirs(genre)
            WHERE lower(mine.genre)=lower(theirs.genre)) AS "sharedGenre",
          (gp.collaboration_type=$2 OR gp.collaboration_type='any' OR $2='any') AS "compatibleType"
        FROM arhc_artist_guide_plans gp JOIN arhc_accounts a ON a.id=gp.artist_id
        JOIN arhc_artist_pages p ON p.artist_id=a.id LEFT JOIN shared ON shared.artist_id=a.id
        WHERE a.id<>$1 AND gp.collaboration_type IS NOT NULL AND ${publicArtistFilter}
        AND EXISTS (SELECT 1 FROM actor)
      )
      SELECT matches.*, audience.* FROM (
        SELECT * FROM matches WHERE overlap IS NOT NULL OR "sharedGenre" OR "compatibleType"
        ORDER BY (overlap IS NOT NULL) DESC,"sharedGenre" DESC,"compatibleType" DESC,"updatedAt" DESC,id LIMIT 12
      ) matches CROSS JOIN LATERAL (
        SELECT ${audienceSelect} FROM arhc_artist_feedback f JOIN arhc_accounts fan ON fan.id=f.fan_id
          WHERE f.artist_id=matches.id AND ${activeFan}
      ) audience
      ORDER BY (overlap IS NOT NULL) DESC,"sharedGenre" DESC,"compatibleType" DESC,"updatedAt" DESC,id
    `,[artistId,collaborationType]);
    return rows.map(({username,displayName,collaborationType,updatedAt,overlap,sharedGenre,compatibleType,...row})=>({
      username,displayName,collaborationType,updatedAt,overlapBand:cohortBand(overlap),
      sharedGenre,compatibleType,audience:audienceView(row)
    }));
  }

  async function dashboard(account) {
    const settings = {role:account.role,aiAvailable:help.aiAvailable,topics:GUIDE_TOPICS,
      ...(help.aiAvailable?{aiDailyLimit:aiLimits.member}:{})};
    if (account.role!=='artist') return settings;
    const db = await pool();
    const plan = await getPlan(db,account.id);
    const [checklist,audience,matches] = await Promise.all([
      getTasks(db,account.id,plan),getAudience(db,account.id),getMatches(db,account.id,plan?.collaborationType)
    ]);
    return {...settings,plan,...checklist,audience,matches,
      goals:Object.entries(GOALS).map(([id,{label,starter}])=>({id,label,starter})),collaborationTypes:COLLABORATIONS};
  }

  async function savePlan(account,body) {
    assertArtist(account);
    const plan = planInput(body);
    await (await pool()).query(`
      INSERT INTO arhc_artist_guide_plans(artist_id,focus,goal,time_zone,started_on,collaboration_type,collaboration_at)
      VALUES($1,$2,$3,$4,$5,$6::text,CASE WHEN $6::text IS NOT NULL THEN clock_timestamp() END)
      ON CONFLICT(artist_id) DO UPDATE SET focus=EXCLUDED.focus,goal=EXCLUDED.goal,time_zone=EXCLUDED.time_zone,
        started_on=CASE WHEN arhc_artist_guide_plans.focus<>EXCLUDED.focus THEN EXCLUDED.started_on ELSE arhc_artist_guide_plans.started_on END,
        collaboration_type=EXCLUDED.collaboration_type,
        collaboration_at=CASE WHEN EXCLUDED.collaboration_type IS NULL THEN NULL
          WHEN arhc_artist_guide_plans.collaboration_type IS DISTINCT FROM EXCLUDED.collaboration_type THEN clock_timestamp()
          ELSE arhc_artist_guide_plans.collaboration_at END
    `,[account.id,plan.focus,plan.goal,plan.timeZone,planDay(plan.timeZone,clock()),plan.collaborationType]);
    return dashboard(account);
  }

  async function setTask(account,body) {
    assertArtist(account);
    if (typeof body.done!=='boolean') throw new AccountError(400,'GUIDE_TASK_STATUS','Choose whether the task is complete.');
    const client = await (await pool()).connect();
    try {
      await client.query('BEGIN');
      const plan = await getPlan(client,account.id,true);
      const day = plan && planDay(plan.timeZone,clock());
      if (!plan || body.day!==day || !dailyTasks(plan.focus,plan.startedOn,day).some(task=>task.id===body.taskId)) {
        throw new AccountError(409,'GUIDE_TASK_CHANGED','Refresh the checklist to see today’s tasks.');
      }
      const values = [account.id,day,body.taskId];
      if (body.done) {
        await client.query('INSERT INTO arhc_artist_guide_tasks VALUES($1,$2,$3) ON CONFLICT DO NOTHING',values);
      } else {
        await client.query('DELETE FROM arhc_artist_guide_tasks WHERE artist_id=$1 AND task_day=$2 AND task_key=$3',values);
      }
      const result = await getTasks(client,account.id,plan);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function feedback(account,username,body) {
    assertFan(account);
    const db = await pool();
    const target = normalizeUsername(username);
    const publicArtist = `SELECT a.id FROM arhc_artist_pages p JOIN arhc_accounts a ON a.id=p.artist_id
      WHERE a.username=$1 AND ${publicArtistFilter}`;
    let result;
    if (body===undefined) {
      result = await db.query(`SELECT f.follows,f.share_overlap,f.rating FROM (${publicArtist}) artist
        LEFT JOIN arhc_artist_feedback f ON f.artist_id=artist.id AND f.fan_id=$2`,[target,account.id]);
    } else {
      const {follows,shareOverlap,rating} = body;
      if (typeof follows!=='boolean' || typeof shareOverlap!=='boolean' || (shareOverlap && !follows) ||
          (rating!==null && (!Number.isInteger(rating) || rating<1 || rating>5))) {
        throw new AccountError(400,'GUIDE_FEEDBACK_VALUE','Choose a rating from one to five stars and select whether to follow the artist.');
      }
      result = await db.query(`INSERT INTO arhc_artist_feedback(fan_id,artist_id,follows,share_overlap,rating)
        SELECT $2,artist.id,$3,$4,$5 FROM (${publicArtist}) artist
        ON CONFLICT(fan_id,artist_id) DO UPDATE SET follows=EXCLUDED.follows,share_overlap=EXCLUDED.share_overlap,rating=EXCLUDED.rating
        RETURNING follows,share_overlap,rating`,[target,account.id,follows,shareOverlap,rating]);
    }
    if (!result.rowCount) throw new AccountError(404,'ARTIST_PAGE_NOT_FOUND','This artist page has not been published.');
    return feedbackView(result.rows[0]);
  }

  async function reserveQuestion(account) {
    const now = clock();
    const today = now.toISOString().slice(0,10);
    const expires = new Date(Date.parse(today)+86400000);
    const client = await (await pool()).connect();
    const count = async (key,limit) => {
      const {rows:[row]} = await client.query(`
        INSERT INTO arhc_auth_limits(key_hash,attempts,expires_at) VALUES($1,1,$2)
        ON CONFLICT(key_hash) DO UPDATE SET attempts=arhc_auth_limits.attempts+1
          WHERE arhc_auth_limits.attempts<$3 RETURNING attempts
      `,[tokenHash(`guide:ai:${today}:${key}`),expires,limit]);
      return row?.attempts;
    };
    try {
      await client.query('BEGIN');
      const memberAttempts = await count(account.id,aiLimits.member);
      const platformAttempts = memberAttempts && await count('platform',aiLimits.platform);
      if (!platformAttempts) {
        await client.query('ROLLBACK');
        return {accepted:false,limit:memberAttempts?'platform':'member'};
      }
      await client.query('COMMIT');
      return {accepted:true,remaining:aiLimits.member-memberAttempts};
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const ask = (account,body) => help.ask(body,account.role,()=>reserveQuestion(account));
  return {dashboard,savePlan,setTask,feedback,ask};
}
