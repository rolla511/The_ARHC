import { AccountError, normalizeUsername } from './account-security.mjs';

const schema=`
CREATE TABLE IF NOT EXISTS arhc_artist_pages (
  artist_id UUID PRIMARY KEY REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  draft JSONB NOT NULL DEFAULT '{}',
  published JSONB,
  published_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS arhc_artist_pages_published_idx ON arhc_artist_pages(published_at DESC,artist_id) WHERE published IS NOT NULL;
`;
export const publicArtistFilter=`p.published IS NOT NULL AND a.role='artist' AND a.status='good_standing'
  AND a.membership_tier='paid' AND a.paid_until>clock_timestamp()`;

function activeArtistRequired() {
  return new AccountError(403,'ARTIST_PAYMENT_REQUIRED','Verify your paid artist membership to publish your page.');
}

function requireArtist(account) {
  if (account.role!=='artist') throw new AccountError(403,'ARTIST_REQUIRED','Sign in with an artist account to edit an artist page.');
}

function draftContent(body) {
  const headline=String(body.headline ?? '').trim();
  const bio=String(body.bio ?? '').trim();
  if (headline.length>100 || bio.length>1200) throw new AccountError(400,'ARTIST_PAGE_LENGTH','Use up to 100 characters in the headline and 1,200 in the bio.');
  if (!Array.isArray(body.genres) || body.genres.length>5 || body.genres.some(genre=>typeof genre!=='string' || genre.trim().length>32)) {
    throw new AccountError(400,'ARTIST_PAGE_GENRES','Enter up to five genres of 32 characters each.');
  }
  const genres=[...new Set(body.genres.map(genre=>genre.trim()).filter(Boolean))];
  let website=String(body.website ?? '').trim();
  if (website) {
    let url;
    try {url=new URL(website);} catch { /* Invalid values are handled below. */ }
    if (!url || url.protocol!=='https:' || url.username || url.password || url.href.length>300) {
      throw new AccountError(400,'ARTIST_PAGE_URL','Enter a valid HTTPS link of 300 characters or fewer.','website');
    }
    website=url.href;
  }
  return {headline,bio,genres,website};
}

const editorState=(account,row,canPublish=account.membership.active)=>({username:account.username,displayName:account.displayName,
  draft:row?.draft ?? {headline:'',bio:'',genres:[],website:''},publishedAt:row?.published_at ?? null,canPublish});

export function createArtistPages({getPool}) {
  let ready;
  async function pool() {
    const db=await getPool();
    if (!db) throw new AccountError(503,'ARTIST_PAGES_UNAVAILABLE','Artist pages are temporarily unavailable.');
    if (!ready) ready=(async()=>{
      const client=await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(608413905)');
        await client.query(schema);
        await client.query('COMMIT');
      } catch (error) {await client.query('ROLLBACK');throw error;}
      finally {client.release();}
    })().catch(error=>{ready=undefined;throw error;});
    await ready;
    return db;
  }

  async function editor(account) {
    requireArtist(account);
    const {rows:[page]}=await (await pool()).query('SELECT draft,published_at FROM arhc_artist_pages WHERE artist_id=$1',[account.id]);
    return editorState(account,page);
  }

  async function save(account,body) {
    requireArtist(account);
    const action=body.action;
    if (!['save','publish','unpublish'].includes(action)) throw new AccountError(400,'INVALID_ARTIST_PAGE_ACTION','Choose save draft, publish, or unpublish.');
    const content=action==='unpublish'?null:draftContent(body);
    if (action==='publish' && !content?.headline) throw new AccountError(400,'ARTIST_PAGE_HEADLINE','Add a headline before publishing.','headline');
    const client=await (await pool()).connect();
    try {
      await client.query('BEGIN');
      const {rows:[owner]}=await client.query(`SELECT role,status,(membership_tier='paid' AND paid_until>clock_timestamp()) AS active
        FROM arhc_accounts WHERE id=$1 AND (membership_tier='paid' OR free_expires_at>clock_timestamp()) FOR UPDATE`,[account.id]);
      if (!owner || owner.role!=='artist' || owner.status!=='good_standing') throw new AccountError(403,'ARTIST_REQUIRED','Your artist account cannot edit this page.');
      if (action==='publish' && !owner.active) throw activeArtistRequired();
      let changed;
      if (action==='unpublish') {
        changed=await client.query(`UPDATE arhc_artist_pages SET published=NULL,published_at=NULL,updated_at=clock_timestamp()
          WHERE artist_id=$1 RETURNING draft,published_at`,[account.id]);
      } else {
        changed=await client.query(`INSERT INTO arhc_artist_pages(artist_id,draft,published,published_at)
          VALUES($1,$2::jsonb,CASE WHEN $3 THEN $2::jsonb END,CASE WHEN $3 THEN clock_timestamp() END)
          ON CONFLICT(artist_id) DO UPDATE SET draft=EXCLUDED.draft,updated_at=clock_timestamp(),
          published=CASE WHEN $3 THEN EXCLUDED.published ELSE arhc_artist_pages.published END,
          published_at=CASE WHEN $3 THEN EXCLUDED.published_at ELSE arhc_artist_pages.published_at END RETURNING draft,published_at`,
        [account.id,JSON.stringify(content),action==='publish']);
      }
      await client.query('COMMIT');
      return editorState(account,changed.rows[0],Boolean(owner.active));
    } catch (error) {await client.query('ROLLBACK');throw error;}
    finally {client.release();}
  }

  async function directory() {
    const {rows}=await (await pool()).query(`SELECT a.username,a.display_name AS "displayName",
      p.published->>'headline' AS headline,p.published->'genres' AS genres
      FROM arhc_artist_pages p JOIN arhc_accounts a ON a.id=p.artist_id WHERE ${publicArtistFilter}
      ORDER BY p.published_at DESC,p.artist_id LIMIT 24`);
    return rows;
  }

  async function page(username) {
    const {rows:[result]}=await (await pool()).query(`SELECT a.username,a.display_name AS "displayName",p.published AS content
      FROM arhc_artist_pages p JOIN arhc_accounts a ON a.id=p.artist_id WHERE a.username=$1 AND ${publicArtistFilter}`, [normalizeUsername(username)]);
    if (!result) throw new AccountError(404,'ARTIST_PAGE_NOT_FOUND','This artist page has not been published.');
    return result;
  }

  return {editor,save,directory,page,initialize:pool};
}
