import { randomUUID } from 'node:crypto';
import { AccountError, normalizeUsername, accountSessionHash } from './account-security.mjs';

const CAMERA_LEASE_MS=150000;
const schema=`
CREATE TABLE IF NOT EXISTS arhc_artist_broadcasts (
  artist_id UUID PRIMARY KEY REFERENCES arhc_accounts(id) ON DELETE CASCADE,
  broadcast_id UUID NOT NULL UNIQUE, active BOOLEAN NOT NULL DEFAULT TRUE,
  layout TEXT NOT NULL DEFAULT 'grid' CHECK (layout IN ('grid','rotate')),
  rotation_seconds INTEGER NOT NULL DEFAULT 12 CHECK(rotation_seconds BETWEEN 5 AND 60),
  rotation_started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS arhc_artist_camera_slots (
  artist_id UUID NOT NULL REFERENCES arhc_artist_broadcasts(artist_id) ON DELETE CASCADE,
  slot SMALLINT NOT NULL CHECK(slot BETWEEN 1 AND 3), session_hash TEXT NOT NULL,
  lease_until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(artist_id,slot), UNIQUE(artist_id,session_hash)
);
CREATE INDEX IF NOT EXISTS arhc_camera_expiry_idx ON arhc_artist_camera_slots(lease_until);
`;

const roomName=room=>`arhc-broadcast-${room.broadcast_id}`;
const artistRequired=()=>new AccountError(403,'ACTIVE_ARTIST_REQUIRED','Sign in with an active paid artist account to stream.');
const broadcastEnded=()=>new AccountError(409,'BROADCAST_CHANGED','This broadcast ended or changed. Open the current live room.');
const cameraExpired=()=>new AccountError(409,'CAMERA_SLOT_EXPIRED','This camera slot expired. Connect the device again.');
const studio=(room,slots,clock)=>({
  broadcastId:room?.active?room.broadcast_id:null, layout:room?.layout ?? 'grid',
  rotationSeconds:room?.rotation_seconds ?? 12, rotationStartedAt:room?.rotation_started_at ?? null,
  slots, serverNow:clock().toISOString()
});

