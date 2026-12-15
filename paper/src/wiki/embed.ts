// Match only the URLs issued by speech/playback.py::_player_url, before adding player parameters.
export type PlayerLink = {provider:'youtube'|'vimeo'|'rutube'|'vk'; href:string; origin:string};
export function playerLink(raw?: string | null): PlayerLink | undefined {
  if (!raw || raw.length > 512) {return;}
  let url: URL;
  try {url = new URL(raw);} catch {return;}
  const {origin,href,pathname,search} = url;
  if (raw !== href || url.username || url.password || url.hash) {return;}
  const route = pathname + search;
  if (origin === 'https://www.youtube-nocookie.com' && /^\/embed\/[\w-]{11}\?enablejsapi=1&playsinline=1$/.test(route)) {
    return {provider:'youtube',href,origin};
  }
  if (origin === 'https://player.vimeo.com' && /^\/video\/\d{1,12}(?:\?h=[a-f0-9]{6,20})?$/.test(route)) {
    return {provider:'vimeo',href,origin};
  }
  if (origin === 'https://rutube.ru' && /^\/play\/embed\/[a-f0-9]{32}\/$/.test(route)) {
    return {provider:'rutube',href,origin};
  }
  if (origin === 'https://vk.com' && /^\/video_ext\.php\?oid=-?\d{1,20}&id=\d{1,20}&js_api=1$/.test(route)) {
    return {provider:'vk',href,origin};
  }
}

const limit = 2_147_483_647;
function bounded(ms:number) {
  return Number.isFinite(ms) ? Math.min(limit, Math.max(0, Math.round(ms))) : 0;
}

export function startURL(link:PlayerLink, ms:number, autoplay = true) {
  if (!autoplay && ms === 0) {return link.href;}
  const url = new URL(link.href);
  const seconds = Math.floor(bounded(ms)/1000);
  if (autoplay) {url.searchParams.set('autoplay', link.provider === 'rutube' ? 'true' : '1');}
  if (link.provider === 'vimeo') {url.hash = 't=' + seconds + 's';}
  else {url.searchParams.set(link.provider === 'youtube' ? 'start' : 't', String(seconds));}
  return url.href;
}

export type PlaybackUpdate = {
  ready?:boolean; playing?:boolean; ended?:boolean; ms?:number; duration?:number;
  error?:'player';
};
type Payload = {
  event?:unknown; type?:unknown; method?:unknown; data?:unknown; info?:unknown; value?:unknown;
  state?:unknown; playerState?:unknown; time?:unknown; currentTime?:unknown; seconds?:unknown;
  duration?:unknown;
};
function record(value:unknown):value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function payload(data:unknown) {
  if (typeof data === 'string') {
    if (data.length > 65_536) {return;}
    try {data = JSON.parse(data);} catch {return;}
  }
  return record(data) ? data : undefined;
}
function timing(seconds:unknown, duration:unknown):PlaybackUpdate {
  const value:PlaybackUpdate = {};
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    value.duration = Math.max(1,bounded(Math.min(duration,limit/1000)*1000));
  }
  if (typeof seconds === 'number' && Number.isFinite(seconds)) {
    value.ms = Math.min(value.duration ?? limit,bounded(Math.min(seconds,limit/1000)*1000));
  }
  return value;
}

