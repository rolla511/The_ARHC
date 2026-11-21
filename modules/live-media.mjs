import { AccountError } from './account-security.mjs';

export function createLiveMedia(env = process.env) {
  const {ARHC_LIVEKIT_URL:url,ARHC_LIVEKIT_API_KEY:key,ARHC_LIVEKIT_API_SECRET:secret}=env;
  let host;
  if (url && key && secret) {
    try {
      const parsed=new URL(url);
      if (parsed.protocol==='wss:' && !parsed.username && !parsed.password && parsed.href===`${parsed.origin}/`) host=parsed.host;
    } catch { /* An invalid configuration leaves live media unavailable. */ }
  }
  let sdk;
  const load=()=>sdk ??= import('livekit-server-sdk');
  let service;
  const client=async()=>{
    const {RoomServiceClient}=await load();
    return service ??= new RoomServiceClient(`https://${host}`,key,secret,{requestTimeout:8});
  };
  async function ignoreMissing(action) {
    try { await action(); } catch (error) { if (error.code!=='not_found' && error.status!==404) throw error; }
  }
  return {
    enabled:Boolean(host),
    async token({room,identity,slot}) {
      if (!host) throw new AccountError(503,'LIVE_MEDIA_UNAVAILABLE','Live streaming is not configured yet.');
      const {AccessToken,TrackSource}=await load();
      const camera=Boolean(slot);
      const access=new AccessToken(key,secret,{identity,ttl:'90s'});
      access.addGrant({roomJoin:true,room,canPublish:camera,canSubscribe:!camera,canPublishData:false,
        ...(camera?{canPublishSources:slot===1?[TrackSource.CAMERA,TrackSource.MICROPHONE]:[TrackSource.CAMERA]}:{})});
      return {url:`wss://${host}`,token:await access.toJwt()};
    },
    async removeCamera(room,slot) {
      const api=await client();
      await ignoreMissing(()=>api.removeParticipant(room,`camera-${slot}`));
    },
    async end(room) {
      const api=await client();
      await ignoreMissing(()=>api.deleteRoom(room));
    }
  };
}