export function createArtistLive({ getPool, media, clock=()=>new Date() }) {
  let ready;

  function requireMedia() {
    if (!media.enabled) throw new AccountError(503,'LIVE_MEDIA_UNAVAILABLE','Live streaming is not configured yet.');
  }

  async function dbPool() {
    const db=await getPool();
    if (!db) throw new AccountError(503,'LIVE_DATABASE_UNAVAILABLE','The live studio is unavailable.');
    if (!ready) ready=(async()=>{
      const client=await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(608413904)');
        await client.query(schema);
        await client.query('COMMIT');
      } catch (error) {await client.query('ROLLBACK');throw error;}
      finally {client.release();}
    })().catch(error=>{ready=undefined;throw error;});
    await ready;
    return db;
  }

  async function transaction(work) {
    const client=await (await dbPool()).connect();
    try {
      await client.query('BEGIN');
      const result=await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {await client.query('ROLLBACK');throw error;}
    finally {client.release();}
  }

  async function lockArtist(client,id) {
    const {rows:[artist]}=await client.query(`SELECT role,membership_tier,status,paid_until FROM arhc_accounts WHERE id=$1 FOR UPDATE`,[id]);
    return artist?.role==='artist' && artist.status==='good_standing' && artist.membership_tier==='paid' && new Date(artist.paid_until)>clock();
  }

  async function lookupRoom(client,id) {
    const {rows:[room]}=await client.query('SELECT * FROM arhc_artist_broadcasts WHERE artist_id=$1',[id]);
    return room;
  }

  function requireArtist(account) {
    if (account.role!=='artist' || !account.membership.active) throw artistRequired();
    requireMedia();
  }

  function requireViewer(account) {
    if (!account.membership.active) throw new AccountError(403,'LIVE_MEMBERSHIP_REQUIRED','Active paid membership is required to watch live rooms.');
    requireMedia();
  }

  function requireCurrent(room,broadcastId) {
    if (!room?.active || room.broadcast_id!==broadcastId) throw broadcastEnded();
  }

  async function liveSlots(db,id) {
    const {rows}=await db.query(`SELECT c.slot FROM arhc_artist_camera_slots c
      JOIN arhc_account_sessions s ON c.session_hash=s.token_hash AND s.account_id=c.artist_id
      WHERE c.artist_id=$1 AND c.lease_until>$2 AND s.expires_at>$2 ORDER BY c.slot`,[id,clock()]);
    return rows.map(row=>row.slot);
  }

  async function clearExpired(client,room) {
    const {rows}=await client.query(`SELECT c.slot FROM arhc_artist_camera_slots c WHERE c.artist_id=$1 AND
      (c.lease_until<=$2 OR NOT EXISTS(SELECT 1 FROM arhc_account_sessions s
        WHERE s.token_hash=c.session_hash AND s.account_id=c.artist_id AND s.expires_at>$2)) ORDER BY c.slot`,[room.artist_id,clock()]);
    for (const {slot} of rows) {
      await media.removeCamera(roomName(room),slot);
      await client.query('DELETE FROM arhc_artist_camera_slots WHERE artist_id=$1 AND slot=$2',[room.artist_id,slot]);
    }
  }

  async function studioStatus(account,token,scope) {
    requireArtist(account);
    const db=await dbPool();
    const room=await lookupRoom(db,account.id);
    const slots=room?.active?await liveSlots(db,account.id):[];
    const {rows:[device]}=await db.query('SELECT slot FROM arhc_artist_camera_slots WHERE artist_id=$1 AND session_hash=$2 AND lease_until>$3',[account.id,accountSessionHash(token,scope),clock()]);
    return {...studio(room,slots,clock),mySlot:room?.active?(device?.slot ?? null):null};
  }

  async function connectCamera(account,token,scope) {
    requireArtist(account);
    return transaction(async client=>{
      if (!await lockArtist(client,account.id)) throw artistRequired();
      const sessionHash=accountSessionHash(token,scope);
      const {rowCount}=await client.query('SELECT 1 FROM arhc_account_sessions WHERE token_hash=$1 AND account_id=$2 AND expires_at>$3',[sessionHash,account.id,clock()]);
      if (!rowCount) throw new AccountError(401,'SIGN_IN_REQUIRED','Sign in again to connect a camera.');
      let room=await lookupRoom(client,account.id);
      if (!room?.active) {
        const {rows:[opened]}=await client.query(`INSERT INTO arhc_artist_broadcasts(artist_id,broadcast_id,rotation_started_at) VALUES($1,$2,$3)
          ON CONFLICT(artist_id) DO UPDATE SET broadcast_id=EXCLUDED.broadcast_id,active=TRUE,rotation_started_at=EXCLUDED.rotation_started_at RETURNING *`,
          [account.id,randomUUID(),clock()]);
        room=opened;
      }
      await clearExpired(client,room);
      const {rows:claimed}=await client.query('SELECT slot,session_hash FROM arhc_artist_camera_slots WHERE artist_id=$1',[account.id]);
      const slot=claimed.find(item=>item.session_hash===sessionHash)?.slot ?? [1,2,3].find(number=>!claimed.some(item=>item.slot===number));
      if (!slot) throw new AccountError(409,'CAMERAS_FULL','All three camera slots are in use. Disconnect one before connecting another.');
      await client.query(`INSERT INTO arhc_artist_camera_slots(artist_id,slot,session_hash,lease_until) VALUES($1,$2,$3,$4)
        ON CONFLICT(artist_id,slot) DO UPDATE SET lease_until=EXCLUDED.lease_until`,[account.id,slot,sessionHash,new Date(clock().getTime()+CAMERA_LEASE_MS)]);
      const credentials=await media.token({room:roomName(room),identity:`camera-${slot}`,slot});
      return {...credentials,...studio(room,await liveSlots(client,account.id),clock),mySlot:slot};
    });
  }

  async function renewCamera(account,token,broadcastId,scope) {
    requireArtist(account);
    return transaction(async client=>{
      if (!await lockArtist(client,account.id)) throw artistRequired();
      const room=await lookupRoom(client,account.id);
      requireCurrent(room,broadcastId);
      const now=clock();
      const {rows:[device]}=await client.query(`UPDATE arhc_artist_camera_slots c SET lease_until=$4
        WHERE c.artist_id=$1 AND c.session_hash=$2 AND c.lease_until>$3
        AND EXISTS(SELECT 1 FROM arhc_account_sessions s WHERE s.token_hash=c.session_hash AND s.account_id=c.artist_id AND s.expires_at>$3)
        RETURNING slot`,[account.id,accountSessionHash(token,scope),now,new Date(now.getTime()+CAMERA_LEASE_MS)]);
      if (!device) throw cameraExpired();
      return {...studio(room,await liveSlots(client,account.id),clock),mySlot:device.slot};
    });
  }

  async function releaseCamera(account,token,broadcastId,scope) {
    requireArtist(account);
    return transaction(async client=>{
      if (!await lockArtist(client,account.id)) throw artistRequired();
      const room=await lookupRoom(client,account.id);
      if (!room?.active || room.broadcast_id!==broadcastId) return {released:false};
      const {rows:[device]}=await client.query('SELECT slot FROM arhc_artist_camera_slots WHERE artist_id=$1 AND session_hash=$2',[account.id,accountSessionHash(token,scope)]);
      if (!device) return {released:false};
      await media.removeCamera(roomName(room),device.slot);
      await client.query('DELETE FROM arhc_artist_camera_slots WHERE artist_id=$1 AND slot=$2',[account.id,device.slot]);
      return {released:true};
    });
  }

  async function saveLayout(account,{broadcastId,layout,rotationSeconds}) {
    requireArtist(account);
    if (!['grid','rotate'].includes(layout) || !Number.isInteger(rotationSeconds) || rotationSeconds<5 || rotationSeconds>60) {
      throw new AccountError(400,'INVALID_CAMERA_LAYOUT','Choose all cameras or rotation from 5 to 60 seconds.');
    }
    return transaction(async client=>{
      if (!await lockArtist(client,account.id)) throw artistRequired();
      requireCurrent(await lookupRoom(client,account.id),broadcastId);
      const {rows:[room]}=await client.query(`UPDATE arhc_artist_broadcasts SET layout=$2,rotation_seconds=$3,rotation_started_at=$4
        WHERE artist_id=$1 RETURNING *`,[account.id,layout,rotationSeconds,clock()]);
      return studio(room,await liveSlots(client,account.id),clock);
    });
  }

  async function closeRoom(client,room) {
    await media.end(roomName(room));
    await client.query('UPDATE arhc_artist_broadcasts SET active=FALSE WHERE artist_id=$1',[room.artist_id]);
    await client.query('DELETE FROM arhc_artist_camera_slots WHERE artist_id=$1',[room.artist_id]);
  }

  async function endBroadcast(account,broadcastId) {
    requireArtist(account);
    return transaction(async client=>{
      if (!await lockArtist(client,account.id)) throw artistRequired();
      const room=await lookupRoom(client,account.id);
      requireCurrent(room,broadcastId);
      await closeRoom(client,room);
      return {ended:true};
    });
  }

  async function viewerRoom(db,username) {
    const {rows:[artist]}=await db.query(`SELECT a.id,a.display_name,b.* FROM arhc_accounts a
      LEFT JOIN arhc_artist_broadcasts b ON b.artist_id=a.id WHERE a.username=$1 AND a.role='artist'
      AND a.status='good_standing' AND a.membership_tier='paid' AND a.paid_until>$2`,[normalizeUsername(username),clock()]);
    if (!artist) throw new AccountError(404,'ARTIST_NOT_FOUND','No active artist was found for that username.');
    const slots=artist.active?await liveSlots(db,artist.id):[];
    return {artist,slots};
  }

  async function viewerStatus(account,username) {
    requireViewer(account);
    const {artist,slots}=await viewerRoom(await dbPool(),username);
    return {...studio(artist,slots,clock),displayName:artist.display_name};
  }

  async function join(account,{artist:username,broadcastId}) {
    requireViewer(account);
    return transaction(async client=>{
      const {artist}=await viewerRoom(client,username);
      if (!await lockArtist(client,artist.id)) throw broadcastEnded();
      const room=await lookupRoom(client,artist.id);
      requireCurrent(room,broadcastId);
      const slots=await liveSlots(client,artist.id);
      if (!slots.length) throw new AccountError(409,'BROADCAST_OFFLINE','No cameras are connected yet.');
      return {...await media.token({room:roomName(room),identity:`viewer-${randomUUID()}`}),...studio(room,slots,clock)};
    });
  }

  async function cleanup() {
    if (!media.enabled) return;
    const db=await dbPool();
    const {rows}=await db.query(`SELECT DISTINCT b.artist_id FROM arhc_artist_broadcasts b JOIN arhc_accounts a ON a.id=b.artist_id
      LEFT JOIN arhc_artist_camera_slots c ON c.artist_id=b.artist_id
      LEFT JOIN arhc_account_sessions s ON s.token_hash=c.session_hash AND s.account_id=c.artist_id
      WHERE b.active AND (a.status<>'good_standing' OR a.membership_tier<>'paid' OR a.paid_until IS NULL OR a.paid_until<=$1
        OR (c.slot IS NOT NULL AND (c.lease_until<=$1 OR s.token_hash IS NULL OR s.expires_at<=$1)))
      ORDER BY b.artist_id LIMIT 20`,[clock()]);
    for (const {artist_id:id} of rows) await transaction(async client=>{
      const activeArtist=await lockArtist(client,id);
      const room=await lookupRoom(client,id);
      if (!room?.active) return;
      if (!activeArtist) await closeRoom(client,room);
      else await clearExpired(client,room);
    });
  }

  return {studioStatus,viewerStatus,connectCamera,renewCamera,releaseCamera,saveLayout,endBroadcast,join,cleanup};
}
