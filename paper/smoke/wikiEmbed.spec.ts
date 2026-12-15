// Wire-format checks only. The destination below is an in-memory sink. No iframe is opened.
import { test, expect } from '@playwright/test';
import { connectPlayer, playerLink, startURL } from '../src/wiki/embed';

const youtube = 'https://www.youtube-nocookie.com/embed/abcdefghijk?enablejsapi=1&playsinline=1';
const vimeo = 'https://player.vimeo.com/video/123456789';
const rutube = 'https://rutube.ru/play/embed/0123456789abcdef0123456789abcdef/';
const vk = 'https://vk.com/video_ext.php?oid=-1234&id=5678&js_api=1';

function fixture(raw:string) {
  const link = playerLink(raw);
  if (!link) {throw new Error('Rejected fixture URL');}
  const sent:Array<unknown> = [];
  const target = {postMessage:(data:unknown,origin:string) => {
    expect(origin).toBe(link.origin);
    sent.push(typeof data === 'string' ? JSON.parse(data) : data);
  }};
  const bridge = connectPlayer(link,()=>target);
  const event = (data:unknown) => ({data,origin:link.origin,source:target});
  const receive = (data:unknown) => bridge.receive(event(data));
  return {link,bridge,sent,event,receive};
}

test('embedded playback rejects other URLs, frames, origins and malformed payloads', () => {
  for (const raw of [
    youtube.replace('https','http'), youtube.replace('com/','com.example/'), youtube.replace('embed/','watch/'),
    vimeo.replace('//','//name:pass@'), vimeo+'?h=secret', vimeo+'#fragment', vk+'&url=foo', rutube+'more',
  ]) {expect(playerLink(raw)).toBeUndefined();}
  const {bridge,event,receive,sent} = fixture(youtube);
  const ready = event(JSON.stringify({event:'onReady'}));
  expect(bridge.receive({...ready,source:{}})).toBeUndefined();
  expect(bridge.receive({...ready,source:null})).toBeUndefined();
  expect(bridge.receive({...ready,origin:'https://www.youtube-nocookie.com.evil.example'})).toBeUndefined();
  expect(bridge.receive({...ready,origin:'null'})).toBeUndefined();
  for (const value of ['invalid','{}',null,[],{event:'ready'},' '.repeat(65_537)+String(ready.data)]) {
    expect(receive(value)).toBeUndefined();
  }
  expect(receive({event:'infoDelivery',info:{duration:Infinity,currentTime:Number.NaN,playbackRate:-3}})).toBeUndefined();
  expect(receive({event:'infoDelivery',info:{duration:15,currentTime:20}})).toEqual({duration:15_000,ms:15_000});
  expect(receive({event:'infoDelivery',info:{currentTime:-1}})).toEqual({ms:0});
  expect(sent).toHaveLength(0);
});

test('YouTube subscribes once and consumes the real-time event shape', () => {
  const {link,bridge,receive,sent} = fixture(youtube);
  expect(new URL(startURL(link,5230)).searchParams.get('start')).toBe('5');
  bridge.listen();
  expect(sent[0]).toEqual({event:'listening',channel:'widget',id:1});
  expect(receive(JSON.stringify({event:'initialDelivery',info:{duration:120,currentTime:2.25,playerState:1}})))
    .toEqual({ready:true,duration:120_000,ms:2250,playing:true});
  const subscribed = sent.length;
  receive({event:'onReady'});
  bridge.listen();
  expect(sent.length).toBe(subscribed);
  expect(sent[1]).toMatchObject({func:'addEventListener',args:['onStateChange']});
  bridge.play(false);
  bridge.seek(12_120);
  bridge.rate(1.5);
  bridge.play(true);
  expect(sent.slice(-4)).toMatchObject([
    {event:'command',func:'pauseVideo'}, {func:'seekTo',args:[12.12,true]},
    {func:'setPlaybackRate',args:[1.5]}, {func:'playVideo'},
  ]);
  expect(receive({event:'infoDelivery',info:{currentTime:12.123,playbackRate:1.5}})).toEqual({ms:12_123,rate:1.5});
  expect(receive({event:'onStateChange',info:0})).toEqual({ended:true,playing:false});
});

test('Vimeo recognises ping, timing and speed, keeps the embed hash inside the frame URL', () => {
  const {link,bridge,receive,sent} = fixture(vimeo+'?h=aaabbb');
  const source = new URL(startURL(link,7234));
  expect(source.searchParams.get('h')).toBe('aaabbb');
  expect(source.hash).toBe('#t=7s');
  bridge.listen();
  expect(sent[0]).toEqual({method:'ping'});
  expect(receive({method:'ping'})).toEqual({ready:true});
  expect(sent).toContainEqual({method:'addEventListener',value:'timeupdate'});
  expect(receive({event:'timeupdate',data:{seconds:7.25,duration:80}})).toEqual({ms:7250,duration:80_000});
  expect(receive({event:'playbackratechange',data:{playbackRate:1.5}})).toEqual({rate:1.5});
  expect(receive({event:'pause',data:{seconds:8}})).toEqual({ms:8000,playing:false});
  bridge.play(false);
  bridge.seek(5300);
  bridge.rate(1.25);
  expect(sent.slice(-3)).toEqual([{method:'pause'},{method:'setCurrentTime',value:5.3},{method:'setPlaybackRate',value:1.25}]);
  expect(JSON.stringify(sent)).not.toContain('aaabbb');
});

test('RUTUBE uses seconds, falls back to native speed and VK remains an iframe only', () => {
  const {link,bridge,receive,sent} = fixture(rutube);
  expect(new URL(startURL(link,10_000)).searchParams.get('t')).toBe('10');
  expect(receive(JSON.stringify({type:'player:ready'}))).toEqual({ready:true});
  expect(receive({type:'player:currentTime',data:{time:10.1}})).toEqual({ms:10_100});
  expect(receive({type:'player:changeState',data:{state:'playing'}})).toEqual({playing:true});
  expect(receive({type:'player:durationChange',data:{duration:92}})).toEqual({duration:92_000});
  bridge.play(false);
  bridge.seek(20_250);
  bridge.rate(1.25);
  bridge.play(true);
  expect(sent).toEqual([{type:'player:pause',data:{}},{type:'player:setCurrentTime',data:{time:20.25}},{type:'player:play',data:{}}]);
  const unsupported = fixture(vk);
  unsupported.bridge.listen();
  unsupported.bridge.play(true);
  unsupported.bridge.seek(5000);
  expect(unsupported.sent).toEqual([]);
  expect(unsupported.receive({event:'timeupdate',data:{seconds:5}})).toBeUndefined();
});