// Message envelopes follow the official widget implementation (www.youtube.com/iframe_api),
// vimeo/player.js src/lib/postmessage.js and https://rutube.ru/info/embed/ respectively.
function decode(link:PlayerLink, message:Payload):PlaybackUpdate | undefined {
  const info = record(message.info) ? message.info : {};
  const data = record(message.data) ? message.data : {};
  if (link.provider === 'youtube') {
    if (message.event === 'onError') {return {error:'player'};}
    if (message.event === 'onReady') {return {ready:true};}
    if (message.event !== 'infoDelivery' && message.event !== 'initialDelivery' && message.event !== 'onStateChange') {return;}
    const state = message.event === 'onStateChange' ? message.info : info.playerState;
    const update = timing(info.currentTime,info.duration);
    if (message.event === 'initialDelivery') {update.ready = true;}
    if (state === 1) {update.playing = true;}
    if (state === 2 || state === 0 || state === -1 || state === 5) {update.playing = false;}
    if (state === 0 && message.event === 'onStateChange') {update.ended = true;}
    return update;
  }
  if (link.provider === 'vimeo') {
    if (message.event === 'ready' || message.method === 'ping') {return {ready:true};}
    if (message.event === 'error') {return {error:'player'};}
    if (message.method === 'getPaused' && typeof message.value === 'boolean') {return {playing:!message.value};}
    if (message.method === 'getDuration') {return timing(undefined,message.value);}
    if (message.method === 'getCurrentTime') {return timing(message.value,undefined);}
    const update = timing(data.seconds,data.duration);
    switch (message.event) {
      case 'play': case 'playing': return {...update,playing:true};
      case 'pause': return {...update,playing:false};
      case 'ended': return {...update,playing:false,ended:true};
      case 'timeupdate': case 'seeked': case 'durationchange': return update;
    }
  }
  if (link.provider === 'rutube') {
    switch (message.type) {
      case 'player:ready': return {ready:true};
      case 'player:durationChange': return timing(undefined,data.duration);
      case 'player:currentTime': return timing(data.time,undefined);
      case 'player:changeState':
        if (data.state === 'playing') {return {playing:true};}
        if (data.state === 'paused') {return {playing:false};}
        if (data.state === 'stopped') {return {playing:false,ended:true};}
        break;
      case 'player:error': return {error:'player'};
    }
  }
}

type Target = {postMessage:(data:unknown, origin:string)=>void};
type Incoming = {source:object|null; origin:string; data:unknown};
type Packet = {event:'command'|'listening';func?:string;args?:Array<number|string|boolean>;id:number;channel:'widget'} |
  {method:string;value?:number|string} | {type:string;data:{time?:number}};

export function connectPlayer(link:PlayerLink, target:()=>Target|null) {
  const send = (message:Packet) => {
    if (link.provider !== 'vk') {
      target()?.postMessage(link.provider === 'vimeo' ? message : JSON.stringify(message),link.origin);
    }
  };
  const youtube = (func:string, ...args:Array<string|number|boolean>) =>
    send({event:'command',func,args,id:1,channel:'widget'});
  const vimeo = (method:string, value?:number|string) => send(value === undefined ? {method} : {method,value});
  const rutube = (action:string,data:{time?:number} = {}) => send({type:'player:'+action,data});
  let connected = false;
  return {
    listen() {
      if (connected) {return;}
      if (link.provider === 'youtube') {send({event:'listening',id:1,channel:'widget'});}
      if (link.provider === 'vimeo') {vimeo('ping');}
    },
    receive(event:Incoming) {
      if (event.origin !== link.origin || !event.source || event.source !== target()) {return;}
      const message = payload(event.data);
      const update = message && decode(link,message);
      if (!update || !Object.keys(update).length) {return;}
      if (update.ready && !connected) {
        connected = true;
        if (link.provider === 'youtube') {
          for (const name of ['onStateChange','onError']) {youtube('addEventListener',name);}
        }
        if (link.provider === 'vimeo') {
          for (const name of ['play','playing','pause','ended','timeupdate','seeked','durationchange','error']) {
            vimeo('addEventListener',name);
          }
          for (const method of ['getDuration','getCurrentTime','getPaused']) {vimeo(method);}
        }
      }
      return update;
    },
    play(playing:boolean) {
      if (link.provider === 'youtube') {youtube(playing ? 'playVideo' : 'pauseVideo');}
      if (link.provider === 'vimeo') {vimeo(playing ? 'play' : 'pause');}
      if (link.provider === 'rutube') {rutube(playing ? 'play' : 'pause');}
    },
    seek(ms:number) {
      if (!Number.isFinite(ms)) {return;}
      const seconds = bounded(ms)/1000;
      if (link.provider === 'youtube') {youtube('seekTo',seconds,true);}
      if (link.provider === 'vimeo') {vimeo('setCurrentTime',seconds);}
      if (link.provider === 'rutube') {rutube('setCurrentTime',{time:seconds});}
    },
  };
}
